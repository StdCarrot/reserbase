import {
  In,
  type DataSource,
  type EntityManager,
} from "typeorm";
import {
  StableError,
  createInheritedValue,
  createOccurrence,
  createOfferingAssignmentPolicy,
  createPolicyOwnerReference,
  createResource,
  createResourceRequirement,
  createSchedule,
  createServiceOffering,
  requireCreatedOperationScope,
  requireIdentifier,
  resolveInheritedPolicy,
  type BookingCommandSourceInput,
  type BookingCommandSourceRepository,
  type BookingCommandSourceSnapshot,
  type JsonCompatibleValue,
  type PolicyAssignment,
  type ResolvedInheritedPolicy,
  type Schedule,
} from "@reserbase/core";

import {
  offeringAssignmentPolicyEntityName,
  type OfferingAssignmentPolicyRecord,
} from "../entities/offering-assignment-policy.js";
import { occurrenceEntityName, type OccurrenceRecord } from "../entities/occurrence.js";
import {
  policyAssignmentEntityName,
  type PolicyAssignmentRecord,
} from "../entities/policy-assignment.js";
import {
  resourceRequirementEligibilityEntityName,
  type ResourceRequirementEligibilityRecord,
} from "../entities/resource-requirement-eligibility.js";
import {
  resourceRequirementEntityName,
  type ResourceRequirementRecord,
} from "../entities/resource-requirement.js";
import { resourceEntityName, type ResourceRecord } from "../entities/resource.js";
import {
  scheduleExceptionEntityName,
  type ScheduleExceptionRecord,
} from "../entities/schedule-exception.js";
import {
  scheduleRuleEntityName,
  type ScheduleRuleRecord,
} from "../entities/schedule-rule.js";
import {
  scopeAncestryEntityName,
  type ScopeAncestryRecord,
} from "../entities/scope-ancestry.js";
import {
  serviceOfferingEntityName,
  type ServiceOfferingRecord,
} from "../entities/service-offering.js";
import { readDatabaseTime } from "./database-time.js";
import { applyInviteOnlyOfferingAudience } from "./offering-invitations.js";
import { tenantRecordNotFound } from "./repository-errors.js";
import { requireActiveTransactionManager } from "./transaction.js";

function parseJson(value: string, label: string): JsonCompatibleValue {
  try {
    return JSON.parse(value) as JsonCompatibleValue;
  } catch (error) {
    throw new TypeError(`${label} must contain valid JSON.`, { cause: error });
  }
}

function parseArray(value: string, label: string) {
  const parsed = parseJson(value, label);
  if (!Array.isArray(parsed)) {
    throw new TypeError(`${label} must contain a JSON array.`);
  }
  return parsed;
}

function organizationId(scope: Parameters<BookingCommandSourceRepository["load"]>[0]) {
  const created = requireCreatedOperationScope(scope);
  if (created.kind !== "ORGANIZATION") {
    throw new TypeError("Booking command source requires organization scope.");
  }
  return requireIdentifier(created.organizationId);
}

function validateInput(input: BookingCommandSourceInput) {
  const requestedResourceIds = input.requestedResourceIds.map(requireIdentifier);
  if (
    requestedResourceIds.length > 64
    || new Set(requestedResourceIds).size !== requestedResourceIds.length
  ) {
    throw new TypeError("Requested resource identifiers are invalid.");
  }
  return Object.freeze({
    serviceOfferingId: requireIdentifier(input.serviceOfferingId),
    occurrenceId: input.occurrenceId === null
      ? null
      : requireIdentifier(input.occurrenceId),
    requestedResourceIds: Object.freeze(requestedResourceIds),
  });
}

function offeringFromRecord(record: ServiceOfferingRecord) {
  return createServiceOffering({
    ...record,
    ownership: record.ownerKind === "ORGANIZATION"
      ? { kind: "ORGANIZATION" }
      : { kind: "PRINCIPAL", principalId: record.ownerPrincipalId as string },
  });
}

