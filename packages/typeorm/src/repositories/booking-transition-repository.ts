import {
  StableError,
  createBooking,
  createBookingLifecyclePolicySnapshot,
  createInventoryAllocationInputs,
  createInventoryGuardKeys,
  inventoryCapacityConflict,
  occurrenceNotEligible,
  requireCreatedBookingTransition,
  requireIdentifier,
  requireTrustedOrganizationId,
  resourceAssignmentConflict,
  type Booking,
  type BookingTransition,
  type BookingTransitionRepository,
  type InventoryAllocationInput,
  type JsonCompatibleValue,
  type OrganizationRole,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import type {
  DataSource,
  EntityManager,
  ObjectLiteral,
  QueryDeepPartialEntity,
} from "typeorm";

import {
  bookingAllocationEntityName,
  type BookingAllocationRecord,
} from "../entities/booking-allocation.js";
import {
  bookingEntityName,
  type BookingRecord,
} from "../entities/booking.js";
import { inventoryGuardEntityName } from "../entities/inventory-guard.js";
import { membershipScopeAssignmentEntityName } from "../entities/membership-scope-assignment.js";
import { membershipEntityName } from "../entities/membership.js";
import {
  occurrenceEntityName,
  type OccurrenceRecord,
} from "../entities/occurrence.js";
import { resourcePoolEntityName } from "../entities/resource-pool.js";
import { resourceRequirementEntityName } from "../entities/resource-requirement.js";
import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import { resourceEntityName } from "../entities/resource.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import {
  scheduleRuleEntityName,
  type ScheduleRuleRecord,
} from "../entities/schedule-rule.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import { readDatabaseTime } from "./database-time.js";
import { tenantRecordNotFound } from "./repository-errors.js";
import {
  lockAndCheckAllocationCapacity,
  planConfiguredTransitionResourceAllocations,
  type ConfiguredTransitionAllocationPlan,
} from "./resource-allocation.js";
import {
  requireActiveTransactionManager,
  runInTransaction,
} from "./transaction.js";

export type BookingTransitionApplyOptions = Readonly<{
  allowOperationalSelection?: boolean;
  operation?: "APPROVAL" | "ASSIGNMENT" | "PARTY_SIZE" | "REASSIGNMENT"
    | "RESCHEDULE";
  preserveResourceTargets?: boolean;
  replacementAllocations?: readonly InventoryAllocationInput[];
}>;

export interface TypeOrmBookingTransitionRepository
  extends BookingTransitionRepository {
  apply(
    context: TrustedOrganizationContext,
    transition: BookingTransition,
    options?: BookingTransitionApplyOptions,
  ): Promise<Booking>;
  requireManagementAuthority(
    context: TrustedOrganizationContext,
    booking: Booking,
    affectedResourceIds?: readonly string[],
  ): Promise<void>;
  requireApprovalAuthority(
    context: TrustedOrganizationContext,
    booking: Booking,
    affectedResourceIds?: readonly string[],
  ): Promise<void>;
}

function locksRows(manager: EntityManager) {
  return manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
}

function parseJson(value: string, label: string): JsonCompatibleValue {
  try {
    return JSON.parse(value) as JsonCompatibleValue;
  } catch (error) {
    throw new TypeError(`${label} must contain valid JSON.`, { cause: error });
  }
}

function allocationFromRecord(record: BookingAllocationRecord) {
  return {
    bookingAllocationId: record.bookingAllocationId,
    resourceRequirementId: record.resourceRequirementId,
    targetKind: record.targetKind,
    targetId: record.targetId,
    quantity: record.quantity,
    allocationStartInstant: record.allocationStartAt.toISOString(),
    allocationEndInstant: record.allocationEndAt.toISOString(),
    timeZone: record.timeZone,
  } satisfies InventoryAllocationInput;
}

