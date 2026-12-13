import {
  requireCreatedOperationScope,
  requireIdentifier,
  type OrganizationOperationScope,
  type PublicAuthorizationStateRepository,
} from "@reserbase/core";
import { In, type DataSource } from "typeorm";

import {
  bookingEntityName,
  type BookingRecord,
} from "../entities/booking.js";
import { bookingAllocationEntityName, type BookingAllocationRecord } from "../entities/booking-allocation.js";
import {
  bookingSeriesEntityName,
  type BookingSeriesRecord,
} from "../entities/booking-series.js";
import { occurrenceEntityName, type OccurrenceRecord } from "../entities/occurrence.js";
import { organizationEntityName } from "../entities/organization.js";
import { principalEntityName } from "../entities/principal.js";
import { paymentIntentEntityName } from "../entities/payment-intent.js";
import { refundIntentEntityName } from "../entities/refund-intent.js";
import {
  resourceEntityName,
  type ResourceRecord,
} from "../entities/resource.js";
import {
  resourceScopeAssignmentEntityName,
} from "../entities/resource-scope-assignment.js";
import { resourcePoolEntityName } from "../entities/resource-pool.js";
import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import {
  scopeAncestryEntityName,
  type ScopeAncestryRecord,
} from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { serviceEntityName } from "../entities/service.js";
import {
  serviceOfferingEntityName,
  type ServiceOfferingRecord,
} from "../entities/service-offering.js";
import {
  waitlistEntryEntityName,
  type WaitlistEntryRecord,
} from "../entities/waitlist-entry.js";
import { createTypeOrmPublicTenancyRepositories, hasExactSystemAdministrator } from "./public-tenancy-repository.js";
import { exactIdentityComparison } from "./exact-identity.js";
import { applyActiveOfferingAudience } from "./offering-invitations.js";
import { runDatabaseOperation } from "./transaction.js";

type ResourceScopeRow = Readonly<{
  organizationId: string;
  resourceId: string;
  scopeNodeId: string;
}>;

function organizationId(scope: OrganizationOperationScope): string {
  const created = requireCreatedOperationScope(scope);
  if (created.kind !== "ORGANIZATION") {
    throw new TypeError("Authorization state requires organization scope.");
  }
  return created.organizationId;
}

function identifiers(values: readonly string[]): readonly string[] {
  const normalized = values.map(requireIdentifier);
  return Object.freeze([...new Set(normalized)]);
}

function parseParticipantIds(value: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new TypeError("Stored booking participants must contain valid JSON.", {
      cause: error,
    });
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    throw new TypeError("Stored booking participants are invalid.");
  }
  return parsed;
}

async function resourcesWithScopes(
  dataSource: DataSource,
  activeOrganizationId: string,
  suppliedResourceIds: readonly string[],
) {
  const resourceIds = identifiers(suppliedResourceIds);
  if (resourceIds.length === 0) {
    return Object.freeze([]);
  }
  const resources = await dataSource.getRepository<ResourceRecord>(
    resourceEntityName,
  ).findBy({
    organizationId: activeOrganizationId,
    resourceId: In(resourceIds),
  });
  const assignments = await dataSource.getRepository<ResourceScopeRow>(
    resourceScopeAssignmentEntityName,
  ).findBy({
    organizationId: activeOrganizationId,
    resourceId: In(resourceIds),
  });
  const additional = new Map<string, string[]>();
  for (const assignment of assignments) {
    if (assignment.organizationId !== activeOrganizationId) continue;
    const values = additional.get(assignment.resourceId) ?? [];
    values.push(assignment.scopeNodeId);
    additional.set(assignment.resourceId, values);
  }
  const exactResources = resources.filter((resource) => (
    resource.organizationId === activeOrganizationId && resourceIds.includes(resource.resourceId)
  ));
  return Object.freeze(exactResources.map((resource) => Object.freeze({
    resource,
    scopeNodeIds: Object.freeze([
      resource.primaryScopeNodeId,
      ...(additional.get(resource.resourceId) ?? []),
    ]),
  })));
}