function resourceFromRecord(record: ResourceRecord) {
  return createResource({
    organizationId: record.organizationId,
    resourceId: record.resourceId,
    primaryScopeNodeId: record.primaryScopeNodeId,
    displayName: record.displayName,
    capacity: record.capacityState === "UNLIMITED"
      ? { state: "UNLIMITED" }
      : { state: "VALUE", value: record.capacityValue as number },
    ownership: record.ownerKind === "ORGANIZATION"
      ? { kind: "ORGANIZATION" }
      : { kind: "PRINCIPAL", principalId: record.ownerPrincipalId as string },
    state: record.state,
  });
}

function occurrenceFromRecord(record: OccurrenceRecord) {
  return createOccurrence({
    organizationId: record.organizationId,
    occurrenceId: record.occurrenceId,
    serviceOfferingId: record.serviceOfferingId,
    scopeNodeId: record.scopeNodeId,
    startInstant: record.startAt.toISOString(),
    endInstant: record.endAt.toISOString(),
    timeZone: record.timeZone,
    state: record.state,
    capacityState: record.capacityState,
    capacity: record.capacity,
    reservedQuantity: record.reservedQuantity,
  }) as BookingCommandSourceSnapshot["occurrence"];
}

function scheduleFromRecords(
  record: ScheduleRuleRecord,
  exceptions: readonly ScheduleExceptionRecord[],
): Schedule {
  return createSchedule({
    timeZone: record.timeZone,
    rules: parseArray(record.rules, "Stored schedule rules") as never,
    exceptions: exceptions.map((exception) => ({
      localDate: exception.localDate,
      intervals: parseArray(exception.intervals, "Stored schedule intervals"),
    })) as never,
    startIncrementMinutes: record.startIncrementMinutes,
    duration: record.durationKind === "FIXED"
      ? { kind: "FIXED", minutes: record.durationMinutes as number }
      : {
          kind: "RANGE",
          minimumMinutes: record.minimumDurationMinutes as number,
          maximumMinutes: record.maximumDurationMinutes as number,
          incrementMinutes: record.durationIncrementMinutes as number,
        },
    setupBufferMinutes: record.setupBufferMinutes,
    cleanupBufferMinutes: record.cleanupBufferMinutes,
    leadTimeMinutes: record.leadTimeMinutes,
    bookingHorizonMinutes: record.bookingHorizonMinutes,
  });
}

async function loadSchedule(
  manager: EntityManager,
  ownerOrganizationId: string,
  ownerKind: "OFFERING" | "RESOURCE",
  ownerId: string,
) {
  const where = { organizationId: ownerOrganizationId, ownerKind, ownerId };
  const record = await manager.getRepository<ScheduleRuleRecord>(
    scheduleRuleEntityName,
  ).findOneBy(where);
  if (record === null) {
    return null;
  }
  const exceptions = await manager.getRepository<ScheduleExceptionRecord>(
    scheduleExceptionEntityName,
  ).find({ where, order: { localDate: "ASC" } });
  return scheduleFromRecords(record, exceptions);
}

function policyAssignment(record: PolicyAssignmentRecord): PolicyAssignment {
  return Object.freeze({
    owner: createPolicyOwnerReference({
      organizationId: record.organizationId,
      kind: record.ownerKind,
      ownerId: record.ownerId,
    }),
    policyKey: record.policyKey,
    value: createInheritedValue(record.state === "VALUE"
      ? { state: "VALUE", value: parseJson(record.value as string, "Policy value") }
      : { state: record.state }),
  });
}