function bookingFromRecords(
  record: BookingRecord,
  allocationRecords: readonly BookingAllocationRecord[],
): Booking {
  const policyValue = parseJson(
    record.policySnapshot,
    "Stored booking policy snapshot",
  );
  if (
    typeof policyValue !== "object"
    || policyValue === null
    || Array.isArray(policyValue)
  ) {
    throw new TypeError("Stored booking policy snapshot must be an object.");
  }
  return createBooking({
    organizationId: record.organizationId,
    bookingId: record.bookingId,
    serviceOfferingId: record.serviceOfferingId,
    scopeNodeId: record.scopeNodeId,
    createdByPrincipalId: record.createdByPrincipalId,
    occurrenceId: record.occurrenceId,
    bookingSeriesId: record.bookingSeriesId,
    recurrenceId: record.recurrenceId,
    startInstant: record.startAt.toISOString(),
    endInstant: record.endAt.toISOString(),
    timeZone: record.timeZone,
    partySize: record.partySize,
    participantIds: parseJson(
      record.participantIds,
      "Stored booking participants",
    ) as readonly string[],
    status: record.status,
    policySnapshot: createBookingLifecyclePolicySnapshot(
      policyValue as never,
    ),
    priceSnapshot: parseJson(record.priceSnapshot, "Stored booking price"),
    unmetRequirements: parseJson(
      record.unmetRequirements,
      "Stored booking requirements",
    ) as readonly string[],
    holdExpiresInstant: record.holdExpiresAt?.toISOString() ?? null,
    cancelledInstant: record.cancelledAt?.toISOString() ?? null,
    cancelledByPrincipalId: record.cancelledByPrincipalId,
    cancellationReason: record.cancellationReason,
    completedInstant: record.completedAt?.toISOString() ?? null,
    completedByPrincipalId: record.completedByPrincipalId,
    externalIdentifiers: parseJson(
      record.externalIdentifiers,
      "Stored booking external identifiers",
    ),
    metadata: parseJson(record.metadata, "Stored booking metadata"),
    createdInstant: record.createdAt.toISOString(),
    updatedInstant: record.updatedAt.toISOString(),
    allocations: allocationRecords.map(allocationFromRecord),
  });
}

async function lockBooking(
  manager: EntityManager,
  organizationId: string,
  bookingId: string,
): Promise<BookingRecord | null> {
  const query = manager.getRepository(bookingEntityName)
    .createQueryBuilder("booking")
    .where({ organizationId, bookingId });
  if (locksRows(manager)) {
    query.setLock("pessimistic_write");
  }
  return query.getOne() as Promise<BookingRecord | null>;
}

async function loadAllocationRecords(
  manager: EntityManager,
  organizationId: string,
  bookingId: string,
) {
  return manager.getRepository(bookingAllocationEntityName).find({
    where: { organizationId, bookingId },
    order: { bookingAllocationId: "ASC" },
  }) as Promise<BookingAllocationRecord[]>;
}

async function lockOccurrence(
  manager: EntityManager,
  organizationId: string,
  occurrenceId: string,
) {
  const query = manager.getRepository(occurrenceEntityName)
    .createQueryBuilder("occurrence")
    .where({ organizationId, occurrenceId });
  if (locksRows(manager)) {
    query.setLock("pessimistic_write");
  }
  const occurrence = await query.getOne() as OccurrenceRecord | null;
  if (occurrence === null) {
    throw tenantRecordNotFound();
  }
  return occurrence;
}

async function lockOfferingSchedule(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
) {
  const query = manager.getRepository(scheduleRuleEntityName)
    .createQueryBuilder("schedule")
    .where({
      organizationId,
      ownerKind: "OFFERING",
      ownerId: serviceOfferingId,
    });
  if (locksRows(manager)) {
    query.setLock("pessimistic_write");
  }
  return query.getOne() as Promise<ScheduleRuleRecord | null>;
}