async function coveredScopeIds(
  dataSource: DataSource,
  activeOrganizationId: string,
  suppliedAncestorIds: readonly string[],
  suppliedScopeIds: readonly string[],
) {
  const ancestorIds = identifiers(suppliedAncestorIds);
  const scopeIds = identifiers(suppliedScopeIds);
  if (ancestorIds.length === 0 || scopeIds.length === 0) {
    return new Set<string>();
  }
  const exact = (left: string, right: string) => exactIdentityComparison(dataSource, left, right);
  const rows = await dataSource.getRepository<ScopeAncestryRecord>(
    scopeAncestryEntityName,
  ).createQueryBuilder("ancestry")
    .innerJoin(scopeNodeEntityName, "ancestor",
      `${exact("ancestor.organizationId", "ancestry.organizationId")} AND ${exact("ancestor.scopeNodeId", "ancestry.ancestorScopeNodeId")}`)
    .innerJoin(scopeNodeEntityName, "descendant",
      `${exact("descendant.organizationId", "ancestry.organizationId")} AND ${exact("descendant.scopeNodeId", "ancestry.descendantScopeNodeId")}`)
    .where(exact("ancestry.organizationId", ":organizationId"), { organizationId: activeOrganizationId })
    .andWhere("ancestry.ancestorScopeNodeId IN (:...ancestorIds)", { ancestorIds })
    .andWhere("ancestry.descendantScopeNodeId IN (:...scopeIds)", { scopeIds }).getMany();
  return new Set(rows.flatMap((row) => (
    row.organizationId === activeOrganizationId
    && ancestorIds.includes(row.ancestorScopeNodeId)
    && scopeIds.includes(row.descendantScopeNodeId)
      ? [row.descendantScopeNodeId] : []
  )));
}

function requireInitialized(dataSource: DataSource) {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
}

