import {
  createInventoryAllocationInputs,
  createInventoryGuardKeys,
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  findScheduleAvailabilitySlot,
  inventoryCapacityConflict,
  maximumInventoryGuardKeysPerRequest,
  planResourceAllocations,
  requireUtcInstant,
  resourceAssignmentConflict,
  type AvailabilitySlot,
  type AssignmentPolicy,
  type BookingStatus,
  type InventoryAllocationInput,
  type InventoryGuardKey,
  type ResourceAllocationCandidate,
  type ResourceAllocationRequest,
  type ResourceCapacityConstraint,
  type ResourceRequirement,
  type Schedule,
} from "@reserbase/core";
import { In, type DataSource, type EntityManager } from "typeorm";

import { startInventoryLockMeasurement } from "../diagnostics.js";
import {
  bookingAllocationEntityName,
  type BookingAllocationRecord,
} from "../entities/booking-allocation.js";
import { bookingEntityName } from "../entities/booking.js";
import { inventoryGuardEntityName } from "../entities/inventory-guard.js";
import {
  offeringAssignmentPolicyEntityName,
  type OfferingAssignmentPolicyRecord,
} from "../entities/offering-assignment-policy.js";
import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import { resourcePoolEntityName } from "../entities/resource-pool.js";
import {
  resourceRequirementEligibilityEntityName,
  type ResourceRequirementEligibilityRecord,
} from "../entities/resource-requirement-eligibility.js";
import {
  resourceRequirementEntityName,
  type ResourceRequirementRecord,
} from "../entities/resource-requirement.js";
import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import { resourceEntityName, type ResourceRecord } from "../entities/resource.js";
import {
  scheduleExceptionEntityName,
  type ScheduleExceptionRecord,
} from "../entities/schedule-exception.js";
import {
  scheduleRuleEntityName,
  type ScheduleRuleRecord,
} from "../entities/schedule-rule.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import { tenantRecordNotFound } from "./repository-errors.js";
import { readDatabaseTime } from "./database-time.js";
import { lockMysqlInventoryGuards } from "./mysql-inventory-guards.js";

export type ConfiguredAllocationPlan = Readonly<{
  allocations: readonly InventoryAllocationInput[];
  confirmationAllowed: boolean;
  configured: boolean;
  unmetRequirementIds: readonly string[];
}>;

export type ConfiguredTransitionAllocationPlan = ConfiguredAllocationPlan &
  Readonly<{
    assignmentPolicy: AssignmentPolicy | null;
    assignmentRequirementIds: readonly string[];
  }>;

export type ConfiguredAllocationPreflight = Readonly<{
  baseFingerprint: string;
  fingerprint: string;
  guardKeys: readonly InventoryGuardKey[];
}>;

type AllocationBuffers = Pick<ScheduleRuleRecord, "setupBufferMinutes" | "cleanupBufferMinutes">;

type AllocationCatalog = Readonly<{
  offering: Readonly<{
    serviceOfferingId: string;
    serviceId: string;
    scopeNodeId: string;
    inventoryMode: string;
    state: string;
  }> | null;
  offeringBuffers: AllocationBuffers | null;
  memberships: readonly Readonly<{
    resourceId: string;
    resourcePoolId: string;
  }>[];
  pools: readonly Readonly<{
    resourcePoolId: string;
    state: string;
  }>[];
  resources: readonly ResourceRecord[];
  scheduleExceptions: readonly ScheduleExceptionRecord[];
  schedules: readonly ScheduleRuleRecord[];
  scopeAssignments: readonly Readonly<{
    resourceId: string;
    scopeNodeId: string;
  }>[];
}>;

function locksRows(manager: EntityManager) {
  return manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function parseStoredArray(value: string, label: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new TypeError(`${label} must contain valid JSON.`, { cause: error });
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError(`${label} must contain a JSON array.`);
  }
  return parsed;
}