async function lockCurrentInventory(
  manager: EntityManager,
  booking: BookingRecord,
  allocations: readonly InventoryAllocationInput[],
) {
  if (booking.occurrenceId !== null) {
    await lockOfferingSchedule(
      manager,
      booking.organizationId,
      booking.serviceOfferingId,
    );
    await lockOccurrence(manager, booking.organizationId, booking.occurrenceId);
  }
  const guards = createInventoryGuardKeys(
    booking.organizationId,
    createInventoryAllocationInputs(allocations),
  );
  const guardRepository = manager.getRepository(inventoryGuardEntityName);
  for (const guard of guards) {
    await guardRepository.createQueryBuilder().insert().values(guard)
      .orIgnore().execute();
    if (locksRows(manager)) {
      await guardRepository.createQueryBuilder("guard")
        .setLock("pessimistic_write")
        .where(guard)
        .getOneOrFail();
    }
  }
  for (const allocation of allocations) {
    const entityName = allocation.targetKind === "RESOURCE"
      ? resourceEntityName
      : resourcePoolEntityName;
    const identifier = allocation.targetKind === "RESOURCE"
      ? { resourceId: allocation.targetId }
      : { resourcePoolId: allocation.targetId };
    const query = manager.getRepository(entityName).createQueryBuilder("target")
      .where({ organizationId: booking.organizationId, ...identifier });
    if (locksRows(manager)) {
      query.setLock("pessimistic_write");
    }
    if (await query.getOne() === null) {
      throw tenantRecordNotFound();
    }
    if (
      allocation.targetKind === "RESOURCE_POOL"
      && allocation.resourceRequirementId !== null
    ) {
      const requirementQuery = manager
        .getRepository(resourceRequirementEntityName)
        .createQueryBuilder("requirement")
        .where({
          organizationId: booking.organizationId,
          resourceRequirementId: allocation.resourceRequirementId,
        });
      if (locksRows(manager)) {
        requirementQuery.setLock("pessimistic_write");
      }
      if (await requirementQuery.getOne() === null) {
        throw tenantRecordNotFound();
      }
    }
  }
}

function rolesFromRaw(value: unknown): readonly OrganizationRole[] {
  const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
  return Array.isArray(parsed) ? parsed as OrganizationRole[] : [];
}

async function managementMemberships(
  manager: EntityManager,
  context: TrustedOrganizationContext,
) {
  const organizationId = requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw tenantRecordNotFound();
  }
  return manager.createQueryBuilder()
    .select("membership.membershipId", "membership_id")
    .addSelect("membership.roles", "membership_roles")
    .from(membershipEntityName, "membership")
    .where("membership.organizationId = :organizationId", { organizationId })
    .andWhere("membership.principalId = :principalId", {
      principalId: context.principal.principalId,
    })
    .andWhere("membership.state = :state", { state: "ACTIVE" })
    .getRawMany<{ membership_id: string; membership_roles: unknown }>();
}

async function managerCoversScope(
  manager: EntityManager,
  organizationId: string,
  membershipIds: readonly string[],
  scopeNodeId: string,
) {
  if (membershipIds.length === 0) {
    return false;
  }
  return (await manager.createQueryBuilder()
    .select("ancestry.depth", "depth")
    .from(membershipScopeAssignmentEntityName, "assignment")
    .innerJoin(
      scopeAncestryEntityName,
      "ancestry",
      "ancestry.organizationId = assignment.organizationId "
        + "AND ancestry.ancestorScopeNodeId = assignment.scopeNodeId "
        + "AND ancestry.descendantScopeNodeId = :scopeNodeId",
      { scopeNodeId },
    )
    .where("assignment.organizationId = :organizationId", { organizationId })
    .andWhere("assignment.membershipId IN (:...membershipIds)", {
      membershipIds,
    })
    .getRawOne()) !== undefined;
}

async function requireScopedAuthority(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  booking: Booking,
  affectedResourceIds: readonly string[],
  requiredRole: "EMPLOYEE" | "MANAGER",
) {
  const organizationId = requireTrustedOrganizationId(context);
  if (booking.organizationId !== organizationId) {
    throw tenantRecordNotFound();
  }
  const memberships = await managementMemberships(manager, context);
  if (memberships.some(({ membership_roles }) => (
    rolesFromRaw(membership_roles).includes("ORG_ADMIN")
  ))) {
    return;
  }
  const scopedMembershipIds = memberships.flatMap((row) => (
    rolesFromRaw(row.membership_roles).includes(requiredRole)
      ? [row.membership_id]
      : []
  ));
  if (!await managerCoversScope(
    manager,
    organizationId,
    scopedMembershipIds,
    booking.scopeNodeId,
  )) {
    throw tenantRecordNotFound();
  }
  for (const resourceId of [...new Set(affectedResourceIds)]) {
    const resource = await manager.getRepository(resourceEntityName).findOneBy({
      organizationId,
      resourceId,
    });
    if (resource === null) {
      throw tenantRecordNotFound();
    }
    const additional = await manager.getRepository(
      resourceScopeAssignmentEntityName,
    ).findBy({ organizationId, resourceId });
    const scopeIds = [
      resource.primaryScopeNodeId as string,
      ...additional.map((row) => row.scopeNodeId as string),
    ];
    let covered = false;
    for (const scopeNodeId of scopeIds) {
      if (await managerCoversScope(
        manager,
        organizationId,
        scopedMembershipIds,
        scopeNodeId,
      )) {
        covered = true;
        break;
      }
    }
    if (!covered) {
      throw tenantRecordNotFound();
    }
  }
}