async function loadResolvedPolicies(
  manager: EntityManager,
  ownerOrganizationId: string,
  scopeNodeId: string,
  serviceOfferingId: string,
) {
  const ancestry = await manager.getRepository<ScopeAncestryRecord>(
    scopeAncestryEntityName,
  ).find({
    where: {
      organizationId: ownerOrganizationId,
      descendantScopeNodeId: scopeNodeId,
    },
    order: { depth: "DESC" },
  });
  const scopeIds = ancestry.map(({ ancestorScopeNodeId }) => ancestorScopeNodeId);
  const assignments = await manager.getRepository<PolicyAssignmentRecord>(
    policyAssignmentEntityName,
  ).find({ where: { organizationId: ownerOrganizationId } });
  const relevant = assignments.filter((assignment) => (
    (assignment.ownerKind === "ORGANIZATION"
      && assignment.ownerId === ownerOrganizationId)
    || (assignment.ownerKind === "SCOPE" && scopeIds.includes(assignment.ownerId))
    || (assignment.ownerKind === "OFFERING"
      && assignment.ownerId === serviceOfferingId)
  ));
  const byPosition = new Map(relevant.map((assignment) => [
    `${assignment.ownerKind}:${assignment.ownerId}:${assignment.policyKey}`,
    policyAssignment(assignment),
  ]));
  const resolved: ResolvedInheritedPolicy[] = [];
  const keys = [...new Set(relevant.map(({ policyKey }) => policyKey))].sort();
  for (const policyKey of keys) {
    try {
      resolved.push(resolveInheritedPolicy({
        policyKey,
        organizationAssignment: byPosition.get(
          `ORGANIZATION:${ownerOrganizationId}:${policyKey}`,
        ) ?? null,
        scopeChain: scopeIds.map((id, depth) => ({
          organizationId: ownerOrganizationId,
          scopeNodeId: id,
          depth,
          assignment: byPosition.get(`SCOPE:${id}:${policyKey}`) ?? null,
        })),
        offeringAssignment: byPosition.get(
          `OFFERING:${serviceOfferingId}:${policyKey}`,
        ) ?? null,
      }));
    } catch (error) {
      if (!(error instanceof StableError && error.code === "POLICY_VALUE_UNRESOLVED")) {
        throw error;
      }
    }
  }
  return Object.freeze(resolved);
}

