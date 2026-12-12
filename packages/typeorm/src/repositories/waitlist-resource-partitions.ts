import type { WaitlistTarget } from "@reserbase/core";
import type { EntityManager, SelectQueryBuilder } from "typeorm";

import { offeringAssignmentPolicyEntityName } from "../entities/offering-assignment-policy.js";
import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import { resourceRequirementEntityName } from "../entities/resource-requirement.js";
import { scheduleRuleEntityName } from "../entities/schedule-rule.js";
import { waitlistEntryEntityName, type WaitlistEntryRecord } from "../entities/waitlist-entry.js";

type OnDemandWaitlistTarget = Extract<WaitlistTarget, { kind: "ON_DEMAND" }>;

function elapsedMilliseconds(
  dialect: EntityManager["connection"]["options"]["type"],
  later: string,
  earlier: string,
) {
  if (dialect === "postgres") {
    return `EXTRACT(EPOCH FROM (CAST(${later} AS timestamptz) - CAST(${earlier} AS timestamptz))) * 1000`;
  }
  if (dialect === "mysql") return `TIMESTAMPDIFF(MICROSECOND, ${earlier}, ${later}) / 1000`;
  // SQLite's Julian day arithmetic is approximate. The persisted instants have millisecond precision.
  return `ROUND((JULIANDAY(${later}) - JULIANDAY(${earlier})) * 86400000)`;
}

function compatibleResourceBufferOverlap(
  query: SelectQueryBuilder<WaitlistEntryRecord>,
  resourceIds: readonly string[],
  poolIds: readonly string[],
  setupGap: string,
  cleanupGap: string,
) {
  const inRequirementPool = query.subQuery().select("1").from(resourcePoolMembershipEntityName, "requirementMember")
    .where("requirementMember.organizationId = requirement.organizationId")
    .andWhere("requirementMember.resourcePoolId = requirement.targetResourcePoolId")
    .andWhere("requirementMember.resourceId = resourceSchedule.ownerId");
  const released: string[] = [];
  if (resourceIds.length > 0) released.push("resourceSchedule.ownerId IN (:...releasedResources)");
  if (poolIds.length > 0) {
    const inReleasedPool = query.subQuery().select("1").from(resourcePoolMembershipEntityName, "releasedMember")
      .where("releasedMember.organizationId = requirement.organizationId")
      .andWhere("releasedMember.resourcePoolId IN (:...releasedPools)")
      .andWhere("releasedMember.resourceId = resourceSchedule.ownerId");
    released.push(`EXISTS ${inReleasedPool.getQuery()}`);
  }
  const schedule = query.subQuery().select("1").from(scheduleRuleEntityName, "resourceSchedule")
    .where("resourceSchedule.organizationId = requirement.organizationId")
    .andWhere("resourceSchedule.ownerKind = 'RESOURCE'")
    .andWhere(`(resourceSchedule.ownerId = requirement.targetResourceId OR EXISTS ${inRequirementPool.getQuery()})`)
    .andWhere(`(${released.join(" OR ")})`)
    .andWhere(`(${setupGap} < COALESCE(offeringSchedule.setupBufferMinutes, 0) * 60000`
      + ` OR ${setupGap} < resourceSchedule.setupBufferMinutes * 60000)`)
    .andWhere(`(${cleanupGap} < COALESCE(offeringSchedule.cleanupBufferMinutes, 0) * 60000`
      + ` OR ${cleanupGap} < resourceSchedule.cleanupBufferMinutes * 60000)`);
  return `(assignmentPolicy.assignmentPolicy = 'ASSIGN_AT_HOLD' AND EXISTS ${schedule.getQuery()})`;
}