async function requireManagementAuthority(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  booking: Booking,
  affectedResourceIds: readonly string[],
) {
  return requireScopedAuthority(
    manager,
    context,
    booking,
    affectedResourceIds,
    "MANAGER",
  );
}

async function requireApprovalAuthority(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  booking: Booking,
  affectedResourceIds: readonly string[],
) {
  const approvalRule = booking.policySnapshot.approvalRule;
  if (
    approvalRule !== undefined
    && approvalRule !== "MANAGER"
    && approvalRule !== "EMPLOYEE"
  ) {
    throw tenantRecordNotFound();
  }
  return requireScopedAuthority(
    manager,
    context,
    booking,
    affectedResourceIds,
    approvalRule === "EMPLOYEE" ? "EMPLOYEE" : "MANAGER",
  );
}

function bookingRecord(booking: Booking): BookingRecord {
  return Object.freeze({
    organizationId: booking.organizationId,
    bookingId: booking.bookingId,
    serviceOfferingId: booking.serviceOfferingId,
    scopeNodeId: booking.scopeNodeId,
    createdByPrincipalId: booking.createdByPrincipalId,
    occurrenceId: booking.occurrenceId,
    bookingSeriesId: booking.bookingSeriesId,
    recurrenceId: booking.recurrenceId,
    startAt: new Date(booking.startInstant),
    endAt: new Date(booking.endInstant),
    timeZone: booking.timeZone,
    partySize: booking.partySize,
    participantIds: JSON.stringify(booking.participantIds),
    status: booking.status,
    policySnapshot: JSON.stringify(booking.policySnapshot),
    priceSnapshot: JSON.stringify(booking.priceSnapshot),
    unmetRequirements: JSON.stringify(booking.unmetRequirements),
    holdExpiresAt: booking.holdExpiresInstant === null
      ? null
      : new Date(booking.holdExpiresInstant),
    cancelledAt: booking.cancelledInstant === null
      ? null
      : new Date(booking.cancelledInstant),
    cancelledByPrincipalId: booking.cancelledByPrincipalId,
    cancellationReason: booking.cancellationReason,
    completedAt: booking.completedInstant === null
      ? null
      : new Date(booking.completedInstant),
    completedByPrincipalId: booking.completedByPrincipalId,
    externalIdentifiers: JSON.stringify(booking.externalIdentifiers),
    metadata: JSON.stringify(booking.metadata),
    createdAt: new Date(booking.createdInstant),
    updatedAt: new Date(booking.updatedInstant),
  });
}

function allocationRecords(booking: Booking) {
  return booking.allocations.map((allocation) => ({
    organizationId: booking.organizationId,
    bookingAllocationId: allocation.bookingAllocationId,
    bookingId: booking.bookingId,
    resourceRequirementId: allocation.resourceRequirementId,
    targetKind: allocation.targetKind,
    targetId: allocation.targetId,
    quantity: allocation.quantity,
    allocationStartAt: new Date(allocation.allocationStartInstant),
    allocationEndAt: new Date(allocation.allocationEndInstant),
    timeZone: allocation.timeZone,
  } satisfies BookingAllocationRecord));
}

async function requireOffering(
  manager: EntityManager,
  booking: Booking,
  requireActive: boolean,
) {
  const query = manager.getRepository(serviceOfferingEntityName)
    .createQueryBuilder("offering")
    .where({
      organizationId: booking.organizationId,
      serviceOfferingId: booking.serviceOfferingId,
    });
  if (locksRows(manager)) {
    query.setLock("pessimistic_write");
  }
  const offering = await query.getOne();
  const expectedMode = booking.occurrenceId === null
    ? "ON_DEMAND"
    : "FIXED_OCCURRENCE";
  if (
    offering === null
    || offering.scopeNodeId !== booking.scopeNodeId
    || offering.inventoryMode !== expectedMode
    || (requireActive && offering.state !== "ACTIVE")
  ) {
    throw tenantRecordNotFound();
  }
}

