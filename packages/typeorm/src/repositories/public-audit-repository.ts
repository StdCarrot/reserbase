import {
  createAuditAppendInput,
  createPublicCursorQuery,
  createPublicPage,
  requireCreatedOperationScope,
  requireIdentifier,
  type AuditEntry,
  type OperationScope,
  type OrganizationOperationScope,
  type PublicAuditQueryRepository,
  type PublicCursorQuery,
  type SystemAuditEntry,
} from "@reserbase/core";
import type { DataSource, EntityManager, SelectQueryBuilder } from "typeorm";

import {
  auditEntryEntityName,
  type AuditEntryRecord,
} from "../entities/audit-entry.js";
import {
  systemAuditEntryEntityName,
  type SystemAuditEntryRecord,
} from "../entities/system-audit-entry.js";
import { runDatabaseOperation } from "./transaction.js";
import { bookingEntityName } from "../entities/booking.js";
import { bookingOccurrenceOverrideEntityName } from "../entities/booking-occurrence-override.js";
import { bookingSeriesEntityName } from "../entities/booking-series.js";
import { occurrenceEntityName } from "../entities/occurrence.js";
import { membershipEntityName } from "../entities/membership.js";
import { paymentIntentEntityName } from "../entities/payment-intent.js";
import { refundIntentEntityName } from "../entities/refund-intent.js";
import { resourceEntityName } from "../entities/resource.js";
import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import { waitlistEntryEntityName } from "../entities/waitlist-entry.js";
import { withinManagedMembership, withinManagerSubtree } from "./public-query-access.js";

function parseSummary(value: string) {
  try {
    return JSON.parse(value) as Readonly<Record<string, unknown>>;
  } catch (error) {
    throw new TypeError("Stored audit summary must contain valid JSON.", {
      cause: error,
    });
  }
}

function organizationEntry(record: AuditEntryRecord): AuditEntry {
  const input = createAuditAppendInput({
    auditEntryId: record.auditEntryId,
    action: record.action,
    target: { type: record.targetType, id: record.targetId },
    changeSummary: parseSummary(record.changeSummary),
  });
  return Object.freeze({
    ...input,
    organizationId: record.organizationId,
    actorPrincipalId: record.actorPrincipalId,
    requestId: record.requestId,
    timestamp: record.timestamp.toISOString(),
  });
}

function systemEntry(record: SystemAuditEntryRecord): SystemAuditEntry {
  const input = createAuditAppendInput({
    auditEntryId: record.auditEntryId,
    action: record.action,
    target: { type: record.targetType, id: record.targetId },
    changeSummary: parseSummary(record.changeSummary),
  });
  return Object.freeze({
    ...input,
    actorPrincipalId: record.actorPrincipalId,
    requestId: record.requestId,
    timestamp: record.timestamp.toISOString(),
  });
}

function cursorIdentifier(query: PublicCursorQuery) {
  if (query.cursor === null) {
    return null;
  }
  const value = Buffer.from(query.cursor, "base64url").toString("utf8");
  if (Buffer.from(value, "utf8").toString("base64url") !== query.cursor) {
    throw new TypeError("Public audit cursor is invalid.");
  }
  return requireIdentifier(value);
}

function nextCursor(values: readonly { auditEntryId: string }[], limit: number) {
  return values.length > limit
    ? Buffer.from(values[limit - 1]!.auditEntryId, "utf8").toString("base64url")
    : null;
}

async function listOrganization(
  manager: EntityManager,
  scope: OrganizationOperationScope,
  query: PublicCursorQuery,
) {
  const cursor = cursorIdentifier(query);
  const builder = manager.getRepository<AuditEntryRecord>(auditEntryEntityName)
    .createQueryBuilder("entry")
    .where({ organizationId: scope.organizationId })
    .orderBy("entry.auditEntryId", "ASC")
    .take(query.limit + 1);
  if (cursor !== null) {
    builder.andWhere("entry.auditEntryId > :cursor", { cursor });
  }
  const rows = await restrictAuditQuery(builder, scope).getMany();
  const items = rows.map(organizationEntry);
  return createPublicPage({
    items: items.slice(0, query.limit),
    nextCursor: nextCursor(items, query.limit),
  });
}