function storedSchedule(
  record: ScheduleRuleRecord,
  exceptions: readonly ScheduleExceptionRecord[],
): Schedule {
  return createSchedule({
    timeZone: record.timeZone,
    rules: parseStoredArray(record.rules, "Stored schedule rules") as never,
    exceptions: exceptions.filter((exception) => (
      exception.ownerKind === record.ownerKind
      && exception.ownerId === record.ownerId
    )).map((exception) => ({
      localDate: exception.localDate,
      intervals: parseStoredArray(
        exception.intervals,
        "Stored schedule exception intervals",
      ),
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

type EffectiveAllocationRange = Pick<AvailabilitySlot, "allocationStartInstant" | "allocationEndInstant">;

function coverAllocationRanges(
  left: EffectiveAllocationRange,
  right: EffectiveAllocationRange,
): EffectiveAllocationRange {
  return {
    allocationStartInstant: left.allocationStartInstant < right.allocationStartInstant
      ? left.allocationStartInstant : right.allocationStartInstant,
    allocationEndInstant: left.allocationEndInstant > right.allocationEndInstant
      ? left.allocationEndInstant : right.allocationEndInstant,
  };
}

type ScheduleEvaluation = Readonly<{
  offeringRange(startInstant: string, endInstant: string): EffectiveAllocationRange;
  scheduleFor(ownerId: string): Schedule | undefined;
  slotFor(
    ownerId: string,
    visibleStartInstant: string,
    visibleEndInstant: string,
  ): EffectiveAllocationRange | null;
}>;

function createScheduleEvaluation(
  catalog: AllocationCatalog,
  databaseTime: Date,
  committedRanges?: readonly InventoryAllocationInput[],
): ScheduleEvaluation {
  const schedules = new Map(catalog.schedules.map((record) => [
    record.ownerId,
    storedSchedule(record, catalog.scheduleExceptions),
  ]));
  const scheduleFacts = new Map([...schedules].map(([ownerId, schedule]) => [
    ownerId,
    JSON.stringify(schedule),
  ]));
  const committedKey = (ownerId: string, start: string, end: string) =>
    `${ownerId}\u0000${start}\u0000${end}`;
  const committedSlots = committedRanges === undefined ? undefined : new Map(
    committedRanges.filter(({ targetKind }) => targetKind === "RESOURCE").map((allocation) => [
      committedKey(allocation.targetId, allocation.allocationStartInstant, allocation.allocationEndInstant),
      allocation,
    ]),
  );
  const slots = new Map<string, EffectiveAllocationRange | null>();
  const nowInstant = databaseTime.toISOString();
  const buffers = committedRanges === undefined ? catalog.offeringBuffers : null;
  const before = (buffers?.setupBufferMinutes ?? 0) * 60_000;
  const after = (buffers?.cleanupBufferMinutes ?? 0) * 60_000;
  const offeringRange = (startInstant: string, endInstant: string): EffectiveAllocationRange => ({
    allocationStartInstant: requireUtcInstant(new Date(Date.parse(startInstant) - before).toISOString()),
    allocationEndInstant: requireUtcInstant(new Date(Date.parse(endInstant) + after).toISOString()),
  });
  return Object.freeze({
    offeringRange,
    scheduleFor(ownerId: string) {
      return schedules.get(ownerId);
    },
    slotFor(
      ownerId: string,
      visibleStartInstant: string,
      visibleEndInstant: string,
    ) {
      if (committedSlots !== undefined) {
        return committedSlots.get(committedKey(ownerId, visibleStartInstant, visibleEndInstant)) ?? null;
      }
      const key = `${scheduleFacts.get(ownerId) ?? ownerId}\u0000`
        + `${visibleStartInstant}\u0000${visibleEndInstant}`;
      if (!slots.has(key)) {
        const schedule = schedules.get(ownerId);
        const resourceSlot = schedule === undefined ? null : findScheduleAvailabilitySlot({
          schedule,
          startInstant: visibleStartInstant,
          endInstant: visibleEndInstant,
          nowInstant,
        });
        slots.set(
          key,
          resourceSlot === null ? null : coverAllocationRanges(
            resourceSlot,
            offeringRange(visibleStartInstant, visibleEndInstant),
          ),
        );
      }
      return slots.get(key) ?? null;
    },
  });
}

function concreteCandidateAllocation(
  template: InventoryAllocationInput,
  requirement: ResourceRequirement,
  resourceId: string,
  timeZone: string,
  slot?: EffectiveAllocationRange,
) {
  return createInventoryAllocationInputs([{
    ...template,
    targetKind: "RESOURCE",
    targetId: resourceId,
    quantity: requirement.capacityUnitsPerResource,
    timeZone,
    ...(slot === undefined ? {} : {
      allocationStartInstant: slot.allocationStartInstant,
      allocationEndInstant: slot.allocationEndInstant,
    }),
  }]);
}

function inventoryGuardKeyUnion(
  organizationId: string,
  allocationGroups: readonly (readonly InventoryAllocationInput[])[],
): readonly InventoryGuardKey[] {
  const keys = new Map<string, InventoryGuardKey>();
  for (const allocations of allocationGroups) {
    for (const guard of createInventoryGuardKeys(organizationId, allocations)) {
      const serialized = `${guard.organizationId}\u0000${guard.targetKind}\u0000`
        + `${guard.targetId}\u0000${guard.localDate}`;
      if (keys.has(serialized)) {
        continue;
      }
      if (keys.size === maximumInventoryGuardKeysPerRequest) {
        throw new TypeError(
          "Inventory request may create at most 4096 guard keys.",
        );
      }
      keys.set(serialized, guard);
    }
  }
  return Object.freeze([...keys.values()].sort((left, right) => (
    compareText(left.organizationId, right.organizationId)
      || compareText(left.targetKind, right.targetKind)
      || compareText(left.targetId, right.targetId)
      || compareText(left.localDate, right.localDate)
  )));
}

function storedRequirement(
  record: ResourceRequirementRecord,
  eligibilityRecords: readonly ResourceRequirementEligibilityRecord[],
) {
  return createResourceRequirement({
    organizationId: record.organizationId,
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
    eligibleResourceIds: Object.freeze(eligibilityRecords.flatMap(
      (eligibility) => (
        eligibility.resourceRequirementId === record.resourceRequirementId
          ? [eligibility.resourceId]
          : []
      ),
    ).sort(compareText)),
  });
}

function requirementsForParty(
  requirements: readonly ResourceRequirement[],
  partySize: number,
): readonly ResourceRequirement[] {
  return requirements.map((requirement) => {
    if (requirement.capacityUnitBasis !== "PER_PARTICIPANT") return requirement;
    const units = requirement.capacityUnitsPerResource * partySize;
    if (!Number.isSafeInteger(units) || units < 1) throw inventoryCapacityConflict();
    return createResourceRequirement({
      ...requirement,
      capacityUnitsPerResource: units,
      capacityUnitBasis: "PER_BOOKING",
    });
  });
}

async function lockedConfiguration(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
  lock = true,
) {
  const policyQuery = manager.getRepository(offeringAssignmentPolicyEntityName)
    .createQueryBuilder("policy")
    .where({ organizationId, serviceOfferingId });
  const requirementQuery = manager.getRepository(resourceRequirementEntityName)
    .createQueryBuilder("requirement")
    .where({ organizationId, serviceOfferingId, state: "ACTIVE" })
    .orderBy("requirement.resourceRequirementId", "ASC");
  if (lock && locksRows(manager)) {
    policyQuery.setLock("pessimistic_read");
    requirementQuery.setLock("pessimistic_read");
  }
  const policyRecord = await policyQuery.getOne() as
    OfferingAssignmentPolicyRecord | null;
  const requirementRecords = await requirementQuery.getMany() as
    ResourceRequirementRecord[];
  const requirementIds = requirementRecords.map((record) => (
    record.resourceRequirementId
  ));
  let eligibilityRecords: ResourceRequirementEligibilityRecord[] = [];
  if (requirementIds.length > 0) {
    const eligibilityQuery = manager
      .getRepository(resourceRequirementEligibilityEntityName)
      .createQueryBuilder("eligibility")
      .where({
        organizationId,
        resourceRequirementId: In(requirementIds),
      })
      .orderBy("eligibility.resourceRequirementId", "ASC")
      .addOrderBy("eligibility.resourceId", "ASC");
    if (lock && locksRows(manager)) {
      eligibilityQuery.setLock("pessimistic_read");
    }
    eligibilityRecords = await eligibilityQuery.getMany() as
      ResourceRequirementEligibilityRecord[];
  }
  if (policyRecord === null && requirementRecords.length === 0) {
    return null;
  }
  if (policyRecord === null || requirementRecords.length === 0) {
    throw new TypeError("Stored offering resource requirements are incomplete.");
  }
  return Object.freeze({
    assignmentPolicy: createOfferingAssignmentPolicy(policyRecord),
    requirements: Object.freeze(requirementRecords.map((record) => (
      storedRequirement(record, eligibilityRecords)
    ))),
  });
}

async function loadAllocationCatalog(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
  configuration: AllocationConfiguration,
  lock: boolean,
): Promise<AllocationCatalog> {
  const requirements = configuration?.requirements ?? [];
  const poolIds = [...new Set(requirements.flatMap((requirement) => (
    requirement.targetKind === "RESOURCE_POOL" ? [requirement.targetId] : []
  )))].sort(compareText);
  const resourceIds = [...new Set(requirements.flatMap((requirement) => (
    requirement.targetKind === "RESOURCE"
      ? [requirement.targetId]
      : [...requirement.eligibleResourceIds]
  )))].sort(compareText);
  const offeringQuery = manager.getRepository(serviceOfferingEntityName)
    .createQueryBuilder("offering")
    .where({ organizationId, serviceOfferingId });
  const poolQuery = manager.getRepository(resourcePoolEntityName)
    .createQueryBuilder("pool")
    .where({ organizationId, resourcePoolId: In(poolIds) })
    .orderBy("pool.resourcePoolId", "ASC");
  const resourceQuery = manager.getRepository(resourceEntityName)
    .createQueryBuilder("resource")
    .where({ organizationId, resourceId: In(resourceIds) })
    .orderBy("resource.resourceId", "ASC");
  const scopeQuery = manager.getRepository(resourceScopeAssignmentEntityName)
    .createQueryBuilder("scopeAssignment")
    .where({ organizationId, resourceId: In(resourceIds) })
    .orderBy("scopeAssignment.resourceId", "ASC")
    .addOrderBy("scopeAssignment.scopeNodeId", "ASC");
  const membershipQuery = manager.getRepository(resourcePoolMembershipEntityName)
    .createQueryBuilder("membership")
    .where({
      organizationId,
      resourcePoolId: In(poolIds),
      resourceId: In(resourceIds),
    })
    .orderBy("membership.resourcePoolId", "ASC")
    .addOrderBy("membership.resourceId", "ASC");
  const scheduleQuery = manager.getRepository(scheduleRuleEntityName)
    .createQueryBuilder("schedule")
    .where([
      { organizationId, ownerKind: "OFFERING", ownerId: serviceOfferingId },
      { organizationId, ownerKind: "RESOURCE", ownerId: In(resourceIds) },
    ])
    .orderBy("schedule.ownerKind", "ASC")
    .addOrderBy("schedule.ownerId", "ASC");
  const scheduleExceptionQuery = manager
    .getRepository(scheduleExceptionEntityName)
    .createQueryBuilder("scheduleException")
    .where({
      organizationId,
      ownerKind: "RESOURCE",
      ownerId: In(resourceIds),
    })
    .orderBy("scheduleException.ownerId", "ASC")
    .addOrderBy("scheduleException.localDate", "ASC");
  if (lock && locksRows(manager)) {
    // Catalog edits lock the parent rows. Capacity writes serialize on inventory guards.
    offeringQuery.setLock("pessimistic_read");
    poolQuery.setLock("pessimistic_read");
    resourceQuery.setLock("pessimistic_read");
    scopeQuery.setLock("pessimistic_read");
    membershipQuery.setLock("pessimistic_read");
    scheduleQuery.setLock("pessimistic_read");
    scheduleExceptionQuery.setLock("pessimistic_read");
  }
  const offering = await offeringQuery.getOne() as AllocationCatalog["offering"];
  const pools = poolIds.length === 0 ? [] : await poolQuery.getMany() as unknown as
    AllocationCatalog["pools"];
  const resources = resourceIds.length === 0
    ? []
    : await resourceQuery.getMany() as ResourceRecord[];
  const scopeAssignments = resourceIds.length === 0
    ? []
    : await scopeQuery.getMany() as unknown as AllocationCatalog["scopeAssignments"];
  const memberships = poolIds.length === 0 || resourceIds.length === 0
    ? []
    : await membershipQuery.getMany() as unknown as AllocationCatalog["memberships"];
  const schedules = configuration === null
    ? []
    : await scheduleQuery.getMany() as ScheduleRuleRecord[];
  const offeringSchedule = schedules.find(({ ownerKind }) => ownerKind === "OFFERING");
  const scheduleExceptions = resourceIds.length === 0
    ? []
    : await scheduleExceptionQuery.getMany() as ScheduleExceptionRecord[];
  return Object.freeze({
    offering: offering === null ? null : Object.freeze({ ...offering }),
    offeringBuffers: offeringSchedule === undefined ? null : Object.freeze({
      setupBufferMinutes: offeringSchedule.setupBufferMinutes,
      cleanupBufferMinutes: offeringSchedule.cleanupBufferMinutes,
    }),
    pools: Object.freeze(pools.map((pool) => Object.freeze({ ...pool }))),
    resources: Object.freeze(resources.map((resource) => (
      Object.freeze({ ...resource })
    ))),
    scopeAssignments: Object.freeze(scopeAssignments.map((assignment) => (
      Object.freeze({ ...assignment })
    ))),
    memberships: Object.freeze(memberships.map((membership) => (
      Object.freeze({ ...membership })
    ))),
    schedules: Object.freeze(schedules.filter(({ ownerKind }) => ownerKind === "RESOURCE").map((schedule) => (
      Object.freeze({ ...schedule })
    ))),
    scheduleExceptions: Object.freeze(scheduleExceptions.map((exception) => (
      Object.freeze({ ...exception })
    ))),
  });
}

type AllocationConfiguration = Awaited<ReturnType<typeof lockedConfiguration>>;

function configuredGuardKeys(
  configuration: AllocationConfiguration,
  catalog: AllocationCatalog,
  organizationId: string,
  scopeNodeId: string,
  templates: readonly InventoryAllocationInput[],
  scheduleEvaluation: ScheduleEvaluation,
  selectConcrete = false,
  deriveResourceTimeZones = false,
): readonly InventoryGuardKey[] {
  if (configuration === null) {
    return Object.freeze([]);
  }
  if (!selectConcrete && configuration.assignmentPolicy.assignmentPolicy !== "ASSIGN_AT_HOLD") {
    if (configuration.assignmentPolicy.assignmentPolicy !== "ASSIGN_AT_APPROVAL") return Object.freeze([]);
    return createInventoryGuardKeys(organizationId, createInventoryAllocationInputs(
      templates.filter(({ targetKind }) => targetKind === "RESOURCE_POOL").map((template) => ({
        ...template,
        ...scheduleEvaluation.offeringRange(template.allocationStartInstant, template.allocationEndInstant),
      })),
    ));
  }
  const requests = allocationRequests(configuration.requirements, templates);
  const guardAllocations: Array<readonly InventoryAllocationInput[]> = [];
  for (const requirement of configuration.requirements) {
    const request = requests.find(({ resourceRequirementId }) => (
      resourceRequirementId === requirement.resourceRequirementId
    ));
    if (request === undefined) {
      continue;
    }
    const automatic = requirement.targetKind === "RESOURCE_POOL"
      && request.selectedResourceIds.length === 0;
    const requirementTemplates = templates.filter(({ resourceRequirementId }) => (
      resourceRequirementId === requirement.resourceRequirementId
    )).sort((left, right) => compareText(
      left.bookingAllocationId,
      right.bookingAllocationId,
    ));
    if (!automatic) {
      if (requirement.resourceCount !== requirementTemplates.length) {
        continue;
      }
      for (const template of requirementTemplates) {
        const resourceId = requirement.targetKind === "RESOURCE"
          ? requirement.targetId
          : template.targetId;
        const schedule = catalog.schedules.find((record) => (
          record.ownerId === resourceId
        ));
        if (schedule === undefined) {
          if (requirement.targetKind === "RESOURCE") {
            throw tenantRecordNotFound();
          }
          continue;
        }
        if (!deriveResourceTimeZones && template.timeZone !== schedule.timeZone) {
          throw new TypeError(
            "Inventory allocation timezone must match the resource schedule timezone.",
          );
        }
        const slot = scheduleEvaluation.slotFor(
          resourceId,
          template.allocationStartInstant,
          template.allocationEndInstant,
        );
        if (slot === null) {
          continue;
        }
        guardAllocations.push(concreteCandidateAllocation(
          template,
          requirement,
          resourceId,
          schedule.timeZone,
          slot,
        ));
      }
      continue;
    }
    if (requirementTemplates.length !== requirement.resourceCount) {
      continue;
    }
    const eligibleResources = catalog.resources.filter((resource) => (
      resource.state === "ACTIVE"
      && requirement.eligibleResourceIds.includes(resource.resourceId)
      && (
        resource.primaryScopeNodeId === scopeNodeId
        || catalog.scopeAssignments.some((assignment) => (
          assignment.resourceId === resource.resourceId
          && assignment.scopeNodeId === scopeNodeId
        ))
      )
      && catalog.memberships.some((membership) => (
        membership.resourceId === resource.resourceId
        && membership.resourcePoolId === requirement.targetId
      ))
    )).sort((left, right) => compareText(left.resourceId, right.resourceId));
    let mismatchedTimezone = false;
    for (const resource of eligibleResources) {
      const schedule = catalog.schedules.find((record) => (
        record.ownerId === resource.resourceId
      ));
      if (schedule === undefined) {
        continue;
      }
      for (const template of requirementTemplates) {
        if (!deriveResourceTimeZones && template.timeZone !== schedule.timeZone) {
          mismatchedTimezone = true;
          continue;
        }
        const slot = scheduleEvaluation.slotFor(
          resource.resourceId,
          template.allocationStartInstant,
          template.allocationEndInstant,
        );
        if (slot === null) {
          continue;
        }
        guardAllocations.push(concreteCandidateAllocation(
          template,
          requirement,
          resource.resourceId,
          schedule.timeZone,
          slot,
        ));
      }
    }
    const usedResourceIds = new Set<string>();
    function canAssignAllSlots(slotIndex: number): boolean {
      if (slotIndex === requirementTemplates.length) {
        return true;
      }
      for (const resource of eligibleResources) {
        if (usedResourceIds.has(resource.resourceId)) {
          continue;
        }
        const schedule = catalog.schedules.find((record) => (
          record.ownerId === resource.resourceId
        ));
        if (schedule?.timeZone !== requirementTemplates[slotIndex]!.timeZone) {
          continue;
        }
        if (
          scheduleEvaluation.slotFor(
              resource.resourceId,
              requirementTemplates[slotIndex]!.allocationStartInstant,
              requirementTemplates[slotIndex]!.allocationEndInstant,
            ) === null
        ) {
          continue;
        }
        usedResourceIds.add(resource.resourceId);
        if (canAssignAllSlots(slotIndex + 1)) {
          return true;
        }
        usedResourceIds.delete(resource.resourceId);
      }
      return false;
    }
    if (mismatchedTimezone && !canAssignAllSlots(0)) {
      throw new TypeError(
        "Inventory allocation timezone must match the resource schedule timezone.",
      );
    }
  }
  return inventoryGuardKeyUnion(organizationId, guardAllocations);
}

function allocationBaseFingerprint(
  configuration: AllocationConfiguration,
  catalog: AllocationCatalog,
  scopeNodeId: string,
) {
  const requirements = configuration?.requirements ?? [];
  const relevantResourceIds = new Set(requirements.flatMap((requirement) => (
    requirement.targetKind === "RESOURCE"
      ? [requirement.targetId]
      : [...requirement.eligibleResourceIds]
  )));
  const relevantPoolIds = new Set(requirements.flatMap((requirement) => (
    requirement.targetKind === "RESOURCE_POOL" ? [requirement.targetId] : []
  )));
  return JSON.stringify({
    offering: catalog.offering === null ? null : {
      serviceOfferingId: catalog.offering.serviceOfferingId,
      serviceId: catalog.offering.serviceId,
      scopeNodeId: catalog.offering.scopeNodeId,
      inventoryMode: catalog.offering.inventoryMode,
      state: catalog.offering.state,
    },
    offeringBuffers: catalog.offeringBuffers,
    scopeNodeId,
    assignmentPolicy: configuration?.assignmentPolicy.assignmentPolicy ?? null,
    requirements: requirements.map((requirement) => ({
      organizationId: requirement.organizationId,
      resourceRequirementId: requirement.resourceRequirementId,
      serviceOfferingId: requirement.serviceOfferingId,
      targetKind: requirement.targetKind,
      targetId: requirement.targetId,
      resourceCount: requirement.resourceCount,
      capacityUnitsPerResource: requirement.capacityUnitsPerResource,
      capacityUnitBasis: requirement.capacityUnitBasis ?? "PER_BOOKING",
      customerSelectionAllowed: requirement.customerSelectionAllowed,
      deferredPoolCapacity: requirement.deferredPoolCapacity,
      eligibleResourceIds: [...requirement.eligibleResourceIds],
    })),
    pools: catalog.pools.filter(({ resourcePoolId }) => (
      relevantPoolIds.has(resourcePoolId)
    )).map(({ resourcePoolId, state }) => ({ resourcePoolId, state })),
    resources: catalog.resources.filter(({ resourceId }) => (
      relevantResourceIds.has(resourceId)
    )).map((resource) => ({
      resourceId: resource.resourceId,
      primaryScopeNodeId: resource.primaryScopeNodeId,
      capacityState: resource.capacityState,
      capacityValue: resource.capacityValue,
      state: resource.state,
    })),
    scopeAssignments: catalog.scopeAssignments.filter(({ resourceId }) => (
      relevantResourceIds.has(resourceId)
    )).map(({ resourceId, scopeNodeId: assignedScopeNodeId }) => ({
      resourceId,
      scopeNodeId: assignedScopeNodeId,
    })),
    memberships: catalog.memberships.filter((membership) => (
      relevantResourceIds.has(membership.resourceId)
      && relevantPoolIds.has(membership.resourcePoolId)
    )).map(({ resourceId, resourcePoolId }) => ({
      resourceId,
      resourcePoolId,
    })),
    schedules: catalog.schedules.filter(({ ownerId }) => (
      relevantResourceIds.has(ownerId)
    )).map((schedule) => ({ ...schedule })),
    scheduleExceptions: catalog.scheduleExceptions.filter(({ ownerId }) => (
      relevantResourceIds.has(ownerId)
    )).map((exception) => ({ ...exception })),
  });
}

function allocationSnapshotFingerprint(
  baseFingerprint: string,
  guardKeys: readonly InventoryGuardKey[],
) {
  return JSON.stringify({ baseFingerprint, guardKeys });
}

function requireConfiguredTemplateRanges(
  configuration: AllocationConfiguration,
  templates: readonly InventoryAllocationInput[],
  visibleStartInstant: string,
  visibleEndInstant: string,
  visibleTimeZone: string,
  exactVisibleRange: boolean,
) {
  if (configuration === null) {
    return;
  }
  const visibleStart = new Date(visibleStartInstant).getTime();
  const visibleEnd = new Date(visibleEndInstant).getTime();
  if (templates.some((template) => {
    const templateStart = new Date(template.allocationStartInstant).getTime();
    const templateEnd = new Date(template.allocationEndInstant).getTime();
    return template.timeZone !== visibleTimeZone
      || (exactVisibleRange
        ? templateStart !== visibleStart || templateEnd !== visibleEnd
        : templateStart < visibleStart || templateEnd > visibleEnd);
  })) {
    throw new TypeError(
      "Configured resource allocation templates must match the visible timezone "
        + (exactVisibleRange
          ? "and range."
          : "and remain inside the visible range."),
    );
  }
}

export async function preflightConfiguredResourceAllocations(
  source: DataSource | EntityManager,
  organizationId: string,
  serviceOfferingId: string,
  scopeNodeId: string,
  templates: readonly InventoryAllocationInput[],
  visibleStartInstant: string,
  visibleEndInstant: string,
  visibleTimeZone: string,
  exactVisibleRange = false,
  deriveResourceTimeZones = false,
): Promise<ConfiguredAllocationPreflight> {
  const manager = "manager" in source ? source.manager : source;
  const configuration = await lockedConfiguration(
    manager,
    organizationId,
    serviceOfferingId,
    false,
  );
  const catalog = await loadAllocationCatalog(
    manager,
    organizationId,
    serviceOfferingId,
    configuration,
    false,
  );
  requireConfiguredTemplateRanges(
    configuration,
    templates,
    visibleStartInstant,
    visibleEndInstant,
    visibleTimeZone,
    exactVisibleRange,
  );
  const baseFingerprint = allocationBaseFingerprint(
    configuration,
    catalog,
    scopeNodeId,
  );
  if (configuration === null) {
    const guardKeys = Object.freeze([]) as readonly InventoryGuardKey[];
    return Object.freeze({
      baseFingerprint,
      fingerprint: allocationSnapshotFingerprint(baseFingerprint, guardKeys),
      guardKeys,
    });
  }
  const databaseTime = await readDatabaseTime(manager);
  const scheduleEvaluation = createScheduleEvaluation(catalog, databaseTime);
  const guardKeys = configuredGuardKeys(
    configuration,
    catalog,
    organizationId,
    scopeNodeId,
    templates,
    scheduleEvaluation,
    false,
    deriveResourceTimeZones,
  );
  return Object.freeze({
    baseFingerprint,
    fingerprint: allocationSnapshotFingerprint(baseFingerprint, guardKeys),
    guardKeys,
  });
}

type AllocationCapacityReader = (target: TargetCapacity) => Promise<readonly CapacityInterval[]>;

async function allocationCandidates(
  organizationId: string,
  scopeNodeId: string,
  catalog: AllocationCatalog,
  requirements: readonly ResourceRequirement[],
  requests: readonly ResourceAllocationRequest[],
  templates: readonly InventoryAllocationInput[],
  scheduleEvaluation: ScheduleEvaluation,
  prepareCapacity: () => Promise<void>,
  readCapacity: AllocationCapacityReader,
  options: Readonly<{
    deriveResourceTimeZones?: boolean;
    priorProposedAllocations?: readonly InventoryAllocationInput[];
  }> = {},
): Promise<readonly ResourceAllocationCandidate[]> {
  const priorProposedAllocations = options.priorProposedAllocations ?? [];
  const targetPoolIds = new Set(requirements.flatMap((requirement) => (
    requirement.targetKind === "RESOURCE_POOL" ? [requirement.targetId] : []
  )));
  const exactResourceIds = new Set(requirements.flatMap((requirement) => (
    requirement.targetKind === "RESOURCE" ? [requirement.targetId] : []
  )));
  const eligibleResourceIds = new Set(requirements.flatMap((requirement) => (
    requirement.eligibleResourceIds
  )));
  for (const targetPoolId of targetPoolIds) {
    const pool = catalog.pools.find(({ resourcePoolId }) => (
      resourcePoolId === targetPoolId
    ));
    if (pool === undefined || pool.state !== "ACTIVE") {
      throw tenantRecordNotFound();
    }
  }
  const scopeAssignments = catalog.scopeAssignments;
  const memberships = catalog.memberships;
  const schedules = catalog.schedules;
  const sortedResources = [...catalog.resources].sort((left, right) => (
    compareText(left.resourceId, right.resourceId)
  ));
  const resourcePoolIds = (resourceId: string) => memberships.flatMap(
    (membership) => membership.resourceId === resourceId
      ? [membership.resourcePoolId]
      : [],
  ).sort(compareText);
  const resourceScopeNodeIds = (resource: ResourceRecord) => [
    resource.primaryScopeNodeId,
    ...scopeAssignments.flatMap((assignment) => (
      assignment.resourceId === resource.resourceId
        ? [assignment.scopeNodeId]
        : []
    )),
  ].sort(compareText);
  const hypotheticalBySlot = new Map<
    string,
    readonly InventoryAllocationInput[]
  >();
  const hypotheticalAllocationsByResource = new Map<
    string,
    InventoryAllocationInput[]
  >();
  for (const resource of sortedResources) {
    const poolIds = resourcePoolIds(resource.resourceId);
    const scopeNodeIds = resourceScopeNodeIds(resource);
    for (const requirement of requirements) {
      const request = requests.find(({ resourceRequirementId }) => (
        resourceRequirementId === requirement.resourceRequirementId
      ));
      const poolEligible = requirement.targetKind === "RESOURCE_POOL"
        && requirement.eligibleResourceIds.includes(resource.resourceId)
        && poolIds.includes(requirement.targetId);
      const requestedCandidate = requirement.targetKind === "RESOURCE"
        ? requirement.targetId === resource.resourceId
        : poolEligible && (
            request?.selectedResourceIds.length === 0
            || request?.selectedResourceIds.includes(resource.resourceId)
          );
      if (
        resource.state !== "ACTIVE"
        || !scopeNodeIds.includes(scopeNodeId)
        || request === undefined
        || !requestedCandidate
      ) {
        continue;
      }
      const schedule = schedules.find((record) => (
        record.ownerId === resource.resourceId
      ));
      if (
        schedule === undefined
        || scheduleEvaluation.scheduleFor(resource.resourceId) === undefined
      ) {
        continue;
      }
      const requirementTemplates = templates.filter(({ resourceRequirementId }) => (
        resourceRequirementId === requirement.resourceRequirementId
      )).sort((left, right) => compareText(
        left.bookingAllocationId,
        right.bookingAllocationId,
      ));
      for (const template of requirementTemplates) {
        if (
          requirement.targetKind === "RESOURCE_POOL"
          && request.selectedResourceIds.length > 0
          && template.targetId !== resource.resourceId
        ) {
          continue;
        }
        if (!options.deriveResourceTimeZones && template.timeZone !== schedule.timeZone) {
          continue;
        }
        const slot = scheduleEvaluation.slotFor(
          resource.resourceId,
          template.allocationStartInstant,
          template.allocationEndInstant,
        );
        if (slot === null) {
          continue;
        }
        const hypothetical = concreteCandidateAllocation(
          template,
          requirement,
          resource.resourceId,
          schedule.timeZone,
          slot,
        );
        hypotheticalBySlot.set(
          `${requirement.resourceRequirementId}\u0000${resource.resourceId}`
            + `\u0000${template.bookingAllocationId}`,
          hypothetical,
        );
        const resourceAllocations = hypotheticalAllocationsByResource.get(
          resource.resourceId,
        ) ?? [];
        resourceAllocations.push(hypothetical[0]!);
        hypotheticalAllocationsByResource.set(
          resource.resourceId,
          resourceAllocations,
        );
      }
    }
  }
  await prepareCapacity();
  const candidates: ResourceAllocationCandidate[] = [];
  for (const resource of sortedResources) {
    const poolIds = resourcePoolIds(resource.resourceId);
    const scopeNodeIds = resourceScopeNodeIds(resource);
    const unavailableResourceRequirementIds: string[] = [];
    const unavailableBookingAllocationIds: string[] = [];
    let capacityConstraints: readonly ResourceCapacityConstraint[] | undefined;
    const hypotheticalAllocations = hypotheticalAllocationsByResource.get(
      resource.resourceId,
    ) ?? [];
    if (resource.capacityState === "VALUE" && hypotheticalAllocations.length > 0) {
      const target = Object.freeze<TargetCapacity>({
        allocations: hypotheticalAllocations,
        resourceRequirementId: null,
        targetId: resource.resourceId,
        targetKind: "RESOURCE",
        capacity: resource.capacityValue,
      });
      const committed = await readCapacity(target);
      const proposed = priorProposedAllocations.flatMap((allocation) => (
        allocation.targetKind === "RESOURCE"
        && allocation.targetId === resource.resourceId
          ? [Object.freeze({
              start: new Date(allocation.allocationStartInstant).getTime(),
              end: new Date(allocation.allocationEndInstant).getTime(),
              quantity: allocation.quantity,
            })]
          : []
      ));
      capacityConstraints = resourceCapacityConstraints(
        resource.capacityValue as number,
        hypotheticalAllocations,
        [...committed, ...proposed],
      );
    }
    for (const requirement of requirements) {
      const request = requests.find(({ resourceRequirementId }) => (
        resourceRequirementId === requirement.resourceRequirementId
      ));
      const poolEligible = requirement.targetKind === "RESOURCE_POOL"
        && requirement.eligibleResourceIds.includes(resource.resourceId)
        && poolIds.includes(requirement.targetId);
      const requestedCandidate = requirement.targetKind === "RESOURCE"
        ? requirement.targetId === resource.resourceId
        : poolEligible && (
            request?.selectedResourceIds.length === 0
            || request?.selectedResourceIds.includes(resource.resourceId)
          );
      if (
        request === undefined
        || !requestedCandidate
      ) {
        continue;
      }
      const requirementTemplates = templates.filter(({ resourceRequirementId }) => (
        resourceRequirementId === requirement.resourceRequirementId
      )).sort((left, right) => compareText(
        left.bookingAllocationId,
        right.bookingAllocationId,
      ));
      for (const template of requirementTemplates) {
        const hypothetical = hypotheticalBySlot.get(
          `${requirement.resourceRequirementId}\u0000${resource.resourceId}`
            + `\u0000${template.bookingAllocationId}`,
        );
        if (hypothetical === undefined) {
          unavailableBookingAllocationIds.push(template.bookingAllocationId);
          continue;
        }
      }
      if (requirementTemplates.every(({ bookingAllocationId }) => (
        unavailableBookingAllocationIds.includes(bookingAllocationId)
      ))) {
        unavailableResourceRequirementIds.push(requirement.resourceRequirementId);
      }
    }
    candidates.push(Object.freeze<ResourceAllocationCandidate>({
      organizationId,
      resourceId: resource.resourceId,
      scopeNodeIds: Object.freeze([...new Set(scopeNodeIds)]),
      resourcePoolIds: Object.freeze(poolIds),
      assignmentEligible: exactResourceIds.has(resource.resourceId)
        || eligibleResourceIds.has(resource.resourceId),
      unavailableResourceRequirementIds: Object.freeze(
        unavailableResourceRequirementIds,
      ),
      unavailableBookingAllocationIds: Object.freeze(
        [...new Set(unavailableBookingAllocationIds)],
      ),
      capacityConstraints,
      state: resource.state,
      capacity: resource.capacityState === "UNLIMITED"
        ? Object.freeze({ state: "UNLIMITED" })
        : Object.freeze({
            state: "VALUE",
            value: resource.capacityValue as number,
          }),
    }));
  }
  return Object.freeze(candidates);
}

function allocationRequests(
  requirements: readonly ResourceRequirement[],
  allocations: readonly InventoryAllocationInput[],
): readonly ResourceAllocationRequest[] {
  const requests: ResourceAllocationRequest[] = [];
  for (const requirement of requirements) {
    const templates = allocations.filter(({ resourceRequirementId }) => (
      resourceRequirementId === requirement.resourceRequirementId
    ));
    if (templates.length === 0) {
      continue;
    }
    const selectedResourceIds: string[] = [];
    if (requirement.targetKind === "RESOURCE") {
      if (templates.some((template) => (
        template.targetKind !== "RESOURCE"
        || template.targetId !== requirement.targetId
      ))) {
        throw resourceAssignmentConflict();
      }
    } else {
      const concrete = templates.filter(({ targetKind }) => (
        targetKind === "RESOURCE"
      ));
      const pooled = templates.filter(({ targetKind }) => (
        targetKind === "RESOURCE_POOL"
      ));
      if (
        (concrete.length > 0 && pooled.length > 0)
        || pooled.some(({ targetId }) => targetId !== requirement.targetId)
      ) {
        throw resourceAssignmentConflict();
      }
      selectedResourceIds.push(...concrete.map(({ targetId }) => targetId));
    }
    requests.push(Object.freeze({
      resourceRequirementId: requirement.resourceRequirementId,
      bookingAllocationIds: Object.freeze(templates.map(
        ({ bookingAllocationId }) => bookingAllocationId,
      )),
      selectedResourceIds: Object.freeze(selectedResourceIds),
    }));
  }
  if (allocations.some(({ resourceRequirementId }) => (
    resourceRequirementId === null
    || !requirements.some((requirement) => (
      requirement.resourceRequirementId === resourceRequirementId
    ))
  ))) {
    throw resourceAssignmentConflict();
  }
  return Object.freeze(requests);
}

export async function filterConfiguredAvailability(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
  scopeNodeId: string,
  slots: readonly AvailabilitySlot[],
  databaseTime: Date,
): Promise<readonly AvailabilitySlot[]> {
  if (slots.length === 0) {
    return slots;
  }
  const configuration = await lockedConfiguration(
    manager,
    organizationId,
    serviceOfferingId,
    false,
  );
  if (configuration === null) {
    return slots;
  }
  const { assignmentPolicy, requirements } = configuration;
  if (assignmentPolicy.assignmentPolicy === "MANUAL_ASSIGNMENT") {
    return slots;
  }
  const catalog = await loadAllocationCatalog(
    manager,
    organizationId,
    serviceOfferingId,
    configuration,
    false,
  );
  const activePools = new Set(catalog.pools.flatMap((pool) => (
    pool.state === "ACTIVE" ? [pool.resourcePoolId] : []
  )));
  if (requirements.some((requirement) => (
    requirement.targetKind === "RESOURCE_POOL" && !activePools.has(requirement.targetId)
  ))) {
    return Object.freeze([]);
  }
  const scheduleEvaluation = createScheduleEvaluation(catalog, databaseTime);
  const assignsConcrete = assignmentPolicy.assignmentPolicy === "ASSIGN_AT_HOLD";
  const resourceIds = catalog.resources.filter((resource) => (
    resource.state === "ACTIVE" && resource.capacityState === "VALUE"
  )).map(({ resourceId }) => resourceId);
  const deferredPoolIds = [...activePools];
  const searchBounds = slots.reduce((bounds, slot) => ({
    start: Math.min(bounds.start, Date.parse(slot.startInstant)),
    end: Math.max(bounds.end, Date.parse(slot.endInstant)),
  }), { start: Infinity, end: -Infinity });
  const offeringBufferBounds = {
    before: (catalog.offeringBuffers?.setupBufferMinutes ?? 0) * 60_000,
    after: (catalog.offeringBuffers?.cleanupBufferMinutes ?? 0) * 60_000,
  };
  const bufferBounds = assignsConcrete
    ? catalog.schedules.reduce((bounds, schedule) => ({
        before: Math.max(bounds.before, schedule.setupBufferMinutes * 60_000),
        after: Math.max(bounds.after, schedule.cleanupBufferMinutes * 60_000),
      }), offeringBufferBounds)
    : offeringBufferBounds;
  const committed = await readAvailabilityCapacity(
    manager,
    organizationId,
    databaseTime,
    new Date(searchBounds.start - bufferBounds.before),
    new Date(searchBounds.end + bufferBounds.after),
    assignsConcrete ? "RESOURCE" : "RESOURCE_POOL",
    assignsConcrete ? resourceIds : deferredPoolIds,
  );
  const requests: ResourceAllocationRequest[] = requirements.map((requirement, index) => ({
    resourceRequirementId: requirement.resourceRequirementId,
    bookingAllocationIds: Array.from(
      { length: assignsConcrete ? requirement.resourceCount : 1 },
      (_, allocationIndex) => `availability-${index}-${allocationIndex}`,
    ),
    selectedResourceIds: [],
  }));
  const available: AvailabilitySlot[] = [];
  for (const slot of slots) {
    const templates = requests.flatMap((request, index) => {
      const requirement = requirements[index]!;
      return request.bookingAllocationIds.map((bookingAllocationId): InventoryAllocationInput => ({
        bookingAllocationId,
        resourceRequirementId: requirement.resourceRequirementId,
        targetKind: requirement.targetKind,
        targetId: requirement.targetId,
        quantity: requirement.capacityUnitsPerResource,
        allocationStartInstant: slot.startInstant,
        allocationEndInstant: slot.endInstant,
        timeZone: slot.displayTimeZone,
      }));
    });
    const candidates = assignsConcrete
      ? await allocationCandidates(
          organizationId,
          scopeNodeId,
          catalog,
          requirements,
          requests,
          templates,
          scheduleEvaluation,
          async () => {},
          async (target) => availabilityIntervals(committed, target),
          { deriveResourceTimeZones: true },
        )
      : [];
    try {
      const plan = planResourceAllocations({
        organizationId,
        serviceOfferingId,
        scopeNodeId,
        assignmentPolicy,
        requirements,
        candidates,
        requests,
      });
      const offeringRange = scheduleEvaluation.offeringRange(slot.startInstant, slot.endInstant);
      if (!assignsConcrete && plan.allocations.some((allocation) => {
        const start = Date.parse(offeringRange.allocationStartInstant);
        const end = Date.parse(offeringRange.allocationEndInstant);
        const key = availabilityCapacityKey(allocation.targetId, allocation.resourceRequirementId);
        const intervals = committed.get(key) ?? [];
        return !fitsCapacity(
          allocation.quantity,
          [{ start, end, quantity: allocation.quantity }],
          intervals.filter((interval) => interval.start < end && interval.end > start),
        );
      })) {
        continue;
      }
      const range = assignsConcrete ? plan.allocations.reduce((cover, allocation) => (
        coverAllocationRanges(cover, scheduleEvaluation.slotFor(
          allocation.targetId, slot.startInstant, slot.endInstant,
        )!)
      ), offeringRange) : offeringRange;
      available.push(Object.freeze({ ...slot, ...range }));
    } catch (error) {
      if (
        typeof error !== "object"
        || error === null
        || !("code" in error)
        || error.code !== "RESOURCE_ASSIGNMENT_CONFLICT"
      ) {
        throw error;
      }
    }
  }
  return Object.freeze(available);
}

export async function planConfiguredResourceAllocations(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
  scopeNodeId: string,
  templates: readonly InventoryAllocationInput[],
  visibleStartInstant: string,
  visibleEndInstant: string,
  visibleTimeZone: string,
  exactVisibleRange: boolean,
  databaseTime: Date,
  preflight: ConfiguredAllocationPreflight,
  options: Readonly<{
    deriveResourceTimeZones?: boolean;
    partySize?: number;
    priorProposedAllocations?: readonly InventoryAllocationInput[];
  }> = {},
): Promise<ConfiguredAllocationPlan> {
  const priorProposedAllocations = Object.freeze(
    (options.priorProposedAllocations ?? []).flatMap((allocation) => (
      createInventoryAllocationInputs([allocation])
    )),
  );
  if (
    new Set(priorProposedAllocations.map(({ bookingAllocationId }) => (
      bookingAllocationId
    ))).size !== priorProposedAllocations.length
  ) {
    throw new TypeError(
      "Prior proposed allocation identifiers must be distinct.",
    );
  }
  if (priorProposedAllocations.some(({ targetKind }) => (
    targetKind !== "RESOURCE"
  ))) {
    throw new TypeError(
      "Prior proposed resource allocations must target concrete resources.",
    );
  }
  const configuration = await lockedConfiguration(
    manager,
    organizationId,
    serviceOfferingId,
  );
  const catalog = await loadAllocationCatalog(
    manager,
    organizationId,
    serviceOfferingId,
    configuration,
    true,
  );
  requireConfiguredTemplateRanges(
    configuration,
    templates,
    visibleStartInstant,
    visibleEndInstant,
    visibleTimeZone,
    exactVisibleRange,
  );
  const baseFingerprint = allocationBaseFingerprint(
    configuration,
    catalog,
    scopeNodeId,
  );
  if (baseFingerprint !== preflight.baseFingerprint) {
    throw inventoryCapacityConflict();
  }
  const scheduleEvaluation = createScheduleEvaluation(catalog, databaseTime);
  const guardKeys = configuredGuardKeys(
    configuration,
    catalog,
    organizationId,
    scopeNodeId,
    templates,
    scheduleEvaluation,
    false,
    options.deriveResourceTimeZones,
  );
  if (
    allocationSnapshotFingerprint(baseFingerprint, guardKeys)
      !== preflight.fingerprint
  ) {
    throw inventoryCapacityConflict();
  }
  if (configuration === null) {
    return Object.freeze({
      allocations: templates,
      confirmationAllowed: true,
      configured: false,
      unmetRequirementIds: Object.freeze([]),
    });
  }
  const requirements = requirementsForParty(configuration.requirements, options.partySize ?? 1);
  const requests = allocationRequests(requirements, templates);
  const candidates = configuration.assignmentPolicy.assignmentPolicy
      === "ASSIGN_AT_HOLD"
    ? await allocationCandidates(
        organizationId,
        scopeNodeId,
        catalog,
        requirements,
        requests,
        templates,
        scheduleEvaluation,
        () => ensureAndLockGuardKeys(manager, preflight.guardKeys),
        (target) => committedIntervals(manager, organizationId, target, databaseTime),
        { deriveResourceTimeZones: options.deriveResourceTimeZones, priorProposedAllocations },
      )
    : Object.freeze([]);
  let proposal;
  try {
    proposal = planResourceAllocations({
      organizationId,
      serviceOfferingId,
      scopeNodeId,
      assignmentPolicy: configuration.assignmentPolicy,
      requirements,
      candidates,
      requests,
    });
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "RESOURCE_ASSIGNMENT_CONFLICT"
      && candidates.some((candidate) => (
        (candidate.unavailableResourceRequirementIds ?? []).length > 0
        || (candidate.unavailableBookingAllocationIds ?? []).length > 0
        || (candidate.capacityConstraints ?? []).length > 0
      ))
    ) {
      throw inventoryCapacityConflict();
    }
    throw error;
  }
  const templatesById = new Map(templates.map((template) => [
    template.bookingAllocationId,
    template,
  ]));
  const allocations = createInventoryAllocationInputs(proposal.allocations.map(
    (allocation) => {
      const template = templatesById.get(allocation.bookingAllocationId);
      if (template === undefined) {
        throw resourceAssignmentConflict();
      }
      if (allocation.targetKind === "RESOURCE") {
        const schedule = scheduleEvaluation.scheduleFor(allocation.targetId);
        if (
          schedule === undefined
          || (!options.deriveResourceTimeZones && template.timeZone !== schedule.timeZone)
        ) {
          throw inventoryCapacityConflict();
        }
        const slot = scheduleEvaluation.slotFor(
          allocation.targetId,
          template.allocationStartInstant,
          template.allocationEndInstant,
        );
        if (slot === null) {
          throw inventoryCapacityConflict();
        }
        return {
          ...allocation,
          allocationStartInstant: slot.allocationStartInstant,
          allocationEndInstant: slot.allocationEndInstant,
          timeZone: schedule.timeZone,
        };
      }
      return {
        ...allocation,
        ...scheduleEvaluation.offeringRange(template.allocationStartInstant, template.allocationEndInstant),
        timeZone: template.timeZone,
      };
    },
  ));
  return Object.freeze({
    allocations,
    confirmationAllowed: proposal.confirmationAllowed,
    configured: true,
    unmetRequirementIds: proposal.unmetRequirementIds,
  });
}

export async function planConfiguredTransitionResourceAllocations(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
  scopeNodeId: string,
  templates: readonly InventoryAllocationInput[],
  visibleStartInstant: string,
  visibleEndInstant: string,
  visibleTimeZone: string,
  exactVisibleRange: boolean,
  databaseTime: Date,
  options: Readonly<{
    allowOperationalSelection: boolean;
    deriveResourceTimeZones?: boolean;
    excludedBookingIds?: readonly string[];
    partySize?: number;
    phase: "CREATE" | "CONCRETE";
    useCommittedRanges?: boolean;
    priorProposedAllocations?: readonly InventoryAllocationInput[];
  }>,
): Promise<ConfiguredTransitionAllocationPlan> {
  const configuration = await lockedConfiguration(
    manager,
    organizationId,
    serviceOfferingId,
  );
  const catalog = await loadAllocationCatalog(
    manager,
    organizationId,
    serviceOfferingId,
    configuration,
    true,
  );
  if (!options.useCommittedRanges) {
    requireConfiguredTemplateRanges(
      configuration,
      templates,
      visibleStartInstant,
      visibleEndInstant,
      visibleTimeZone,
      exactVisibleRange,
    );
  }
  if (configuration === null) {
    return Object.freeze({
      allocations: templates,
      assignmentPolicy: null,
      assignmentRequirementIds: Object.freeze([]),
      confirmationAllowed: true,
      configured: false,
      unmetRequirementIds: Object.freeze([]),
    });
  }
  if (
    options.phase === "CONCRETE"
    && (
      templates.some(({ targetKind }) => targetKind !== "RESOURCE")
      || configuration.requirements.some((configuredRequirement) => (
        templates.filter(({ resourceRequirementId }) => (
          resourceRequirementId
            === configuredRequirement.resourceRequirementId
        )).length !== configuredRequirement.resourceCount
      ))
    )
  ) {
    throw resourceAssignmentConflict();
  }
  const scheduleEvaluation = createScheduleEvaluation(
    catalog,
    databaseTime,
    options.useCommittedRanges ? templates : undefined,
  );
  const selectsConcrete = options.phase === "CONCRETE"
    || configuration.assignmentPolicy.assignmentPolicy === "ASSIGN_AT_HOLD";
  const guardKeys = configuredGuardKeys(
    configuration,
    catalog,
    organizationId,
    scopeNodeId,
    templates,
    scheduleEvaluation,
    selectsConcrete,
    options.deriveResourceTimeZones,
  );
  const requirements = requirementsForParty(configuration.requirements, options.partySize ?? 1);
  const requests = allocationRequests(requirements, templates);
  const planningRequirements = options.allowOperationalSelection
    ? Object.freeze(requirements.map((configuredRequirement) => (
        configuredRequirement.customerSelectionAllowed
          ? configuredRequirement
          : createResourceRequirement({
              ...configuredRequirement,
              customerSelectionAllowed: true,
            })
      )))
    : requirements;
  const planningPolicy = options.phase === "CREATE"
    ? configuration.assignmentPolicy
    : createOfferingAssignmentPolicy({
        ...configuration.assignmentPolicy,
        assignmentPolicy: "ASSIGN_AT_HOLD",
      });
  const candidates = selectsConcrete
    ? await allocationCandidates(
        organizationId,
        scopeNodeId,
        catalog,
        planningRequirements,
        requests,
        templates,
        scheduleEvaluation,
        () => ensureAndLockGuardKeys(manager, guardKeys),
        (target) => committedIntervals(
          manager,
          organizationId,
          target,
          databaseTime,
          options.excludedBookingIds,
        ),
        options,
      )
    : Object.freeze([]);
  let proposal;
  try {
    proposal = planResourceAllocations({
      organizationId,
      serviceOfferingId,
      scopeNodeId,
      assignmentPolicy: planningPolicy,
      requirements: planningRequirements,
      candidates,
      requests,
    });
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "RESOURCE_ASSIGNMENT_CONFLICT"
      && candidates.some((candidate) => (
        (candidate.unavailableResourceRequirementIds ?? []).length > 0
        || (candidate.unavailableBookingAllocationIds ?? []).length > 0
        || (candidate.capacityConstraints ?? []).length > 0
      ))
    ) {
      throw inventoryCapacityConflict();
    }
    throw error;
  }
  const templatesById = new Map(templates.map((template) => [
    template.bookingAllocationId,
    template,
  ]));
  const allocations = createInventoryAllocationInputs(proposal.allocations.map(
    (plannedAllocation) => {
      const template = templatesById.get(
        plannedAllocation.bookingAllocationId,
      );
      if (template === undefined) {
        throw resourceAssignmentConflict();
      }
      if (plannedAllocation.targetKind === "RESOURCE") {
        const resourceSchedule = scheduleEvaluation.scheduleFor(
          plannedAllocation.targetId,
        );
        if (
          resourceSchedule === undefined
          || (!options.deriveResourceTimeZones && template.timeZone !== resourceSchedule.timeZone)
        ) {
          throw inventoryCapacityConflict();
        }
        const slot = scheduleEvaluation.slotFor(
          plannedAllocation.targetId,
          template.allocationStartInstant,
          template.allocationEndInstant,
        );
        if (slot === null) {
          throw inventoryCapacityConflict();
        }
        return {
          ...plannedAllocation,
          allocationStartInstant: slot.allocationStartInstant,
          allocationEndInstant: slot.allocationEndInstant,
          timeZone: resourceSchedule.timeZone,
        };
      }
      return {
        ...plannedAllocation,
        ...scheduleEvaluation.offeringRange(template.allocationStartInstant, template.allocationEndInstant),
        timeZone: template.timeZone,
      };
    },
  ));
  return Object.freeze({
    allocations,
    assignmentPolicy: configuration.assignmentPolicy.assignmentPolicy,
    assignmentRequirementIds: Object.freeze(
      configuration.requirements.map(({ resourceRequirementId }) => (
        resourceRequirementId
      )),
    ),
    confirmationAllowed: proposal.confirmationAllowed,
    configured: true,
    unmetRequirementIds: proposal.unmetRequirementIds,
  });
}

type TargetCapacity = Readonly<{
  capacity: number | null;
  allocations: readonly InventoryAllocationInput[];
  resourceRequirementId: string | null;
  targetId: string;
  targetKind: "RESOURCE" | "RESOURCE_POOL";
}>;

async function ensureAndLockGuards(
  manager: EntityManager,
  allocations: readonly InventoryAllocationInput[],
  organizationId: string,
) {
  await ensureAndLockGuardKeys(
    manager,
    createInventoryGuardKeys(organizationId, allocations),
  );
}

async function ensureAndLockGuardKeys(
  manager: EntityManager,
  guards: readonly InventoryGuardKey[],
) {
  const repository = manager.getRepository(inventoryGuardEntityName);
  const rowLocks = locksRows(manager);
  const finish = rowLocks && guards.length > 0
    ? startInventoryLockMeasurement(manager.connection)
    : undefined;
  try {
    if (manager.connection.options.type === "mysql") {
      await lockMysqlInventoryGuards(manager, guards);
      return;
    }
    for (const guard of guards) {
      await repository.createQueryBuilder().insert().values(guard).orIgnore().execute();
    }
    if (!rowLocks) return;
    for (const guard of guards) {
      await repository.createQueryBuilder("guard")
        .setLock("pessimistic_write")
        .where(guard)
        .getOneOrFail();
    }
  } finally {
    finish?.();
  }
}

async function targetCapacities(
  manager: EntityManager,
  organizationId: string,
  bookingTimeZone: string,
  allocations: readonly InventoryAllocationInput[],
): Promise<readonly TargetCapacity[]> {
  const grouped = new Map<string, InventoryAllocationInput[]>();
  for (const allocation of allocations) {
    const key = allocation.targetKind === "RESOURCE"
      ? `RESOURCE\u0000${allocation.targetId}\u0000`
      : `RESOURCE_POOL\u0000${allocation.targetId}\u0000${allocation.resourceRequirementId ?? ""}`;
    const values = grouped.get(key) ?? [];
    values.push(allocation);
    grouped.set(key, values);
  }
  const targets: TargetCapacity[] = [];
  for (const key of [...grouped.keys()].sort(compareText)) {
    const [targetKind, targetId, resourceRequirementId] = key.split("\u0000") as [
      "RESOURCE" | "RESOURCE_POOL",
      string,
      string,
    ];
    const targetAllocations = grouped.get(key) as InventoryAllocationInput[];
    if (targetKind === "RESOURCE") {
      const resourceQuery = manager.getRepository(resourceEntityName)
        .createQueryBuilder("resource")
        .where({ organizationId, resourceId: targetId });
      const scheduleQuery = manager.getRepository(scheduleRuleEntityName)
        .createQueryBuilder("schedule")
        .where({ organizationId, ownerKind: "RESOURCE", ownerId: targetId });
      if (locksRows(manager)) {
        resourceQuery.setLock("pessimistic_read");
        scheduleQuery.setLock("pessimistic_read");
      }
      const resource = await resourceQuery.getOne() as ResourceRecord | null;
      const schedule = await scheduleQuery.getOne() as ScheduleRuleRecord | null;
      if (resource === null || resource.state !== "ACTIVE" || schedule === null) {
        throw tenantRecordNotFound();
      }
      if (targetAllocations.some(({ timeZone }) => timeZone !== schedule.timeZone)) {
        throw new TypeError(
          "Inventory allocation timezone must match the resource schedule timezone.",
        );
      }
      targets.push(Object.freeze({
        allocations: Object.freeze(targetAllocations),
        resourceRequirementId: null,
        targetId,
        targetKind,
        capacity: resource.capacityState === "UNLIMITED"
          ? null
          : resource.capacityValue,
      }));
      continue;
    }
    const poolQuery = manager.getRepository(resourcePoolEntityName)
      .createQueryBuilder("pool")
      .where({ organizationId, resourcePoolId: targetId });
    if (locksRows(manager)) {
      poolQuery.setLock("pessimistic_read");
    }
    const pool = await poolQuery.getOne();
    if (
      pool === null
      || pool.state !== "ACTIVE"
      || targetAllocations.some(({ timeZone }) => timeZone !== bookingTimeZone)
    ) {
      throw tenantRecordNotFound();
    }
    const requirement = await manager.getRepository(resourceRequirementEntityName)
      .findOneBy({
        organizationId,
        resourceRequirementId,
      }) as ResourceRequirementRecord | null;
    if (
      requirement === null
      || requirement.state !== "ACTIVE"
      || requirement.targetKind !== "RESOURCE_POOL"
      || requirement.targetResourcePoolId !== targetId
      || requirement.deferredPoolCapacity === null
    ) {
      throw tenantRecordNotFound();
    }
    targets.push(Object.freeze({
      allocations: Object.freeze(targetAllocations),
      resourceRequirementId,
      targetId,
      targetKind,
      capacity: requirement.deferredPoolCapacity,
    }));
  }
  return Object.freeze(targets);
}

type CapacityInterval = Readonly<{ start: number; end: number; quantity: number }>;

function resourceCapacityConstraints(
  capacity: number,
  allocations: readonly InventoryAllocationInput[],
  committed: readonly CapacityInterval[],
): readonly ResourceCapacityConstraint[] {
  if (!Number.isSafeInteger(capacity) || capacity <= 0) {
    throw new TypeError("Stored resource capacity is invalid.");
  }
  if (committed.some((interval) => (
    !Number.isFinite(interval.start)
    || !Number.isFinite(interval.end)
    || interval.start >= interval.end
    || !Number.isSafeInteger(interval.quantity)
    || interval.quantity <= 0
  ))) {
    throw new TypeError("Stored inventory allocation is invalid.");
  }
  const requested = allocations.map((allocation) => Object.freeze({
    bookingAllocationId: allocation.bookingAllocationId,
    start: new Date(allocation.allocationStartInstant).getTime(),
    end: new Date(allocation.allocationEndInstant).getTime(),
  }));
  const instants = [...new Set([
    ...requested.flatMap(({ start, end }) => [start, end]),
    ...committed.flatMap(({ start, end }) => [start, end]),
  ])].sort((left, right) => left - right);
  const constraintByAllocations = new Map<string, ResourceCapacityConstraint>();
  for (let index = 0; index < instants.length - 1; index += 1) {
    const start = instants[index]!;
    const end = instants[index + 1]!;
    if (start >= end) {
      continue;
    }
    const bookingAllocationIds = requested.flatMap((allocation) => (
      allocation.start < end && allocation.end > start
        ? [allocation.bookingAllocationId]
        : []
    )).sort(compareText);
    if (bookingAllocationIds.length === 0) {
      continue;
    }
    const committedUnits = committed.reduce((sum, interval) => (
      interval.start < end && interval.end > start
        ? sum + interval.quantity
        : sum
    ), 0);
    if (!Number.isSafeInteger(committedUnits)) {
      throw new TypeError("Stored inventory quantity is invalid.");
    }
    const availableUnits = Math.max(0, capacity - committedUnits);
    const key = bookingAllocationIds.join("\u0000");
    const existing = constraintByAllocations.get(key);
    if (existing === undefined || availableUnits < existing.availableUnits) {
      constraintByAllocations.set(key, Object.freeze({
        bookingAllocationIds: Object.freeze(bookingAllocationIds),
        availableUnits,
      }));
    }
  }
  return Object.freeze([...constraintByAllocations.values()].sort(
    (left, right) => compareText(
      left.bookingAllocationIds.join("\u0000"),
      right.bookingAllocationIds.join("\u0000"),
    ) || left.availableUnits - right.availableUnits,
  ));
}

async function committedIntervals(
  manager: EntityManager,
  organizationId: string,
  target: TargetCapacity,
  databaseTime: Date,
  excludedBookingIds: readonly string[] = [],
): Promise<readonly CapacityInterval[]> {
  const starts = target.allocations.map(({ allocationStartInstant }) => (
    new Date(allocationStartInstant).getTime()
  ));
  const ends = target.allocations.map(({ allocationEndInstant }) => (
    new Date(allocationEndInstant).getTime()
  ));
  const query = committedAllocationQuery(
    manager,
    organizationId,
    databaseTime,
    new Date(Math.min(...starts)),
    new Date(Math.max(...ends)),
  )
    .andWhere("allocation.targetKind = :targetKind", target)
    .andWhere("allocation.targetId = :targetId", target);
  if (target.resourceRequirementId !== null) {
    query.andWhere(
      "allocation.resourceRequirementId = :resourceRequirementId",
      { resourceRequirementId: target.resourceRequirementId },
    );
  }
  if (excludedBookingIds.length > 0) {
    query.andWhere("booking.bookingId NOT IN (:...excludedBookingIds)", {
      excludedBookingIds,
    });
  }
  const rows = await query.getMany() as BookingAllocationRecord[];
  return rows.map(committedInterval);
}

function committedInterval(row: BookingAllocationRecord): CapacityInterval {
  return Object.freeze({
    start: row.allocationStartAt.getTime(),
    end: row.allocationEndAt.getTime(),
    quantity: row.quantity,
  });
}

function committedAllocationQuery(
  manager: EntityManager,
  organizationId: string,
  databaseTime: Date,
  requestedStart: Date,
  requestedEnd: Date,
) {
  return manager.getRepository(bookingAllocationEntityName)
    .createQueryBuilder("allocation")
    .innerJoin(
      bookingEntityName,
      "booking",
      "booking.organizationId = allocation.organizationId "
        + "AND booking.bookingId = allocation.bookingId",
    )
    .where("allocation.organizationId = :organizationId", { organizationId })
    .andWhere("allocation.allocationStartAt < :requestedEnd", { requestedEnd })
    .andWhere("allocation.allocationEndAt > :requestedStart", { requestedStart })
    .andWhere("(booking.status IN (:...counting) OR ("
      + "booking.status = :hold AND booking.holdExpiresAt > :databaseTime))", {
      counting: ["PENDING", "CONFIRMED"] satisfies BookingStatus[],
      hold: "HOLD" satisfies BookingStatus,
      databaseTime,
    });
}

function availabilityCapacityKey(targetId: string, resourceRequirementId: string | null) {
  return `${targetId}\u0000${resourceRequirementId ?? ""}`;
}

async function readAvailabilityCapacity(
  manager: EntityManager,
  organizationId: string,
  databaseTime: Date,
  start: Date,
  end: Date,
  targetKind: "RESOURCE" | "RESOURCE_POOL",
  targetIds: readonly string[],
) {
  const committed = new Map<string, CapacityInterval[]>();
  if (targetIds.length === 0) {
    return committed;
  }
  const rows = await committedAllocationQuery(manager, organizationId, databaseTime, start, end)
    .andWhere("allocation.targetKind = :targetKind", { targetKind })
    .andWhere("allocation.targetId IN (:...targetIds)", { targetIds })
    .getMany() as BookingAllocationRecord[];
  for (const row of rows) {
    const key = availabilityCapacityKey(
      row.targetId,
      targetKind === "RESOURCE" ? null : row.resourceRequirementId,
    );
    const intervals = committed.get(key) ?? [];
    intervals.push(committedInterval(row));
    committed.set(key, intervals);
  }
  return committed;
}

function availabilityIntervals(
  committed: ReadonlyMap<string, readonly CapacityInterval[]>,
  target: TargetCapacity,
) {
  const key = availabilityCapacityKey(target.targetId, target.resourceRequirementId);
  const intervals = committed.get(key) ?? [];
  const bounds = target.allocations.reduce((current, allocation) => ({
    start: Math.min(current.start, Date.parse(allocation.allocationStartInstant)),
    end: Math.max(current.end, Date.parse(allocation.allocationEndInstant)),
  }), { start: Infinity, end: -Infinity });
  return intervals.filter((interval) => (
    interval.start < bounds.end && interval.end > bounds.start
  ));
}

function fitsCapacity(
  capacity: number,
  requested: readonly CapacityInterval[],
  committed: readonly CapacityInterval[],
) {
  const events = new Map<number, { requested: number; committed: number }>();
  const add = (interval: CapacityInterval, kind: "requested" | "committed") => {
    for (const [instant, delta] of [
      [interval.start, interval.quantity],
      [interval.end, -interval.quantity],
    ] as const) {
      const event = events.get(instant) ?? { requested: 0, committed: 0 };
      event[kind] += delta;
      events.set(instant, event);
    }
  };
  requested.forEach((interval) => add(interval, "requested"));
  committed.forEach((interval) => add(interval, "committed"));
  let requestedQuantity = 0;
  let committedQuantity = 0;
  for (const instant of [...events.keys()].sort((left, right) => left - right)) {
    const event = events.get(instant) as { requested: number; committed: number };
    requestedQuantity += event.requested;
    committedQuantity += event.committed;
    if (
      !Number.isSafeInteger(requestedQuantity)
      || !Number.isSafeInteger(committedQuantity)
      || requestedQuantity < 0
      || committedQuantity < 0
      || requestedQuantity + committedQuantity > capacity
    ) {
      return false;
    }
  }
  return true;
}

export async function lockAndCheckAllocationCapacity(
  manager: EntityManager,
  organizationId: string,
  bookingTimeZone: string,
  allocations: readonly InventoryAllocationInput[],
  databaseTime: Date,
  excludedBookingIds: readonly string[] = [],
  suppliedGuardKeys?: readonly InventoryGuardKey[],
) {
  if (allocations.length === 0) {
    return;
  }
  const targets = await targetCapacities(
    manager,
    organizationId,
    bookingTimeZone,
    allocations,
  );
  if (suppliedGuardKeys === undefined) {
    await ensureAndLockGuards(manager, allocations, organizationId);
  } else {
    await ensureAndLockGuardKeys(manager, suppliedGuardKeys);
  }
  for (const target of targets) {
    if (target.capacity === null) {
      continue;
    }
    const committed = await committedIntervals(
      manager,
      organizationId,
      target,
      databaseTime,
      excludedBookingIds,
    );
    const requested = target.allocations.map((allocation) => Object.freeze({
      start: new Date(allocation.allocationStartInstant).getTime(),
      end: new Date(allocation.allocationEndInstant).getTime(),
      quantity: allocation.quantity,
    }));
    if (!fitsCapacity(target.capacity, requested, committed)) {
      throw inventoryCapacityConflict();
    }
  }
}