function occurrenceQuantityDelta(previous: Booking | null, next: Booking) {
  const previousQuantity = previous === null ? 0 : previous.partySize;
  const nextQuantity = ["HOLD", "PENDING", "CONFIRMED"].includes(next.status)
    ? next.partySize
    : 0;
  return nextQuantity - previousQuantity;
}

function requireMatchingOccurrence(
  occurrence: OccurrenceRecord,
  booking: Booking,
) {
  if (
    occurrence.serviceOfferingId !== booking.serviceOfferingId
    || occurrence.scopeNodeId !== booking.scopeNodeId
    || occurrence.startAt.toISOString() !== booking.startInstant
    || occurrence.endAt.toISOString() !== booking.endInstant
    || occurrence.timeZone !== booking.timeZone
  ) {
    throw tenantRecordNotFound();
  }
}

async function requirePositiveOccurrenceEligibility(
  manager: EntityManager,
  booking: Booking,
  databaseTime: Date,
) {
  if (booking.occurrenceId === null) {
    return;
  }
  const schedule = await lockOfferingSchedule(
    manager,
    booking.organizationId,
    booking.serviceOfferingId,
  );
  const occurrence = await lockOccurrence(
    manager,
    booking.organizationId,
    booking.occurrenceId,
  );
  requireMatchingOccurrence(occurrence, booking);
  if (occurrence.state !== "PUBLISHED") {
    throw tenantRecordNotFound();
  }
  if (schedule === null) {
    throw tenantRecordNotFound();
  }
  const start = occurrence.startAt.getTime();
  const earliest = databaseTime.getTime()
    + schedule.leadTimeMinutes * 60_000;
  const latest = databaseTime.getTime()
    + schedule.bookingHorizonMinutes * 60_000;
  if (start < earliest || start > latest) {
    throw occurrenceNotEligible();
  }
}

async function adjustOccurrence(
  manager: EntityManager,
  previous: Booking | null,
  next: Booking,
) {
  if (next.occurrenceId === null) {
    return;
  }
  const occurrence = await lockOccurrence(
    manager,
    next.organizationId,
    next.occurrenceId,
  );
  requireMatchingOccurrence(occurrence, next);
  const delta = occurrenceQuantityDelta(previous, next);
  if (occurrence.capacityState === "UNLIMITED") {
    return;
  }
  if (delta === 0) {
    return;
  }
  const repository = manager.getRepository(occurrenceEntityName);
  const query = repository.createQueryBuilder().update().set({
    reservedQuantity: () => delta > 0
      ? `reserved_quantity + ${delta}`
      : `reserved_quantity - ${-delta}`,
  } as QueryDeepPartialEntity<ObjectLiteral>).where({
    organizationId: next.organizationId,
    occurrenceId: next.occurrenceId,
    capacityState: "FINITE",
  });
  if (delta > 0) {
    query.andWhere("state = :publishedState", {
      publishedState: "PUBLISHED",
    });
    query.andWhere("reserved_quantity + :delta <= capacity", { delta });
  } else {
    query.andWhere("reserved_quantity >= :release", { release: -delta });
  }
  if ((await query.execute()).affected !== 1) {
    throw inventoryCapacityConflict();
  }
}

function sameAllocationSet(
  left: readonly InventoryAllocationInput[],
  right: readonly InventoryAllocationInput[],
) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function allocationShape(allocation: InventoryAllocationInput) {
  return JSON.stringify({
    allocationEndInstant: allocation.allocationEndInstant,
    allocationStartInstant: allocation.allocationStartInstant,
    resourceRequirementId: allocation.resourceRequirementId,
    targetId: allocation.targetId,
    targetKind: allocation.targetKind,
    timeZone: allocation.timeZone,
  });
}

function allocationTargetShape(allocation: InventoryAllocationInput) {
  return JSON.stringify({
    resourceRequirementId: allocation.resourceRequirementId,
    targetId: allocation.targetId,
    targetKind: allocation.targetKind,
  });
}

