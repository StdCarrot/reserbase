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
import { bookingAllocationEntityName } from "../entities/booking-allocation.js";
import {
  bookingSeriesEntityName,
  type BookingSeriesRecord,
} from "../entities/booking-series.js";
import { occurrenceEntityName, type OccurrenceRecord } from "../entities/occurrence.js";
import { membershipEntityName } from "../entities/membership.js";
import { organizationEntityName } from "../entities/organization.js";
import { principalSystemRoleEntityName } from "../entities/principal-system-role.js";
import {
  resourceEntityName,
  type ResourceRecord,
} from "../entities/resource.js";
import {
  resourceScopeAssignmentEntityName,
} from "../entities/resource-scope-assignment.js";
import {
  scopeAncestryEntityName,
  type ScopeAncestryRecord,
} from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import {
  serviceOfferingEntityName,
  type ServiceOfferingRecord,
} from "../entities/service-offering.js";
import {
  waitlistEntryEntityName,
  type WaitlistEntryRecord,
} from "../entities/waitlist-entry.js";
import { createTypeOrmPublicTenancyRepositories } from "./public-tenancy-repository.js";
import { applyInviteOnlyOfferingAudience } from "./offering-invitations.js";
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
    const values = additional.get(assignment.resourceId) ?? [];
    values.push(assignment.scopeNodeId);
    additional.set(assignment.resourceId, values);
  }
  return Object.freeze(resources.map((resource) => Object.freeze({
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
  const rows = await dataSource.getRepository<ScopeAncestryRecord>(
    scopeAncestryEntityName,
  ).findBy({
    organizationId: activeOrganizationId,
    ancestorScopeNodeId: In(ancestorIds),
    descendantScopeNodeId: In(scopeIds),
  });
  return new Set(rows.map((row) => row.descendantScopeNodeId));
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

  return Object.freeze<PublicAuthorizationStateRepository>({
    async hasSystemAdministrator(principalId) {
      const normalizedPrincipalId = requireIdentifier(principalId);
      return runDatabaseOperation(dataSource, async () => (
        await dataSource.getRepository(principalSystemRoleEntityName).countBy({
          principalId: normalizedPrincipalId,
          role: "SYSTEM_ADMIN",
        }) === 1
      ));
    },

    async hasActiveOrganization(scope) {
      const activeOrganizationId = organizationId(scope);
      return runDatabaseOperation(dataSource, async () => (
        await dataSource.getRepository(organizationEntityName).countBy({
          organizationId: activeOrganizationId,
          state: "ACTIVE",
        }) === 1
      ));
    },

    findMembership(scope, principalId) {
      return publicTenancy.memberships.findByPrincipalId(
        scope,
        requireIdentifier(principalId),
      );
    },

    async containsEveryScope(scope, suppliedScopeNodeIds) {
      const activeOrganizationId = organizationId(scope);
      const scopeNodeIds = identifiers(suppliedScopeNodeIds);
      if (scopeNodeIds.length === 0) return true;
      return runDatabaseOperation(dataSource, async () => (
        await dataSource.getRepository(scopeNodeEntityName).countBy({
          organizationId: activeOrganizationId,
          scopeNodeId: In(scopeNodeIds),
        }) === scopeNodeIds.length
      ));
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
        (await dataSource.getRepository<OccurrenceRecord>(occurrenceEntityName).findOne({
          where: { organizationId: organizationId(scope), occurrenceId: requireIdentifier(occurrenceId) },
          select: { scopeNodeId: true },
        }))?.scopeNodeId ?? null
      ));
    },

    async findOfferingScope(scope, serviceOfferingId) {
      return runDatabaseOperation(dataSource, async () => (
        (await dataSource.getRepository<ServiceOfferingRecord>(serviceOfferingEntityName).findOne({
          where: { organizationId: organizationId(scope), serviceOfferingId: requireIdentifier(serviceOfferingId) },
          select: { scopeNodeId: true },
        }))?.scopeNodeId ?? null
      ));
    },

    async findBookingAuthorityTarget(scope, suppliedBookingId) {
      const ownerOrganizationId = organizationId(scope);
      const bookingId = requireIdentifier(suppliedBookingId);
      return runDatabaseOperation(dataSource, async () => {
        const booking = await dataSource.getRepository(bookingEntityName).findOne({
          where: { organizationId: ownerOrganizationId, bookingId },
          select: { scopeNodeId: true },
        });
        if (booking === null) return null;
        const allocations = await dataSource.getRepository(bookingAllocationEntityName).find({
          where: { organizationId: ownerOrganizationId, bookingId, targetKind: "RESOURCE" },
          select: { targetId: true },
        });
        return {
          scopeNodeId: requireIdentifier(booking.scopeNodeId),
          resourceIds: identifiers(allocations.map(({ targetId }) => requireIdentifier(targetId))),
        };
      });
    },

    async containsEveryResource(scope, suppliedResourceIds) {
      const activeOrganizationId = organizationId(scope);
      const resourceIds = identifiers(suppliedResourceIds);
      if (resourceIds.length === 0) return true;
      return runDatabaseOperation(dataSource, async () => (
        await dataSource.getRepository(resourceEntityName).countBy({
          organizationId: activeOrganizationId,
          resourceId: In(resourceIds),
        }) === resourceIds.length
      ));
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
      const membership = await publicTenancy.memberships.findByPrincipalId(
        scope,
        normalizedPrincipalId,
      );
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
      return runDatabaseOperation(dataSource, async () => {
        const where = {
          organizationId: activeOrganizationId,
          ownerKind: "PRINCIPAL",
          ownerPrincipalId: normalizedPrincipalId,
          ...(target.kind === "RESOURCE"
            ? { resourceId: normalizedTargetId }
            : { serviceOfferingId: normalizedTargetId }),
        };
        return target.kind === "RESOURCE"
          ? await dataSource.getRepository(resourceEntityName).countBy(where) === 1
          : await dataSource.getRepository(serviceOfferingEntityName)
              .countBy(where) === 1;
      });
    },

    async isBookingOwnedOrParticipatedBy(scope, principalId, bookingId) {
      const activeOrganizationId = organizationId(scope);
      const normalizedPrincipalId = requireIdentifier(principalId);
      const normalizedBookingId = requireIdentifier(bookingId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await dataSource.getRepository<BookingRecord>(
          bookingEntityName,
        ).findOneBy({
          organizationId: activeOrganizationId,
          bookingId: normalizedBookingId,
        });
        return row !== null && (
          row.createdByPrincipalId === normalizedPrincipalId
          || parseParticipantIds(row.participantIds).includes(normalizedPrincipalId)
        );
      });
    },

    async isBookingSeriesOwnedBy(scope, principalId, bookingSeriesId) {
      const activeOrganizationId = organizationId(scope);
      return runDatabaseOperation(dataSource, async () => (
        await dataSource.getRepository<BookingSeriesRecord>(
          bookingSeriesEntityName,
        ).countBy({
          organizationId: activeOrganizationId,
          bookingSeriesId: requireIdentifier(bookingSeriesId),
          createdByPrincipalId: requireIdentifier(principalId),
        }) === 1
      ));
    },

    async isWaitlistEntryOwnedBy(scope, principalId, waitlistEntryId) {
      const activeOrganizationId = organizationId(scope);
      return runDatabaseOperation(dataSource, async () => (
        await dataSource.getRepository<WaitlistEntryRecord>(
          waitlistEntryEntityName,
        ).countBy({
          organizationId: activeOrganizationId,
          waitlistEntryId: requireIdentifier(waitlistEntryId),
          createdByPrincipalId: requireIdentifier(principalId),
        }) === 1
      ));
    },

    async isOfferingVisible(scope, principalId, serviceOfferingId) {
      const activeOrganizationId = organizationId(scope);
      const normalizedPrincipalId = principalId === null
        ? null
        : requireIdentifier(principalId);
      return runDatabaseOperation(dataSource, async () => {
        const offering = await dataSource.getRepository(
          serviceOfferingEntityName,
        ).findOneBy({
          organizationId: activeOrganizationId,
          serviceOfferingId: requireIdentifier(serviceOfferingId),
          state: "ACTIVE",
        }) as ServiceOfferingRecord | null;
        if (offering === null) return false;
        if (offering.visibility === "PUBLIC") return true;
        if (normalizedPrincipalId === null) return false;
        const membership = await dataSource.getRepository(membershipEntityName)
          .findOneBy({
            organizationId: activeOrganizationId,
            principalId: normalizedPrincipalId,
            state: "ACTIVE",
          });
        if (membership === null) return false;
        if (offering.visibility === "ORGANIZATION") return true;
        return await applyInviteOnlyOfferingAudience(
          dataSource.getRepository<ServiceOfferingRecord>(serviceOfferingEntityName)
            .createQueryBuilder("offering")
            .where({ organizationId: activeOrganizationId, serviceOfferingId, state: "ACTIVE" }),
          "offering",
          normalizedPrincipalId,
        ).getExists();
      });
    },
  });
}