function restrictAuditQuery(builder: SelectQueryBuilder<AuditEntryRecord>, scope: OrganizationOperationScope) {
  if (scope.readAccess?.kind !== "MANAGER_SUBTREE") return builder;
  const scopedTargets = [
    ["scope", scopeNodeEntityName, "scopeNodeId", "scopeNodeId"],
    ["policy_scope", scopeNodeEntityName, "scopeNodeId", "scopeNodeId"],
    ["resource", resourceEntityName, "resourceId", "primaryScopeNodeId"],
    ["policy_resource", resourceEntityName, "resourceId", "primaryScopeNodeId"],
    ["service_offering", serviceOfferingEntityName, "serviceOfferingId", "scopeNodeId"],
    ["policy_offering", serviceOfferingEntityName, "serviceOfferingId", "scopeNodeId"],
    ["occurrence", occurrenceEntityName, "occurrenceId", "scopeNodeId"],
    ["booking", bookingEntityName, "bookingId", "scopeNodeId"],
    ["booking_series", bookingSeriesEntityName, "bookingSeriesId", "scopeNodeId"],
    ["waitlist_entry", waitlistEntryEntityName, "waitlistEntryId", "scopeNodeId"],
    ["waitlist-entry", waitlistEntryEntityName, "waitlistEntryId", "scopeNodeId"],
  ] as const;
  const allowedTargets = scopedTargets.map(([type, entity, id, scopeId]) => {
    const inside = withinManagerSubtree(builder, scope, "auditTarget.organizationId", `auditTarget.${scopeId}`);
    const target = builder.subQuery().select("1").from(entity, "auditTarget")
      .where(`auditTarget.organizationId = entry.organizationId AND auditTarget.${id} = entry.targetId`);
    if (entity === resourceEntityName) {
      const additional = builder.subQuery().select("1").from(resourceScopeAssignmentEntityName, "auditResourceScope")
        .where("auditResourceScope.organizationId = auditTarget.organizationId AND auditResourceScope.resourceId = auditTarget.resourceId")
        .andWhere(withinManagerSubtree(builder, scope, "auditResourceScope.organizationId", "auditResourceScope.scopeNodeId"));
      target.andWhere(`(${inside} OR EXISTS ${additional.getQuery()})`);
    } else {
      target.andWhere(inside);
    }
    return `entry.targetType = '${type}' AND EXISTS ${target.getQuery()}`;
  });
  const service = builder.subQuery().select("1").from(serviceOfferingEntityName, "auditOffering")
    .where("auditOffering.organizationId = entry.organizationId AND auditOffering.serviceId = entry.targetId");
  const serviceExists = service.getQuery();
  const serviceScope = withinManagerSubtree(builder, scope, "auditOffering.organizationId", "auditOffering.scopeNodeId");
  allowedTargets.push(`entry.targetType = 'service' AND EXISTS ${serviceExists} AND NOT EXISTS ${service.andWhere(`NOT (${serviceScope})`).getQuery()}`);
  const pool = builder.subQuery().select("1").from(resourcePoolMembershipEntityName, "auditPoolMember")
    .innerJoin(resourceEntityName, "auditPoolResource", "auditPoolResource.organizationId = auditPoolMember.organizationId AND auditPoolResource.resourceId = auditPoolMember.resourceId")
    .where("auditPoolMember.organizationId = entry.organizationId AND auditPoolMember.resourcePoolId = entry.targetId");
  const poolExists = pool.getQuery();
  const poolScope = withinManagerSubtree(builder, scope, "auditPoolResource.organizationId", "auditPoolResource.primaryScopeNodeId");
  allowedTargets.push(`entry.targetType = 'resource_pool' AND EXISTS ${poolExists} AND NOT EXISTS ${pool.andWhere(`NOT (${poolScope})`).getQuery()}`);
  const override = builder.subQuery().select("1").from(bookingOccurrenceOverrideEntityName, "auditOverride")
    .innerJoin(bookingSeriesEntityName, "auditSeries", "auditSeries.organizationId = auditOverride.organizationId AND auditSeries.bookingSeriesId = auditOverride.bookingSeriesId")
    .where("auditOverride.organizationId = entry.organizationId AND auditOverride.overrideId = entry.targetId")
    .andWhere(withinManagerSubtree(builder, scope, "auditSeries.organizationId", "auditSeries.scopeNodeId"));
  allowedTargets.push(`entry.targetType = 'booking_occurrence_override' AND EXISTS ${override.getQuery()}`);
  for (const [type, entity, id] of [
    ["payment-intent", paymentIntentEntityName, "paymentIntentId"],
    ["refund-intent", refundIntentEntityName, "refundIntentId"],
  ] as const) {
    const target = builder.subQuery().select("1").from(entity, "auditIntent")
      .innerJoin(bookingEntityName, "auditBooking",
        "auditBooking.organizationId = auditIntent.organizationId AND auditBooking.bookingId = auditIntent.bookingId")
      .where(`auditIntent.organizationId = entry.organizationId AND auditIntent.${id} = entry.targetId`)
      .andWhere(withinManagerSubtree(builder, scope, "auditBooking.organizationId", "auditBooking.scopeNodeId"));
    allowedTargets.push(`entry.targetType = '${type}' AND EXISTS ${target.getQuery()}`);
  }
  const membership = builder.subQuery().select("1").from(membershipEntityName, "auditMembership")
    .where("auditMembership.organizationId = entry.organizationId AND auditMembership.membershipId = entry.targetId")
    .andWhere(withinManagedMembership(builder, scope, "auditMembership.organizationId", "auditMembership.membershipId", "auditMembership.roles"));
  allowedTargets.push(`entry.targetType = 'membership' AND EXISTS ${membership.getQuery()}`);
  return builder.andWhere(`(${allowedTargets.join(" OR ")})`);
}