function requirePreservedResourceTargets(
  current: readonly InventoryAllocationInput[],
  replacement: readonly InventoryAllocationInput[],
) {
  const currentTargets = current.map(allocationTargetShape).sort();
  const replacementTargets = replacement.map(allocationTargetShape).sort();
  if (
    currentTargets.length !== replacementTargets.length
    || currentTargets.some((target, index) => (
      target !== replacementTargets[index]
    ))
  ) {
    throw resourceAssignmentConflict();
  }
}

function requirePartySizeAllocationShape(
  current: readonly InventoryAllocationInput[],
  replacement: readonly InventoryAllocationInput[],
) {
  const currentShapes = current.map(allocationShape).sort();
  const replacementShapes = replacement.map(allocationShape).sort();
  if (
    currentShapes.length !== replacementShapes.length
    || currentShapes.some((shape, index) => shape !== replacementShapes[index])
  ) {
    throw new TypeError(
      "Party-size changes must preserve allocation targets and time ranges.",
    );
  }
}

function configuredBooking(
  booking: Booking,
  plan: ConfiguredTransitionAllocationPlan,
) {
  if (!plan.configured) {
    return createBooking({ ...booking, allocations: plan.allocations });
  }
  const configuredIds = [...plan.assignmentRequirementIds].sort();
  const snapshotIds = [...booking.policySnapshot.assignmentRequirementIds]
    .sort();
  if (
    booking.policySnapshot.assignmentPolicy !== plan.assignmentPolicy
    || configuredIds.length !== snapshotIds.length
    || configuredIds.some((identifier, index) => (
      identifier !== snapshotIds[index]
    ))
  ) {
    throw resourceAssignmentConflict();
  }
  const configuredIdSet = new Set(configuredIds);
  const unmetRequirements = Object.freeze([
    ...booking.unmetRequirements.filter((identifier) => (
      !configuredIdSet.has(identifier)
    )),
    ...plan.unmetRequirementIds,
  ]);
  const status = booking.holdExpiresInstant !== null
    ? "HOLD"
    : unmetRequirements.length === 0 ? "CONFIRMED" : "PENDING";
  return createBooking({
    ...booking,
    allocations: plan.allocations,
    status,
    unmetRequirements,
  });
}

function requireSameIdentity(current: Booking, next: Booking) {
  for (const key of [
    "organizationId",
    "bookingId",
    "serviceOfferingId",
    "scopeNodeId",
    "createdByPrincipalId",
    "occurrenceId",
    "bookingSeriesId",
    "recurrenceId",
    "createdInstant",
  ] as const) {
    if (current[key] !== next[key]) {
      throw tenantRecordNotFound();
    }
  }
}

