import {
  StableError,
  createBooking,
  createBookingLifecyclePolicySnapshot,
  createInventoryAllocationInputs,
  createInventoryGuardKeys,
  createOrganizationOperationScope,
  inventoryCapacityConflict,
  occurrenceNotEligible,
  requireCreatedBookingTransition,
  requireCreatedBookingSeriesReplacementInput,
  requireIdentifier,
  requireTrustedOrganizationId,
  requireUtcInstant,
  rescheduleBooking,
  resourceAssignmentConflict,
  type Booking,
  type BookingSeriesReplacementInput,
  type BookingTransition,
  type BookingTransitionRepository,
  type InventoryAllocationInput,
  type JsonCompatibleValue,
  type TrustedOrganizationContext,
  type UtcInstant,
} from "@reserbase/core";
import type {
  DataSource,
  EntityManager,
  ObjectLiteral,
  QueryDeepPartialEntity,
} from "typeorm";

import { measureInventoryLock } from "../diagnostics.js";
import {
  bookingAllocationEntityName,
  type BookingAllocationRecord,
} from "../entities/booking-allocation.js";
import {
  bookingEntityName,
  type BookingRecord,
} from "../entities/booking.js";
import { inventoryGuardEntityName } from "../entities/inventory-guard.js";
import {
  occurrenceEntityName,
  type OccurrenceRecord,
} from "../entities/occurrence.js";
import { paymentIntentEntityName, type PaymentIntentRow } from "../entities/payment-intent.js";
import { resourcePoolEntityName } from "../entities/resource-pool.js";
import { resourceRequirementEntityName } from "../entities/resource-requirement.js";
import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import { resourceEntityName } from "../entities/resource.js";
import {
  scheduleRuleEntityName,
  type ScheduleRuleRecord,
} from "../entities/schedule-rule.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import { waitlistEntryEntityName } from "../entities/waitlist-entry.js";
import { readDatabaseTime } from "./database-time.js";
import { exactIdentityComparison } from "./exact-identity.js";
import { FixedHoldReclamationRace } from "./inventory-retry.js";
import { activeMemberships, coversLinkedScopes } from "./live-operation-authority.js";
import { lockMysqlInventoryGuards } from "./mysql-inventory-guards.js";
import { tenantRecordNotFound } from "./repository-errors.js";
import { requireReservationPersistenceInstants } from "./reservation-persistence-instants.js";
import { waitlistEntryIdForBooking } from "./waitlist-offer-booking.js";
import {
  lockAndCheckAllocationCapacity,
  planConfiguredTransitionResourceAllocations,
  type ConfiguredTransitionAllocationPlan,
} from "./resource-allocation.js";
import {
  requireActiveTransactionManager,
  runInventoryInTransaction,
} from "./transaction.js";

export type BookingTransitionApplyOptions = Readonly<{
  allowOperationalSelection?: boolean;
  deriveResourceTimeZones?: boolean;
  operation?: "APPROVAL" | "ASSIGNMENT" | "PARTY_SIZE" | "REASSIGNMENT"
    | "RESCHEDULE";
  preserveResourceTargets?: boolean;
  replacementAllocations?: readonly InventoryAllocationInput[];
  /** Enable when the caller reclaims fixed holds and can restart the complete transaction. */
  retryFixedHoldReclamation?: boolean;
}>;

export type BookingHistoricalReplacementInput = Readonly<{
  changedInstant: string;
  currentBookingId: string;
  replacement: BookingSeriesReplacementInput;
  externalIdentifiers?: Readonly<Record<string, string>>;
}>;

type BookingManagementAuthority = Readonly<{
  managerOnly?: boolean;
  permissionId?: string;
}>;

type HistoricalReplacementPair = Readonly<{
  changedInstant: UtcInstant;
  current: Booking;
  replacement: Booking;
}>;