export function applyWaitlistResourceReleaseWhere(
  query: SelectQueryBuilder<WaitlistEntryRecord>,
  target: OnDemandWaitlistTarget,
) {
  const resourceIds = target.resourcePreferences.flatMap(({ targetId, targetKind }) => targetKind === "RESOURCE" ? [targetId] : []);
  const poolIds = target.resourcePreferences.flatMap(({ targetId, targetKind }) => targetKind === "RESOURCE_POOL" ? [targetId] : []);
  if (resourceIds.length === 0 && poolIds.length === 0) return query.andWhere("1 = 0");
  query.leftJoin(scheduleRuleEntityName, "offeringSchedule",
    "offeringSchedule.organizationId = entry.organizationId AND offeringSchedule.ownerKind = 'OFFERING'"
      + " AND offeringSchedule.ownerId = entry.serviceOfferingId")
    .leftJoin(offeringAssignmentPolicyEntityName, "assignmentPolicy",
      "assignmentPolicy.organizationId = entry.organizationId"
        + " AND assignmentPolicy.serviceOfferingId = entry.serviceOfferingId")
    .andWhere("entry.targetKind = 'ON_DEMAND'")
    .setParameters({
      releasedStart: new Date(target.startInstant), releasedEnd: new Date(target.endInstant),
    });
  const dialect = query.connection.options.type;
  const setupGap = elapsedMilliseconds(dialect, "entry.startAt", ":releasedEnd");
  const cleanupGap = elapsedMilliseconds(dialect, ":releasedStart", "entry.endAt");
  const relevantRequirement = query.subQuery().select("1")
    .from(resourceRequirementEntityName, "requirement")
    .where("requirement.organizationId = entry.organizationId")
    .andWhere("requirement.serviceOfferingId = entry.serviceOfferingId")
    .andWhere("requirement.state = 'ACTIVE'");
  const matches: string[] = [];
  if (resourceIds.length > 0) {
    const compatiblePool = query.subQuery().select("1").from(resourcePoolMembershipEntityName, "member")
      .where("member.organizationId = requirement.organizationId")
      .andWhere("member.resourcePoolId = requirement.targetResourcePoolId")
      .andWhere("member.resourceId IN (:...releasedResources)");
    matches.push("requirement.targetResourceId IN (:...releasedResources)", `EXISTS ${compatiblePool.getQuery()}`);
  }
  if (poolIds.length > 0) {
    const compatibleResource = query.subQuery().select("1").from(resourcePoolMembershipEntityName, "member")
      .where("member.organizationId = requirement.organizationId")
      .andWhere("member.resourceId = requirement.targetResourceId")
      .andWhere("member.resourcePoolId IN (:...releasedPools)");
    matches.push("requirement.targetResourcePoolId IN (:...releasedPools)", `EXISTS ${compatibleResource.getQuery()}`);
  }
  relevantRequirement.andWhere(`(${matches.join(" OR ")})`)
    .andWhere(`((${setupGap} < COALESCE(offeringSchedule.setupBufferMinutes, 0) * 60000`
      + ` AND ${cleanupGap} < COALESCE(offeringSchedule.cleanupBufferMinutes, 0) * 60000)`
      + ` OR ${compatibleResourceBufferOverlap(query, resourceIds, poolIds, setupGap, cleanupGap)})`);
  query.andWhere(`EXISTS ${relevantRequirement.getQuery()}`, {
    ...(resourceIds.length === 0 ? {} : { releasedResources: resourceIds }),
    ...(poolIds.length === 0 ? {} : { releasedPools: poolIds }),
  });
  return query;
}

export function hasOnDemandWaitlistForResourceRelease(
  manager: EntityManager,
  organizationId: string,
  target: OnDemandWaitlistTarget,
) {
  const waiting = manager.getRepository<WaitlistEntryRecord>(waitlistEntryEntityName)
    .createQueryBuilder("entry")
    .where({ organizationId, state: "WAITING" })
    .andWhere("entry.promotionPolicy <> 'MANUAL'");
  return applyWaitlistResourceReleaseWhere(waiting, target).getExists();
}