export function createTypeOrmBookingTransitionRepository(
  dataSource: DataSource,
  suppliedManager: EntityManager,
): TypeOrmBookingTransitionRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const manager = requireActiveTransactionManager(dataSource, suppliedManager);
  return Object.freeze<TypeOrmBookingTransitionRepository>({
    async findById(context, bookingIdValue) {
      const organizationId = requireTrustedOrganizationId(context);
      const bookingId = requireIdentifier(bookingIdValue);
      const activeManager = requireActiveTransactionManager(dataSource, manager);
      const record = await lockBooking(activeManager, organizationId, bookingId);
      if (record === null) {
        return null;
      }
      const allocations = await loadAllocationRecords(
        activeManager,
        organizationId,
        bookingId,
      );
      const inputs = createInventoryAllocationInputs(
        allocations.map(allocationFromRecord),
      );
      await lockCurrentInventory(activeManager, record, inputs);
      return bookingFromRecords(record, allocations);
    },

    async requireManagementAuthority(context, booking, affectedResourceIds = []) {
      await requireManagementAuthority(
        requireActiveTransactionManager(dataSource, manager),
        context,
        booking,
        affectedResourceIds,
      );
    },

    async requireApprovalAuthority(context, booking, affectedResourceIds = []) {
      await requireApprovalAuthority(
        requireActiveTransactionManager(dataSource, manager),
        context,
        booking,
        affectedResourceIds,
      );
    },

    async apply(context, suppliedTransition, options = {}) {
      const organizationId = requireTrustedOrganizationId(context);
      const transition = requireCreatedBookingTransition(suppliedTransition);
      const next = transition.booking;
      if (next.organizationId !== organizationId) {
        throw tenantRecordNotFound();
      }
      const activeManager = requireActiveTransactionManager(dataSource, manager);
      const record = await lockBooking(
        activeManager,
        organizationId,
        next.bookingId,
      );
      const current = record === null
        ? null
        : bookingFromRecords(
            record,
            await loadAllocationRecords(
              activeManager,
              organizationId,
              next.bookingId,
            ),
          );
      if (record !== null && current !== null) {
        await lockCurrentInventory(activeManager, record, current.allocations);
      }
      const creating = transition.inventoryAction.kind === "RESERVE";
      if (creating !== (current === null)) {
        throw tenantRecordNotFound();
      }
      if (current !== null) {
        requireSameIdentity(current, next);
      }
      await requireOffering(activeManager, next, creating
        || transition.inventoryAction.kind === "REPLACE"
        || options.replacementAllocations !== undefined);

      const replacementAllocations = options.replacementAllocations === undefined
        ? next.allocations
        : createInventoryAllocationInputs(options.replacementAllocations);
      const replacesAllocations = transition.inventoryAction.kind === "REPLACE"
        || options.replacementAllocations !== undefined;
      if (
        transition.inventoryAction.kind === "REPLACE"
        && current !== null
        && !sameAllocationSet(
          transition.inventoryAction.previousAllocations,
          current.allocations,
        )
      ) {
        throw tenantRecordNotFound();
      }
      const databaseTime = await readDatabaseTime(activeManager);
      if (occurrenceQuantityDelta(current, next) > 0) {
        await requirePositiveOccurrenceEligibility(
          activeManager,
          next,
          databaseTime,
        );
      }
      if (
        options.operation === "PARTY_SIZE"
        && current !== null
      ) {
        requirePartySizeAllocationShape(
          current.allocations,
          replacementAllocations,
        );
      }
      if (options.preserveResourceTargets && current !== null) {
        requirePreservedResourceTargets(
          current.allocations,
          replacementAllocations,
        );
      }
      let persistedNext = replacesAllocations
        ? createBooking({ ...next, allocations: replacementAllocations })
        : next;
      if (creating || replacesAllocations) {
        const preservesPendingAssignment = current !== null
          && (
            options.operation === "RESCHEDULE"
            || options.operation === "PARTY_SIZE"
          )
          && current.policySnapshot.assignmentRequirementIds.some(
            (requirementId) => current.unmetRequirements.includes(requirementId),
          );
        const configuredPlan = await planConfiguredTransitionResourceAllocations(
          activeManager,
          organizationId,
          next.serviceOfferingId,
          next.scopeNodeId,
          replacementAllocations,
          next.startInstant,
          next.endInstant,
          next.timeZone,
          next.occurrenceId !== null,
          databaseTime,
          {
            allowOperationalSelection: options.allowOperationalSelection
              ?? false,
            ...(current === null
              ? {}
              : { excludedBookingId: current.bookingId }),
            phase: creating || preservesPendingAssignment
              ? "CREATE"
              : "CONCRETE",
          },
        );
        persistedNext = configuredBooking(next, configuredPlan);
        await lockAndCheckAllocationCapacity(
          activeManager,
          organizationId,
          persistedNext.timeZone,
          persistedNext.allocations,
          databaseTime,
          current?.bookingId,
        );
      }
      await adjustOccurrence(activeManager, current, persistedNext);

      if (creating) {
        await activeManager.getRepository(bookingEntityName).insert(
          bookingRecord(persistedNext) as unknown as ObjectLiteral,
        );
      } else {
        const result = await activeManager.getRepository(bookingEntityName)
          .update(
            { organizationId, bookingId: persistedNext.bookingId },
            bookingRecord(persistedNext) as unknown as QueryDeepPartialEntity<ObjectLiteral>,
          );
        if (result.affected !== 1) {
          throw tenantRecordNotFound();
        }
      }
      if (creating || replacesAllocations) {
        if (!creating) {
          await activeManager.getRepository(bookingAllocationEntityName).delete({
            organizationId,
            bookingId: persistedNext.bookingId,
          });
        }
        const rows = allocationRecords(persistedNext);
        if (rows.length > 0) {
          await activeManager.getRepository(bookingAllocationEntityName).insert(
            rows as unknown as ObjectLiteral[],
          );
        }
      }
      return persistedNext;
    },
  });
}

export function runTypeOrmBookingTransitionTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return runInTransaction(dataSource, operation);
}