export function createTypeOrmBookingCommandSourceRepository(
  dataSource: DataSource,
  suppliedManager: EntityManager,
): BookingCommandSourceRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const manager = requireActiveTransactionManager(dataSource, suppliedManager);
  return Object.freeze<BookingCommandSourceRepository>({
    async load(
      scope: Parameters<BookingCommandSourceRepository["load"]>[0],
      suppliedInput: BookingCommandSourceInput,
      access,
    ) {
      const ownerOrganizationId = organizationId(scope);
      const input = validateInput(suppliedInput);
      const activeManager = requireActiveTransactionManager(dataSource, manager);
      const offeringQuery = activeManager.getRepository<ServiceOfferingRecord>(serviceOfferingEntityName)
        .createQueryBuilder("offering").where({
          organizationId: ownerOrganizationId,
          serviceOfferingId: input.serviceOfferingId,
          state: "ACTIVE",
        });
      if (dataSource.options.type === "postgres" || dataSource.options.type === "mysql") {
        // Schedule replacement takes an exclusive lock on this owner row.
        offeringQuery.setLock("pessimistic_read");
      }
      if (access !== "existing-booking") {
        applyInviteOnlyOfferingAudience(
          offeringQuery,
          "offering",
          scope.principal.kind === "principal" ? scope.principal.principalId : null,
        );
      }
      const offeringRecord = await offeringQuery.getOne();
      if (
        offeringRecord === null
        || offeringRecord.organizationId !== ownerOrganizationId
        || offeringRecord.serviceOfferingId !== input.serviceOfferingId
      ) {
        throw tenantRecordNotFound();
      }
      const offering = offeringFromRecord(offeringRecord);
      const occurrenceRecord = input.occurrenceId === null
        ? null
        : await activeManager.getRepository<OccurrenceRecord>(
            occurrenceEntityName,
          ).findOneBy({
            organizationId: ownerOrganizationId,
            occurrenceId: input.occurrenceId,
            serviceOfferingId: input.serviceOfferingId,
            state: "PUBLISHED",
          });
      if (input.occurrenceId !== null && occurrenceRecord === null) {
        throw tenantRecordNotFound();
      }
      const assignmentRecord = await activeManager.getRepository<OfferingAssignmentPolicyRecord>(
        offeringAssignmentPolicyEntityName,
      ).findOneBy({
        organizationId: ownerOrganizationId,
        serviceOfferingId: input.serviceOfferingId,
      });
      const requirementRecords = await activeManager.getRepository<ResourceRequirementRecord>(
        resourceRequirementEntityName,
      ).find({
        where: {
          organizationId: ownerOrganizationId,
          serviceOfferingId: input.serviceOfferingId,
          state: "ACTIVE",
        },
        order: { resourceRequirementId: "ASC" },
      });
      if (assignmentRecord === null && requirementRecords.length > 0) {
        throw new TypeError("Stored offering command configuration is incomplete.");
      }
      const requirementIds = requirementRecords.map(({ resourceRequirementId }) => (
        resourceRequirementId
      ));
      const eligibility = await activeManager.getRepository<ResourceRequirementEligibilityRecord>(
        resourceRequirementEligibilityEntityName,
      ).find({
        where: {
          organizationId: ownerOrganizationId,
          resourceRequirementId: In(requirementIds),
        },
        order: { resourceRequirementId: "ASC", resourceId: "ASC" },
      });
      const requirements = requirementRecords.map((record) => (
        createResourceRequirement({
          organizationId: ownerOrganizationId,
          resourceRequirementId: record.resourceRequirementId,
          serviceOfferingId: record.serviceOfferingId,
          targetKind: record.targetKind,
          targetId: record.targetKind === "RESOURCE"
            ? record.targetResourceId as string
            : record.targetResourcePoolId as string,
          resourceCount: record.resourceCount,
          capacityUnitsPerResource: record.capacityUnitsPerResource,
          capacityUnitBasis: record.capacityUnitBasis,
          customerSelectionAllowed: record.customerSelectionAllowed,
          deferredPoolCapacity: record.deferredPoolCapacity,
          eligibleResourceIds: eligibility.flatMap((entry) => (
            entry.resourceRequirementId === record.resourceRequirementId
              ? [entry.resourceId]
              : []
          )),
        })
      ));
      const requiredResourceIds = new Set([
        ...input.requestedResourceIds,
        ...requirements.flatMap(({ targetKind, targetId }) => (
          targetKind === "RESOURCE" ? [targetId] : []
        )),
      ]);
      const resourceIds = [...new Set([
        ...requiredResourceIds,
        ...requirements.flatMap(({ eligibleResourceIds }) => [...eligibleResourceIds]),
      ])].sort();
      const resourceRecords = resourceIds.length === 0
        ? []
        : await activeManager.getRepository<ResourceRecord>(resourceEntityName)
          .find({
            where: {
              organizationId: ownerOrganizationId,
              resourceId: In(resourceIds),
              state: "ACTIVE",
            },
            order: { resourceId: "ASC" },
          });
      const activeResourceIds = new Set(resourceRecords.map(({ resourceId }) => resourceId));
      if ([...requiredResourceIds].some((resourceId) => !activeResourceIds.has(resourceId))) {
        throw tenantRecordNotFound();
      }
      const eligibleResources = resourceRecords.map(resourceFromRecord);
      const resourceSchedules = Object.freeze((await Promise.all(
        eligibleResources.map(async ({ resourceId }) => ({
          resourceId,
          schedule: await loadSchedule(
            activeManager,
            ownerOrganizationId,
            "RESOURCE",
            resourceId,
          ),
        })),
      )).flatMap(({ resourceId, schedule }) => (
        schedule === null ? [] : [{ resourceId, schedule }]
      )));
      return Object.freeze({
        offering,
        resolvedPolicies: await loadResolvedPolicies(
          activeManager,
          ownerOrganizationId,
          offering.scopeNodeId,
          offering.serviceOfferingId,
        ),
        offeringSchedule: await loadSchedule(
          activeManager,
          ownerOrganizationId,
          "OFFERING",
          offering.serviceOfferingId,
        ),
        occurrence: occurrenceRecord === null
          ? null
          : occurrenceFromRecord(occurrenceRecord),
        assignmentPolicy: assignmentRecord === null
          ? null
          : createOfferingAssignmentPolicy(assignmentRecord),
        resourceRequirements: Object.freeze(requirements),
        eligibleResources: Object.freeze(eligibleResources),
        resourceSchedules,
        databaseTime: (await readDatabaseTime(activeManager)).toISOString(),
      });
    },
  });
}