async function listSystem(manager: EntityManager, query: PublicCursorQuery) {
  const cursor = cursorIdentifier(query);
  const builder = manager.getRepository<SystemAuditEntryRecord>(
    systemAuditEntryEntityName,
  ).createQueryBuilder("entry")
    .orderBy("entry.auditEntryId", "ASC")
    .take(query.limit + 1);
  if (cursor !== null) {
    builder.where("entry.auditEntryId > :cursor", { cursor });
  }
  const rows = await builder.getMany();
  const items = rows.map(systemEntry);
  return createPublicPage({
    items: items.slice(0, query.limit),
    nextCursor: nextCursor(items, query.limit),
  });
}

function createdScope(scope: OperationScope) {
  return requireCreatedOperationScope(scope);
}

export function createTypeOrmPublicAuditQueryRepository(
  dataSource: DataSource,
): PublicAuditQueryRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return Object.freeze<PublicAuditQueryRepository>({
    async list(scope: OperationScope, query: PublicCursorQuery) {
      const activeScope = createdScope(scope);
      const validatedQuery = createPublicCursorQuery(query);
      return runDatabaseOperation(dataSource, () => (
        activeScope.kind === "SYSTEM"
          ? listSystem(dataSource.manager, validatedQuery)
          : listOrganization(
              dataSource.manager,
              activeScope,
              validatedQuery,
            )
      ));
    },
    async findById(scope: OperationScope, auditEntryId: string) {
      const activeScope = createdScope(scope);
      const id = requireIdentifier(auditEntryId);
      return runDatabaseOperation(dataSource, async () => {
        if (activeScope.kind === "SYSTEM") {
          const row = await dataSource.manager.getRepository<SystemAuditEntryRecord>(
            systemAuditEntryEntityName,
          ).findOneBy({ auditEntryId: id });
          return row === null ? null : systemEntry(row);
        }
        const query = dataSource.manager.getRepository<AuditEntryRecord>(
          auditEntryEntityName,
        ).createQueryBuilder("entry").where({
          organizationId: activeScope.organizationId,
          auditEntryId: id,
        });
        const row = await restrictAuditQuery(query, activeScope).getOne();
        return row === null ? null : organizationEntry(row);
      });
    },
  });
}