export function createTypeOrmPublicAuthorizationStateRepository(
  dataSource: DataSource,
): PublicAuthorizationStateRepository {
  requireInitialized(dataSource);
  const publicTenancy = createTypeOrmPublicTenancyRepositories(dataSource);
  const exact = (left: string, right: string) => exactIdentityComparison(dataSource, left, right);

  function findIntentBooking(
    ownerOrganizationId: string,
    kind: "PAYMENT_INTENT" | "REFUND_INTENT",
    intentId: string,
  ) {
    const entity = kind === "PAYMENT_INTENT" ? paymentIntentEntityName : refundIntentEntityName;
    const idColumn = kind === "PAYMENT_INTENT" ? "intent.paymentIntentId" : "intent.refundIntentId";
    return dataSource.getRepository<BookingRecord>(bookingEntityName).createQueryBuilder("booking")
      .select(["booking.bookingId", "booking.scopeNodeId"])
      .innerJoin(entity, "intent",
        `${exact("intent.organizationId", "booking.organizationId")} AND ${exact("intent.bookingId", "booking.bookingId")}`)
      .where(exact("booking.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
      .andWhere(exact(idColumn, ":intentId"), { intentId }).getOne();
  }

  async function findExactMembership(scope: OrganizationOperationScope, principalId: string) {
    const normalizedPrincipalId = requireIdentifier(principalId);
    const membership = await publicTenancy.memberships.findByPrincipalId(scope, normalizedPrincipalId);
    if (membership?.principalId !== normalizedPrincipalId || membership.organizationId !== organizationId(scope)) {
      return null;
    }
    const hasExactPrincipal = await runDatabaseOperation(dataSource, () => (
      dataSource.getRepository(principalEntityName).createQueryBuilder("principal")
        .where(exact("principal.principalId", ":principalId"), { principalId: normalizedPrincipalId })
        .getExists()
    ));
    return hasExactPrincipal ? membership : null;
  }

  return Object.freeze<PublicAuthorizationStateRepository>({
    async hasSystemAdministrator(principalId) {
      return hasExactSystemAdministrator(dataSource, principalId);
    },

    async hasActiveOrganization(scope) {
      const activeOrganizationId = organizationId(scope);
      return runDatabaseOperation(dataSource, () => (
        dataSource.getRepository(organizationEntityName).createQueryBuilder("organization")
          .where(exact("organization.organizationId", ":organizationId"), { organizationId: activeOrganizationId })
          .andWhere("organization.state = :state", { state: "ACTIVE" })
          .getExists()
      ));
    },

    findMembership: findExactMembership,

    findMembershipById(scope, membershipId) {
      return publicTenancy.memberships.findById(scope, requireIdentifier(membershipId));
    },

    async containsEveryScope(scope, suppliedScopeNodeIds) {
      const activeOrganizationId = organizationId(scope);
      const scopeNodeIds = identifiers(suppliedScopeNodeIds);
      if (scopeNodeIds.length === 0) return true;
      return runDatabaseOperation(dataSource, async () => {
        const rows = await dataSource.getRepository(scopeNodeEntityName).findBy({
          organizationId: activeOrganizationId,
          scopeNodeId: In(scopeNodeIds),
        });
        const exactScopeIds = new Set(rows.filter((row) => row.organizationId === activeOrganizationId)
          .map((row) => row.scopeNodeId));
        return scopeNodeIds.every((id) => exactScopeIds.has(id));
      });
    },

    async isEveryScopeWithin(scope, ancestorScopeNodeIds, suppliedScopeNodeIds) {
      const activeOrganizationId = organizationId(scope);
      const scopeNodeIds = identifiers(suppliedScopeNodeIds);
      return runDatabaseOperation(dataSource, async () => (
        (await coveredScopeIds(
          dataSource,
          activeOrganizationId,
          ancestorScopeNodeIds,
          scopeNodeIds,
        )).size === scopeNodeIds.length
      ));
    },

    async findOccurrenceScope(scope, occurrenceId) {
      return runDatabaseOperation(dataSource, async () => (
        (await dataSource.getRepository<OccurrenceRecord>(occurrenceEntityName).createQueryBuilder("occurrence")
          .select("occurrence.scopeNodeId")
          .where(exact("occurrence.organizationId", ":organizationId"), { organizationId: organizationId(scope) })
          .andWhere(exact("occurrence.occurrenceId", ":occurrenceId"), {
            occurrenceId: requireIdentifier(occurrenceId),
          }).getOne())?.scopeNodeId ?? null
      ));
    },

    async findOfferingScope(scope, serviceOfferingId) {
      return runDatabaseOperation(dataSource, async () => (
        (await dataSource.getRepository<ServiceOfferingRecord>(serviceOfferingEntityName).createQueryBuilder("offering")
          .select("offering.scopeNodeId")
          .where(exact("offering.organizationId", ":organizationId"), { organizationId: organizationId(scope) })
          .andWhere(exact("offering.serviceOfferingId", ":serviceOfferingId"), {
            serviceOfferingId: requireIdentifier(serviceOfferingId),
          }).getOne())?.scopeNodeId ?? null
      ));
    },

    async findBookingAuthorityTarget(scope, suppliedBookingId) {
      const ownerOrganizationId = organizationId(scope);
      const bookingId = requireIdentifier(suppliedBookingId);
      return runDatabaseOperation(dataSource, async () => {
        const booking = await dataSource.getRepository(bookingEntityName).createQueryBuilder("booking")
          .select("booking.scopeNodeId")
          .where(exact("booking.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .andWhere(exact("booking.bookingId", ":bookingId"), { bookingId }).getOne();
        if (booking === null) return null;
        const allocations = await dataSource.getRepository(bookingAllocationEntityName).createQueryBuilder("allocation")
          .select("allocation.targetId")
          .where(exact("allocation.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .andWhere(exact("allocation.bookingId", ":bookingId"), { bookingId })
          .andWhere("allocation.targetKind = 'RESOURCE'").getMany();
        return {
          scopeNodeId: requireIdentifier(booking.scopeNodeId),
          resourceIds: identifiers(allocations.map(({ targetId }) => requireIdentifier(targetId))),
        };
      });
    },

    async findPaymentBookingId(scope, paymentIntentId) {
      return runDatabaseOperation(dataSource, async () => (
        (await findIntentBooking(organizationId(scope), "PAYMENT_INTENT", requireIdentifier(paymentIntentId)))?.bookingId ?? null
      ));
    },

    async findBookingSeriesAuthorityTarget(scope, suppliedSeriesId, suppliedRecurrenceId) {
      const organizationId = requireCreatedOperationScope(scope).organizationId;
      const bookingSeriesId = requireIdentifier(suppliedSeriesId);
      const recurrenceId = suppliedRecurrenceId === undefined ? undefined : requireIdentifier(suppliedRecurrenceId);
      return runDatabaseOperation(dataSource, async () => {
        const series = await dataSource.getRepository<BookingSeriesRecord>(bookingSeriesEntityName)
          .createQueryBuilder("series").select("series.scopeNodeId")
          .where(exact("series.organizationId", ":organizationId"), { organizationId })
          .andWhere(exact("series.bookingSeriesId", ":bookingSeriesId"), { bookingSeriesId }).getOne();
        if (series === null) return null;
        const candidates = dataSource.getRepository<BookingRecord>(bookingEntityName)
          .createQueryBuilder("booking").select(["booking.bookingId", "booking.scopeNodeId"])
          .where(exact("booking.organizationId", ":organizationId"), { organizationId })
          .andWhere(exact("booking.bookingSeriesId", ":bookingSeriesId"), { bookingSeriesId });
        const active = candidates.clone().andWhere("booking.status IN (:...statuses)", {
          statuses: ["HOLD", "PENDING", "CONFIRMED"],
        });
        if (recurrenceId !== undefined) {
          active.andWhere(exact("booking.recurrenceId", ":recurrenceId"), { recurrenceId });
        }
        let bookings = await active.getMany();
        if (bookings.length === 0) {
          if (recurrenceId !== undefined) return null;
          bookings = await candidates.getMany();
        }
        const bookingIds = new Set(bookings.map(({ bookingId }) => bookingId));
        const allocations = bookings.length === 0 ? []
          : await dataSource.getRepository<BookingAllocationRecord>(bookingAllocationEntityName)
            .createQueryBuilder("allocation").select(["allocation.bookingId", "allocation.targetId"])
            .where(exact("allocation.organizationId", ":organizationId"), { organizationId })
            .andWhere("allocation.bookingId IN (:...bookingIds)", { bookingIds: [...bookingIds] })
            .andWhere("allocation.targetKind = 'RESOURCE'").getMany();
        return {
          scopeNodeIds: identifiers([series.scopeNodeId, ...bookings.map(({ scopeNodeId }) => scopeNodeId)]),
          resourceIds: identifiers(allocations.filter(({ bookingId }) => bookingIds.has(bookingId)).map(({ targetId }) => targetId)),
        };
      });
    },

    async findRecordScopeIds(scope, target) {
      const organizationId = requireCreatedOperationScope(scope).organizationId;
      const id = requireIdentifier(target.id);
      return runDatabaseOperation(dataSource, async () => {
        switch (target.kind) {
          case "SERVICE": {
            const exists = await dataSource.getRepository(serviceEntityName).createQueryBuilder("service")
              .where(exact("service.organizationId", ":organizationId"), { organizationId })
              .andWhere(exact("service.serviceId", ":serviceId"), { serviceId: id }).getExists();
            if (!exists) return null;
            const offerings = await dataSource.getRepository<ServiceOfferingRecord>(serviceOfferingEntityName)
              .createQueryBuilder("offering").select("offering.scopeNodeId")
              .where(exact("offering.organizationId", ":organizationId"), { organizationId })
              .andWhere(exact("offering.serviceId", ":serviceId"), { serviceId: id }).getMany();
            return identifiers(offerings.map(({ scopeNodeId }) => scopeNodeId));
          }
          case "RESOURCE_POOL": {
            const exists = await dataSource.getRepository(resourcePoolEntityName).createQueryBuilder("pool")
              .where(exact("pool.organizationId", ":organizationId"), { organizationId })
              .andWhere(exact("pool.resourcePoolId", ":resourcePoolId"), { resourcePoolId: id }).getExists();
            if (!exists) return null;
            const members = await dataSource.getRepository(resourcePoolMembershipEntityName)
              .createQueryBuilder("poolMember")
              .where(exact("poolMember.organizationId", ":organizationId"), { organizationId })
              .andWhere(exact("poolMember.resourcePoolId", ":resourcePoolId"), { resourcePoolId: id }).getMany();
            const resources = await resourcesWithScopes(dataSource, organizationId,
              members.map(({ resourceId }) => requireIdentifier(resourceId)));
            return resources.length === members.length
              ? identifiers(resources.map(({ resource }) => resource.primaryScopeNodeId)) : null;
          }
          case "WAITLIST_ENTRY": {
            const entry = await dataSource.getRepository<WaitlistEntryRecord>(waitlistEntryEntityName)
              .createQueryBuilder("entry").select("entry.scopeNodeId")
              .where(exact("entry.organizationId", ":organizationId"), { organizationId })
              .andWhere(exact("entry.waitlistEntryId", ":waitlistEntryId"), { waitlistEntryId: id }).getOne();
            return entry === null ? null : [entry.scopeNodeId];
          }
          case "PAYMENT_INTENT":
          case "REFUND_INTENT": {
            const booking = await findIntentBooking(organizationId, target.kind, id);
            return booking === null ? null : [booking.scopeNodeId];
          }
        }
      });
    },

    async containsEveryResource(scope, suppliedResourceIds) {
      const activeOrganizationId = organizationId(scope);
      const resourceIds = identifiers(suppliedResourceIds);
      if (resourceIds.length === 0) return true;
      return runDatabaseOperation(dataSource, async () => {
        const rows = await dataSource.getRepository<ResourceRecord>(resourceEntityName).findBy({
          organizationId: activeOrganizationId,
          resourceId: In(resourceIds),
        });
        const exactIds = new Set(rows.filter((row) => row.organizationId === activeOrganizationId)
          .map(({ resourceId }) => resourceId));
        return resourceIds.every((id) => exactIds.has(id));
      });
    },

    async isEveryResourceWithin(scope, ancestorScopeNodeIds, suppliedResourceIds) {
      const activeOrganizationId = organizationId(scope);
      const resourceIds = identifiers(suppliedResourceIds);
      return runDatabaseOperation(dataSource, async () => {
        const resources = await resourcesWithScopes(
          dataSource,
          activeOrganizationId,
          resourceIds,
        );
        if (resources.length !== resourceIds.length) return false;
        const allScopeIds = resources.flatMap(({ scopeNodeIds }) => scopeNodeIds);
        const covered = await coveredScopeIds(
          dataSource,
          activeOrganizationId,
          ancestorScopeNodeIds,
          allScopeIds,
        );
        return resources.every(({ scopeNodeIds }) => (
          scopeNodeIds.some((scopeNodeId) => covered.has(scopeNodeId))
        ));
      });
    },

    async isEveryResourceOwnedOrAssignedTo(
      scope,
      principalId,
      suppliedResourceIds,
    ) {
      const activeOrganizationId = organizationId(scope);
      const normalizedPrincipalId = requireIdentifier(principalId);
      const resourceIds = identifiers(suppliedResourceIds);
      const membership = await findExactMembership(scope, normalizedPrincipalId);
      if (membership === null || membership.state !== "ACTIVE") return false;
      return runDatabaseOperation(dataSource, async () => {
        const resources = await resourcesWithScopes(
          dataSource,
          activeOrganizationId,
          resourceIds,
        );
        if (resources.length !== resourceIds.length) return false;
        const allScopeIds = resources.flatMap(({ scopeNodeIds }) => scopeNodeIds);
        const covered = await coveredScopeIds(
          dataSource,
          activeOrganizationId,
          membership.assignedScopeNodeIds,
          allScopeIds,
        );
        return resources.every(({ resource, scopeNodeIds }) => (
          resource.ownerPrincipalId === normalizedPrincipalId
          || scopeNodeIds.some((scopeNodeId) => covered.has(scopeNodeId))
        ));
      });
    },

    async isCatalogTargetOwnedBy(scope, principalId, target) {
      const activeOrganizationId = organizationId(scope);
      const normalizedPrincipalId = requireIdentifier(principalId);
      const normalizedTargetId = requireIdentifier(target.targetId);
      const entity = target.kind === "RESOURCE" ? resourceEntityName : serviceOfferingEntityName;
      const idColumn = target.kind === "RESOURCE" ? "target.resourceId" : "target.serviceOfferingId";
      return runDatabaseOperation(dataSource, () =>
        dataSource.getRepository(entity).createQueryBuilder("target")
          .where(exact("target.organizationId", ":organizationId"), { organizationId: activeOrganizationId })
          .andWhere(exact(idColumn, ":targetId"), { targetId: normalizedTargetId })
          .andWhere("target.ownerKind = 'PRINCIPAL'")
          .andWhere(exact("target.ownerPrincipalId", ":principalId"), { principalId: normalizedPrincipalId })
          .getExists());
    },

    async isBookingOwnedOrParticipatedBy(scope, principalId, bookingId) {
      const activeOrganizationId = organizationId(scope);
      const normalizedPrincipalId = requireIdentifier(principalId);
      const normalizedBookingId = requireIdentifier(bookingId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await dataSource.getRepository<BookingRecord>(
          bookingEntityName,
        ).createQueryBuilder("booking")
          .where(exact("booking.organizationId", ":organizationId"), { organizationId: activeOrganizationId })
          .andWhere(exact("booking.bookingId", ":bookingId"), { bookingId: normalizedBookingId }).getOne();
        return row !== null && (
          row.createdByPrincipalId === normalizedPrincipalId
          || parseParticipantIds(row.participantIds).includes(normalizedPrincipalId)
        );
      });
    },

    async isBookingSeriesOwnedBy(scope, principalId, bookingSeriesId) {
      const activeOrganizationId = organizationId(scope);
      return runDatabaseOperation(dataSource, () => (
        dataSource.getRepository<BookingSeriesRecord>(
          bookingSeriesEntityName,
        ).createQueryBuilder("series")
          .where(exact("series.organizationId", ":organizationId"), { organizationId: activeOrganizationId })
          .andWhere(exact("series.bookingSeriesId", ":bookingSeriesId"), { bookingSeriesId: requireIdentifier(bookingSeriesId) })
          .andWhere(exact("series.createdByPrincipalId", ":principalId"), { principalId: requireIdentifier(principalId) })
          .getExists()
      ));
    },

    async isWaitlistEntryOwnedBy(scope, principalId, waitlistEntryId) {
      const activeOrganizationId = organizationId(scope);
      return runDatabaseOperation(dataSource, () => dataSource.getRepository<WaitlistEntryRecord>(waitlistEntryEntityName)
        .createQueryBuilder("entry")
        .where(exact("entry.organizationId", ":organizationId"), { organizationId: activeOrganizationId })
        .andWhere(exact("entry.waitlistEntryId", ":waitlistEntryId"), { waitlistEntryId: requireIdentifier(waitlistEntryId) })
        .andWhere(exact("entry.createdByPrincipalId", ":principalId"), { principalId: requireIdentifier(principalId) })
        .getExists());
    },

    async isOfferingVisible(scope, principalId, serviceOfferingId) {
      return runDatabaseOperation(dataSource, () => applyActiveOfferingAudience(
        dataSource.getRepository<ServiceOfferingRecord>(serviceOfferingEntityName)
          .createQueryBuilder("offering")
          .where(exact("offering.organizationId", ":organizationId"), { organizationId: organizationId(scope) })
          .andWhere(exact("offering.serviceOfferingId", ":serviceOfferingId"), {
            serviceOfferingId: requireIdentifier(serviceOfferingId),
          }),
        "offering",
        principalId,
      ).getExists());
    },
  });
}
