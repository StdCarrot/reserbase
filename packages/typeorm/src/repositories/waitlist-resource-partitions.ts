import type { WaitlistTarget } from "@reserbase/core";
import type { EntityManager, SelectQueryBuilder } from "typeorm";

import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import { resourceRequirementEntityName } from "../entities/resource-requirement.js";
import { waitlistEntryEntityName, type WaitlistEntryRecord } from "../entities/waitlist-entry.js";

type OnDemandWaitlistTarget = Extract<WaitlistTarget, { kind: "ON_DEMAND" }>;

export function applyWaitlistResourceReleaseWhere(
  query: SelectQueryBuilder<WaitlistEntryRecord>,
  target: OnDemandWaitlistTarget,
) {
  const resourceIds = target.resourcePreferences.flatMap(({ targetId, targetKind }) => targetKind === "RESOURCE" ? [targetId] : []);
  const poolIds = target.resourcePreferences.flatMap(({ targetId, targetKind }) => targetKind === "RESOURCE_POOL" ? [targetId] : []);
  query.andWhere("entry.targetKind = 'ON_DEMAND'")
    .andWhere("entry.startAt < :releasedEnd AND entry.endAt > :releasedStart", {
      releasedStart: new Date(target.startInstant), releasedEnd: new Date(target.endInstant),
    });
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
  relevantRequirement.andWhere(`(${matches.join(" OR ")})`);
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