export interface TypeOrmBookingTransitionRepository
  extends BookingTransitionRepository {
  findById(
    context: TrustedOrganizationContext,
    bookingId: string,
    options?: Readonly<{ deferInventoryLocks?: boolean }>,
  ): Promise<Booking | null>;
  apply(
    context: TrustedOrganizationContext,
    transition: BookingTransition,
    options?: BookingTransitionApplyOptions,
  ): Promise<Booking>;
  requireManagementAuthority(
    context: TrustedOrganizationContext,
    booking: Booking,
    affectedResourceIds?: readonly string[],
    authority?: BookingManagementAuthority,
  ): Promise<void>;
  requireApprovalAuthority(
    context: TrustedOrganizationContext,
    booking: Booking,
    affectedResourceIds?: readonly string[],
  ): Promise<void>;
  replaceHistory(
    context: TrustedOrganizationContext,
    inputs: readonly BookingHistoricalReplacementInput[],
    options?: Readonly<{ deriveResourceTimeZones?: boolean }>,
  ): Promise<readonly Booking[]>;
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
    .where(exactIdentityComparison(manager.connection, "booking.organizationId", ":organizationId"), { organizationId })
    .andWhere(exactIdentityComparison(manager.connection, "booking.bookingId", ":bookingId"), { bookingId });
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
  const rowLocks = locksRows(manager);
  if (rowLocks) {
    query.setLock("pessimistic_write");
  }
  const occurrence = await (rowLocks
    ? measureInventoryLock(manager.connection, () => query.getOne())
    : query.getOne()) as OccurrenceRecord | null;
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
    query.setLock("pessimistic_read");
  }
  return query.getOne() as Promise<ScheduleRuleRecord | null>;
}

async function lockCurrentInventory(
  manager: EntityManager,
  booking: BookingRecord,
  allocations: readonly InventoryAllocationInput[],
  replacementOccurrenceId?: string,
) {
  if (booking.occurrenceId !== null) {
    await lockOfferingSchedule(
      manager,
      booking.organizationId,
      booking.serviceOfferingId,
    );
    const occurrenceIds = replacementOccurrenceId === undefined
      ? [booking.occurrenceId]
      : [...new Set([booking.occurrenceId, requireIdentifier(replacementOccurrenceId)])].sort();
    for (const occurrenceId of occurrenceIds) {
      await lockOccurrence(manager, booking.organizationId, occurrenceId);
    }
  }
  const guards = createInventoryGuardKeys(
    booking.organizationId,
    createInventoryAllocationInputs(allocations),
  );
  if (manager.connection.options.type === "mysql") {
    await lockMysqlInventoryGuards(manager, guards);
  } else {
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
      query.setLock("pessimistic_read");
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
        requirementQuery.setLock("pessimistic_read");
      }
      if (await requirementQuery.getOne() === null) {
        throw tenantRecordNotFound();
      }
    }
  }
}

async function requireScopedAuthority(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  booking: Booking,
  affectedResourceIds: readonly string[],
  allowedRoles: readonly ("EMPLOYEE" | "MANAGER")[],
  permissionId?: string,
) {
  const organizationId = requireTrustedOrganizationId(context);
  if (booking.organizationId !== organizationId || context.principal.kind !== "principal") {
    throw tenantRecordNotFound();
  }
  if (permissionId !== undefined && !context.permissions.some((permission) => permission.permissionId === permissionId)) {
    throw tenantRecordNotFound();
  }
  const memberships = (await activeMemberships(manager, createOrganizationOperationScope(context)))
    .filter((membership) => permissionId === undefined || membership.permissionIds.includes(permissionId));
  if (memberships.some(({ roles }) => roles.includes("ORG_ADMIN"))) {
    return;
  }
  const principalId = context.principal.principalId;
  const resources = await Promise.all([...new Set(affectedResourceIds)].map(async (resourceId) => {
    const resource = await manager.getRepository(resourceEntityName).findOneBy({
      organizationId,
      resourceId,
    });
    if (resource?.organizationId !== organizationId || resource.resourceId !== resourceId) {
      throw tenantRecordNotFound();
    }
    const assignments = await manager.getRepository(
      resourceScopeAssignmentEntityName,
    ).findBy({ organizationId, resourceId });
    const additional = assignments.filter((row) => row.organizationId === organizationId && row.resourceId === resourceId);
    return { ownerPrincipalId: resource.ownerPrincipalId, scopeIds: [
      resource.primaryScopeNodeId as string,
      ...additional.map((row) => row.scopeNodeId as string),
    ] };
  }));
  for (const role of allowedRoles) {
    const membershipIds = memberships.flatMap((row) => (
      row.roles.includes(role) ? [row.membershipId] : []
    ));
    if (membershipIds.length === 0 || (role === "EMPLOYEE" && resources.length === 0)) continue;
    if (role === "MANAGER" && !await coversLinkedScopes(manager, organizationId, membershipIds, [booking.scopeNodeId])) continue;
    const covered = await Promise.all(resources.map(async ({ ownerPrincipalId, scopeIds }) => {
      if (role === "EMPLOYEE" && ownerPrincipalId === principalId) return true;
      for (const scopeId of scopeIds) {
        if (await coversLinkedScopes(manager, organizationId, membershipIds, [scopeId])) return true;
      }
      return false;
    }));
    if (covered.every(Boolean)) return;
  }
  throw tenantRecordNotFound();
}

async function requireManagementAuthority(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  booking: Booking,
  affectedResourceIds: readonly string[],
  authority: BookingManagementAuthority = {},
) {
  return requireScopedAuthority(
    manager,
    context,
    booking,
    affectedResourceIds,
    authority.managerOnly ? ["MANAGER"] : ["MANAGER", "EMPLOYEE"],
    authority.permissionId,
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
    approvalRule === "EMPLOYEE" ? ["EMPLOYEE"] : ["MANAGER"],
  );
}

async function requirePlannedAllocationAuthority(
  manager: EntityManager, context: TrustedOrganizationContext, current: Booking,
  replacement: Booking, operation: NonNullable<BookingTransitionApplyOptions["operation"]>,
) {
  const resources = [...current.allocations, ...replacement.allocations]
    .filter(({ targetKind }) => targetKind === "RESOURCE").map(({ targetId }) => targetId);
  if (operation === "APPROVAL") return requireApprovalAuthority(manager, context, current, resources);
  if ((operation === "RESCHEDULE" || operation === "PARTY_SIZE") && context.principal.kind === "principal"
    && (context.principal.principalId === current.createdByPrincipalId || current.participantIds.includes(context.principal.principalId))) return;
  return requireManagementAuthority(manager, context, current, resources);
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
  const rowLocks = locksRows(manager);
  if (rowLocks) {
    query.setLock("pessimistic_read");
  }
  const offering = await (rowLocks
    ? measureInventoryLock(manager.connection, () => query.getOne())
    : query.getOne());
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

function occurrenceQuantity(booking: Booking | null) {
  return booking !== null && ["HOLD", "PENDING", "CONFIRMED"].includes(booking.status) ? booking.partySize : 0;
}

function changesOccurrenceSchedule(current: Booking, next: Booking) {
  return next.occurrenceId !== current.occurrenceId
    || next.startInstant !== current.startInstant
    || next.endInstant !== current.endInstant
    || next.timeZone !== current.timeZone;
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
  retryFixedHoldReclamation: boolean,
) {
  if (next.occurrenceId === null) {
    return;
  }
  const delta = occurrenceQuantity(next) - occurrenceQuantity(previous);
  if (delta === 0) return;
  const occurrence = await lockOccurrence(
    manager,
    next.organizationId,
    next.occurrenceId,
  );
  if (delta > 0) requireMatchingOccurrence(occurrence, next);
  if (occurrence.capacityState === "UNLIMITED") {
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
    if (retryFixedHoldReclamation && previous === null && delta > 0
      && await expiredHoldsCanCoverShortage(manager, occurrence, delta)) {
      throw new FixedHoldReclamationRace();
    }
    throw inventoryCapacityConflict();
  }
}

async function expiredHoldsCanCoverShortage(manager: EntityManager, occurrence: OccurrenceRecord, quantity: number) {
  const { organizationId, occurrenceId, state, capacity, reservedQuantity } = occurrence;
  if (state !== "PUBLISHED" || capacity === null || reservedQuantity === null || quantity > capacity) {
    return false;
  }
  const shortage = quantity - (capacity - reservedQuantity);
  if (shortage <= 0) return false;

  // The occurrence is already locked. Read committed bookings without taking
  // locks so the retried transaction can reclaim them in booking-first order.
  const now = await readDatabaseTime(manager, { wallClock: true });
  const matchingHolds = await manager.getRepository<BookingRecord>(bookingEntityName)
    .createQueryBuilder("booking")
    .select("SUM(booking.partySize)", "quantity")
    .where(exactIdentityComparison(manager.connection, "booking.organizationId", ":organizationId"), { organizationId })
    .andWhere(exactIdentityComparison(manager.connection, "booking.occurrenceId", ":occurrenceId"), { occurrenceId })
    .andWhere("booking.status = :status AND booking.holdExpiresAt <= :now", { status: "HOLD", now })
    .having("SUM(booking.partySize) BETWEEN :shortage AND :reservedQuantity", { shortage, reservedQuantity })
    .getRawOne();
  return matchingHolds !== undefined;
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

function hasPendingAssignment(booking: Booking) {
  return booking.policySnapshot.assignmentRequirementIds.some(
    (requirementId) => booking.unmetRequirements.includes(requirementId),
  );
}

async function requireLiveBookingHolds(manager: EntityManager, bookings: readonly Booking[]) {
  const deadlines = bookings.flatMap((booking) => (
    booking.status === "HOLD" && booking.holdExpiresInstant !== null ? [booking.holdExpiresInstant] : []
  ));
  if (deadlines.length === 0) return;
  const now = (await readDatabaseTime(manager, { wallClock: true })).toISOString();
  if (deadlines.some((deadline) => now >= deadline)) {
    throw new TypeError("Booking hold has expired.");
  }
}

function requireSameIdentity(current: Booking, next: Booking, occurrenceTransfer: boolean) {
  if (!occurrenceTransfer && current.occurrenceId !== next.occurrenceId) {
    throw tenantRecordNotFound();
  }
  for (const key of [
    "organizationId",
    "bookingId",
    "serviceOfferingId",
    "scopeNodeId",
    "createdByPrincipalId",
    "bookingSeriesId",
    "recurrenceId",
    "createdInstant",
  ] as const) {
    if (current[key] !== next[key]) {
      throw tenantRecordNotFound();
    }
  }
}

function historicalReplacement(
  current: Booking,
  input: BookingHistoricalReplacementInput,
) {
  const changedInstant = requireUtcInstant(input.changedInstant);
  const replacementInput = requireCreatedBookingSeriesReplacementInput(
    input.replacement,
  );
  const replacementBookingId = requireIdentifier(replacementInput.bookingId);
  if (replacementBookingId === current.bookingId) {
    throw new TypeError("Historical replacement booking identifier must be new.");
  }
  const occurrenceId = replacementInput.occurrenceId === null
    ? null
    : requireIdentifier(replacementInput.occurrenceId);
  const rescheduled = rescheduleBooking(current, {
    allocations: replacementInput.allocations,
    startInstant: replacementInput.startInstant,
    endInstant: replacementInput.endInstant,
    timeZone: replacementInput.timeZone,
    rescheduledInstant: changedInstant,
  }).booking;
  const replacement = createBooking({
    ...rescheduled,
    bookingId: replacementBookingId,
    externalIdentifiers: input.externalIdentifiers ?? rescheduled.externalIdentifiers,
    occurrenceId,
    createdInstant: changedInstant,
    updatedInstant: changedInstant,
  });
  requireReservationPersistenceInstants(replacement);
  return Object.freeze({ changedInstant, current, replacement });
}

async function adjustReplacementOccurrences(
  manager: EntityManager,
  pairs: readonly Readonly<{ current: Booking; replacement: Booking }>[],
  databaseTime: Date,
) {
  const deltaByOccurrence = new Map<string, number>();
  const add = (booking: Booking, delta: number) => {
    if (booking.occurrenceId === null) {
      return;
    }
    deltaByOccurrence.set(
      booking.occurrenceId,
      (deltaByOccurrence.get(booking.occurrenceId) ?? 0) + delta,
    );
  };
  for (const { current, replacement } of pairs) {
    add(current, -occurrenceQuantity(current));
    add(replacement, occurrenceQuantity(replacement));
    if (changesOccurrenceSchedule(current, replacement)) {
      await requirePositiveOccurrenceEligibility(
        manager,
        replacement,
        databaseTime,
      );
    } else if (replacement.occurrenceId !== null) {
      const occurrence = await lockOccurrence(manager, replacement.organizationId, replacement.occurrenceId);
      requireMatchingOccurrence(occurrence, replacement);
    }
  }
  for (const occurrenceId of [...deltaByOccurrence.keys()].sort()) {
    const occurrence = await lockOccurrence(
      manager,
      pairs[0]!.current.organizationId,
      occurrenceId,
    );
    const delta = deltaByOccurrence.get(occurrenceId) ?? 0;
    if (occurrence.capacityState === "UNLIMITED" || delta === 0) {
      continue;
    }
    const query = manager.getRepository(occurrenceEntityName)
      .createQueryBuilder().update().set({
        reservedQuantity: () => delta > 0
          ? `reserved_quantity + ${delta}`
          : `reserved_quantity - ${-delta}`,
      } as QueryDeepPartialEntity<ObjectLiteral>).where({
        organizationId: occurrence.organizationId,
        occurrenceId,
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
    async findById(context, bookingIdValue, options) {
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
      if (!options?.deferInventoryLocks) {
        await lockCurrentInventory(activeManager, record, inputs);
      }
      return bookingFromRecords(record, allocations);
    },

    async requireManagementAuthority(context, booking, affectedResourceIds = [], authority) {
      await requireManagementAuthority(
        requireActiveTransactionManager(dataSource, manager),
        context,
        booking,
        affectedResourceIds,
        authority,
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

    async replaceHistory(context, inputs, options = {}) {
      const organizationId = requireTrustedOrganizationId(context);
      if (context.principal.kind !== "principal") {
        throw tenantRecordNotFound();
      }
      const principalId = requireIdentifier(context.principal.principalId);
      if (!Array.isArray(inputs) || inputs.length === 0) {
        return Object.freeze([]);
      }
      const currentIds = inputs.map(({ currentBookingId }) => (
        requireIdentifier(currentBookingId)
      ));
      const replacementIds = inputs.map(({ replacement }) => (
        requireIdentifier(replacement.bookingId)
      ));
      if (
        new Set(currentIds).size !== currentIds.length
        || new Set(replacementIds).size !== replacementIds.length
        || replacementIds.some((bookingId) => currentIds.includes(bookingId))
      ) {
        throw new TypeError(
          "Historical replacement booking identifiers must be distinct.",
        );
      }
      const inputByCurrentId = new Map(inputs.map((input) => [
        requireIdentifier(input.currentBookingId),
        input,
      ]));
      const activeManager = requireActiveTransactionManager(dataSource, manager);
      const pairs: HistoricalReplacementPair[] = [];
      for (const currentBookingId of [...currentIds].sort()) {
        const record = await lockBooking(
          activeManager,
          organizationId,
          currentBookingId,
        );
        if (record === null) {
          throw tenantRecordNotFound();
        }
        if (await activeManager.getRepository<PaymentIntentRow>(
          paymentIntentEntityName,
        ).existsBy({ organizationId, bookingId: currentBookingId })) {
          throw new StableError(
            "PAYMENT_STATE_CONFLICT",
            "A booking with a payment intent cannot be replaced.",
          );
        }
        const allocationRecords = await loadAllocationRecords(
          activeManager,
          organizationId,
          currentBookingId,
        );
        const current = bookingFromRecords(record, allocationRecords);
        await lockCurrentInventory(
          activeManager,
          record,
          current.allocations,
        );
        const input = inputByCurrentId.get(currentBookingId);
        if (input === undefined) {
          throw tenantRecordNotFound();
        }
        pairs.push(historicalReplacement(current, input));
      }
      const firstSeriesId = pairs[0]?.current.bookingSeriesId;
      if (
        firstSeriesId === null
        || firstSeriesId === undefined
        || pairs.some(({ current, replacement }) => (
          current.bookingSeriesId !== firstSeriesId
          || replacement.bookingSeriesId !== firstSeriesId
          || replacement.recurrenceId !== current.recurrenceId
        ))
      ) {
        throw tenantRecordNotFound();
      }
      const requestedResourceIds = [...new Set(pairs.flatMap(({
        current,
        replacement,
      }) => [
        ...current.allocations.flatMap(({ targetId, targetKind }) => (
          targetKind === "RESOURCE" ? [targetId] : []
        )),
        ...replacement.allocations.flatMap(
          ({ targetId, targetKind }) => (
            targetKind === "RESOURCE" ? [targetId] : []
          ),
        ),
      ]))].sort();
      const preserveResourceTargets = pairs.every(({ current }) => (
        current.createdByPrincipalId === principalId
        || current.participantIds.includes(principalId)
      ));
      if (!preserveResourceTargets) {
        for (const { current } of pairs) {
          await requireManagementAuthority(
            activeManager,
            context,
            current,
            requestedResourceIds,
          );
        }
      }
      const excludedBookingIds = pairs.map(({ current }) => current.bookingId);
      const databaseTime = await readDatabaseTime(activeManager);
      const plannedPairs: HistoricalReplacementPair[] = [];
      const priorProposedAllocations: InventoryAllocationInput[] = [];
      for (const pair of pairs) {
        await requireOffering(activeManager, pair.replacement, true);
        if (preserveResourceTargets) {
          requirePreservedResourceTargets(
            pair.current.allocations,
            pair.replacement.allocations,
          );
        }
        const preservesPendingAssignment = hasPendingAssignment(pair.current);
        const configuredPlan = await planConfiguredTransitionResourceAllocations(
          activeManager,
          organizationId,
          pair.replacement.serviceOfferingId,
          pair.replacement.scopeNodeId,
          pair.replacement.allocations,
          pair.replacement.startInstant,
          pair.replacement.endInstant,
          pair.replacement.timeZone,
          pair.replacement.occurrenceId !== null,
          databaseTime,
          {
            allowOperationalSelection: true,
            deriveResourceTimeZones: options.deriveResourceTimeZones,
            excludedBookingIds,
            partySize: pair.replacement.partySize,
            phase: preservesPendingAssignment ? "CREATE" : "CONCRETE",
            priorProposedAllocations,
          },
        );
        const replacement = configuredBooking(
          pair.replacement,
          configuredPlan,
        );
        priorProposedAllocations.push(...replacement.allocations.filter(
          ({ targetKind }) => targetKind === "RESOURCE",
        ));
        plannedPairs.push(Object.freeze({ ...pair, replacement }));
      }
      if (!preserveResourceTargets) {
        const plannedResourceIds = [...new Set(plannedPairs.flatMap(
          ({ replacement }) => replacement.allocations.flatMap(
            ({ targetId, targetKind }) => (
              targetKind === "RESOURCE" ? [targetId] : []
            ),
          ),
        ))].sort();
        for (const { current } of plannedPairs) {
          await requireManagementAuthority(
            activeManager,
            context,
            current,
            plannedResourceIds,
          );
        }
      }
      const replacements = plannedPairs.map(({ replacement }) => replacement);
      await lockAndCheckAllocationCapacity(
        activeManager,
        organizationId,
        replacements[0]!.timeZone,
        createInventoryAllocationInputs(
          replacements.flatMap(({ allocations }) => allocations),
        ),
        excludedBookingIds,
      );
      await adjustReplacementOccurrences(
        activeManager,
        plannedPairs,
        databaseTime,
      );
      await requireLiveBookingHolds(activeManager, plannedPairs.map(({ current }) => current));
      for (const replacement of replacements) {
        await activeManager.getRepository(bookingEntityName).insert(
          bookingRecord(replacement) as unknown as ObjectLiteral,
        );
        const rows = allocationRecords(replacement);
        if (rows.length > 0) {
          await activeManager.getRepository(bookingAllocationEntityName).insert(
            rows as unknown as ObjectLiteral[],
          );
        }
      }
      for (const { changedInstant, current } of plannedPairs) {
        const cancelled = createBooking({
          ...current,
          status: "CANCELLED",
          cancelledInstant: changedInstant,
          cancelledByPrincipalId: principalId,
          cancellationReason: "Booking series member replaced.",
          updatedInstant: changedInstant,
        });
        const update = await activeManager.getRepository(bookingEntityName)
          .update(
            { organizationId, bookingId: current.bookingId },
            bookingRecord(cancelled) as unknown as QueryDeepPartialEntity<ObjectLiteral>,
          );
        if (update.affected !== 1) {
          throw tenantRecordNotFound();
        }
      }
      const replacementByCurrentId = new Map(plannedPairs.map((pair) => [
        pair.current.bookingId,
        pair.replacement,
      ]));
      return Object.freeze(currentIds.map((currentBookingId) => {
        const replacement = replacementByCurrentId.get(currentBookingId);
        if (replacement === undefined) {
          throw tenantRecordNotFound();
        }
        return replacement;
      }));
    },

    async apply(context, suppliedTransition, options = {}) {
      const organizationId = requireTrustedOrganizationId(context);
      const transition = requireCreatedBookingTransition(suppliedTransition);
      const next = transition.booking;
      requireReservationPersistenceInstants({ ...next, allocations: options.replacementAllocations ?? next.allocations });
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
      const occurrenceTransfer = current !== null
        && current.occurrenceId !== next.occurrenceId
        && current.occurrenceId !== null
        && next.occurrenceId !== null
        && current.bookingSeriesId === null
        && transition.inventoryAction.kind === "REPLACE"
        && options.operation === "RESCHEDULE";
      if (record !== null && current !== null) {
        await lockCurrentInventory(
          activeManager, record, current.allocations,
          occurrenceTransfer ? next.occurrenceId ?? undefined : undefined,
        );
      }
      const creating = transition.inventoryAction.kind === "RESERVE";
      if (creating !== (current === null)) {
        throw tenantRecordNotFound();
      }
      if (current !== null) {
        requireSameIdentity(current, next, occurrenceTransfer);
      }
      const replacementAllocations = options.replacementAllocations === undefined
        ? next.allocations
        : createInventoryAllocationInputs(options.replacementAllocations);
      const replacesAllocations = transition.inventoryAction.kind === "REPLACE"
        || options.replacementAllocations !== undefined;
      if (creating || replacesAllocations || occurrenceQuantity(next) > occurrenceQuantity(current)) {
        await requireOffering(activeManager, next, true);
      }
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
      if (next.occurrenceId !== null && !occurrenceTransfer && (
        occurrenceQuantity(next) > occurrenceQuantity(current)
        || (current !== null && changesOccurrenceSchedule(current, next))
      )) {
        await requirePositiveOccurrenceEligibility(
          activeManager,
          next,
          databaseTime,
        );
      }
      const preservesAllocationRanges = options.operation === "PARTY_SIZE" && current !== null;
      if (preservesAllocationRanges) {
        requirePartySizeAllocationShape(current.allocations, replacementAllocations);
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
          && hasPendingAssignment(current);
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
            deriveResourceTimeZones: !preservesAllocationRanges && options.deriveResourceTimeZones,
            partySize: next.partySize,
            useCommittedRanges: preservesAllocationRanges,
            ...(current === null
              ? {}
              : { excludedBookingIds: [current.bookingId] }),
            phase: creating || preservesPendingAssignment
              ? "CREATE"
              : "CONCRETE",
          },
        );
        persistedNext = configuredBooking(next, configuredPlan);
        if (current !== null && options.operation !== undefined) {
          await requirePlannedAllocationAuthority(activeManager, context, current, persistedNext, options.operation);
        }
        requireReservationPersistenceInstants(persistedNext);
        if (preservesAllocationRanges) {
          requirePartySizeAllocationShape(current.allocations, persistedNext.allocations);
        }
        await lockAndCheckAllocationCapacity(
          activeManager,
          organizationId,
          persistedNext.timeZone,
          persistedNext.allocations,
          current === null ? [] : [current.bookingId],
        );
      }
      // Operational changes can wait for replacement inventory after constructing the transition.
      if (options.operation !== undefined && current !== null) {
        await requireLiveBookingHolds(activeManager, [current]);
      }
      if (occurrenceTransfer && current !== null) {
        await adjustReplacementOccurrences(activeManager, [{ current, replacement: persistedNext }], databaseTime);
      } else {
        await adjustOccurrence(activeManager, current, persistedNext, options.retryFixedHoldReclamation === true);
      }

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
      if (current?.status === "HOLD" && current.holdExpiresInstant !== null
        && (persistedNext.status === "CANCELLED" || persistedNext.status === "REJECTED")) {
        const waitlistEntryId = waitlistEntryIdForBooking(current);
        if (waitlistEntryId !== null) {
          await activeManager.getRepository(waitlistEntryEntityName).update({
            organizationId,
            waitlistEntryId,
            createdByPrincipalId: current.createdByPrincipalId,
            state: "OFFERED",
            offerExpiresAt: new Date(current.holdExpiresInstant),
          }, {
            state: "REMOVED",
            offerExpiresAt: null,
            updatedAt: new Date(persistedNext.updatedInstant),
          });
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
  return runInventoryInTransaction(dataSource, operation);
}
