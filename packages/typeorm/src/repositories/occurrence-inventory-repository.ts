import {
  createOccurrenceReservationInput,
  createInventoryGuardKeys,
  inventoryCapacityConflict,
  occurrenceInventoryAlreadyReleased,
  occurrenceInventoryReleaseConflict,
  occurrenceNotEligible,
  resourceAssignmentConflict,
  requireCreatedOccurrenceReleaseInput,
  requireCreatedOccurrenceReservationInput,
  requireTrustedOrganizationId,
  type OccurrenceInventoryRepository,
  type OccurrenceReleaseInput,
  type OccurrenceReservationInput,
  type ReleasedOccurrenceBooking,
  type ReservedOccurrenceBooking,
  type TrustedOrganizationContext,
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
import {
  occurrenceEntityName,
  type OccurrenceRecord,
} from "../entities/occurrence.js";
import {
  scheduleRuleEntityName,
  type ScheduleRuleRecord,
} from "../entities/schedule-rule.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import { readDatabaseTime } from "./database-time.js";
import { expireFixedOccurrenceHoldsInTransaction } from "./maintenance-job-repository.js";
import {
  type InventoryRetryOptions,
  retryInventoryTransaction,
} from "./inventory-retry.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { runInventoryInTransaction, runSqliteImmediateTransaction } from "./transaction.js";
import {
  lockAndCheckAllocationCapacity,
  planConfiguredResourceAllocations,
  preflightConfiguredResourceAllocations,
  type ConfiguredAllocationPreflight,
} from "./resource-allocation.js";

const minimumReservationPersistenceInstant = "1000-01-01T00:00:00.000Z";
const maximumReservationPersistenceInstant = "9999-12-31T23:59:59.999Z";
const reservationPersistenceInstantRangeMessage =
  "Reservation persistence instant must be from "
  + `${minimumReservationPersistenceInstant} through `
  + `${maximumReservationPersistenceInstant}.`;
const capacityBearingBookingStatuses = ["HOLD", "PENDING", "CONFIRMED"];

type Actor = Readonly<{ organizationId: string; principalId: string; requestId: string }>;

function requireActor(context: TrustedOrganizationContext): Actor {
  const organizationId = requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw tenantRecordNotFound();
  }
  return Object.freeze({
    organizationId,
    principalId: context.principal.principalId,
    requestId: context.requestId,
  });
}

function requireReservationPersistenceInstants(
  input: OccurrenceReservationInput,
) {
  if (
    input.startInstant < minimumReservationPersistenceInstant
    || input.startInstant > maximumReservationPersistenceInstant
    || input.endInstant < minimumReservationPersistenceInstant
    || input.endInstant > maximumReservationPersistenceInstant
  ) {
    throw new TypeError(reservationPersistenceInstantRangeMessage);
  }
}

function runOccurrenceTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
) {
  return dataSource.options.type === "better-sqlite3"
    ? runSqliteImmediateTransaction(dataSource, operation)
    : runInventoryInTransaction(dataSource, operation);
}

function locksRows(manager: EntityManager) {
  return manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
}

async function requireFixedOffering(
  manager: EntityManager,
  actor: Actor,
  input: OccurrenceReservationInput,
) {
  const query = manager.getRepository(serviceOfferingEntityName)
    .createQueryBuilder("offering")
    .where({
      organizationId: actor.organizationId,
      serviceOfferingId: input.serviceOfferingId,
    });
  const rowLocks = locksRows(manager);
  if (rowLocks) {
    query.setLock("pessimistic_write");
  }
  const offering = await (rowLocks
    ? measureInventoryLock(manager.connection, () => query.getOne())
    : query.getOne());
  if (
    offering === null
    || offering.scopeNodeId !== input.scopeNodeId
    || offering.inventoryMode !== "FIXED_OCCURRENCE"
    || offering.state !== "ACTIVE"
  ) {
    throw tenantRecordNotFound();
  }
}

async function requireOfferingSchedule(
  manager: EntityManager,
  actor: Actor,
  input: OccurrenceReservationInput,
): Promise<ScheduleRuleRecord> {
  const query = manager.getRepository(scheduleRuleEntityName)
    .createQueryBuilder("schedule")
    .where({
      organizationId: actor.organizationId,
      ownerKind: "OFFERING",
      ownerId: input.serviceOfferingId,
    });
  if (locksRows(manager)) {
    query.setLock("pessimistic_write");
  }
  const schedule = await query.getOne();
  if (schedule === null) {
    throw tenantRecordNotFound();
  }
  return schedule as unknown as ScheduleRuleRecord;
}

function requireStoredOccurrence(
  occurrence: OccurrenceRecord | null,
  input: OccurrenceReservationInput,
) {
  if (
    occurrence === null
    || occurrence.serviceOfferingId !== input.serviceOfferingId
    || occurrence.scopeNodeId !== input.scopeNodeId
    || occurrence.state !== "PUBLISHED"
    || occurrence.startAt.toISOString() !== input.startInstant
    || occurrence.endAt.toISOString() !== input.endInstant
    || occurrence.timeZone !== input.timeZone
  ) {
    throw tenantRecordNotFound();
  }
  if (
    occurrence.capacityState === "FINITE"
    && (
      !Number.isSafeInteger(occurrence.capacity)
      || (occurrence.capacity as number) <= 0
      || !Number.isSafeInteger(occurrence.reservedQuantity)
      || (occurrence.reservedQuantity as number) < 0
      || (occurrence.reservedQuantity as number) > (occurrence.capacity as number)
    )
  ) {
    throw new TypeError("Stored occurrence capacity is invalid.");
  }
  if (
    occurrence.capacityState === "UNLIMITED"
    && (occurrence.capacity !== null || occurrence.reservedQuantity !== null)
  ) {
    throw new TypeError("Stored occurrence capacity is invalid.");
  }
  return occurrence;
}

async function lockOccurrence(
  manager: EntityManager,
  actor: Actor,
  input: OccurrenceReservationInput,
) {
  const query = manager.getRepository(occurrenceEntityName)
    .createQueryBuilder("occurrence")
    .where({
      organizationId: actor.organizationId,
      occurrenceId: input.occurrenceId,
    });
  const rowLocks = locksRows(manager);
  if (rowLocks) {
    query.setLock("pessimistic_write");
  }
  return requireStoredOccurrence(
    await (rowLocks
    ? measureInventoryLock(manager.connection, () => query.getOne())
    : query.getOne()) as OccurrenceRecord | null,
    input,
  );
}

function requireBookingEligibility(
  occurrence: OccurrenceRecord,
  schedule: ScheduleRuleRecord,
  databaseTime: Date,
) {
  const start = occurrence.startAt.getTime();
  const earliest = databaseTime.getTime() + schedule.leadTimeMinutes * 60_000;
  const latest = databaseTime.getTime()
    + schedule.bookingHorizonMinutes * 60_000;
  if (start < earliest || start > latest) {
    throw occurrenceNotEligible();
  }
}

async function incrementFiniteInventory(
  manager: EntityManager,
  actor: Actor,
  occurrence: OccurrenceRecord,
  quantity: number,
) {
  if (occurrence.capacityState === "UNLIMITED") {
    return;
  }
  const result = await manager.getRepository(occurrenceEntityName)
    .createQueryBuilder()
    .update()
    .set({
      reservedQuantity: () => "reserved_quantity + :quantity",
    } as QueryDeepPartialEntity<ObjectLiteral>)
    .where({
      organizationId: actor.organizationId,
      occurrenceId: occurrence.occurrenceId,
      state: "PUBLISHED",
      capacityState: "FINITE",
    })
    .andWhere("reserved_quantity + :quantity <= capacity", { quantity })
    .setParameter("quantity", quantity)
    .execute();
  if (result.affected !== 1) {
    throw inventoryCapacityConflict();
  }
}

async function reserveInManager(
  manager: EntityManager,
  actor: Actor,
  input: OccurrenceReservationInput,
  preflight: ConfiguredAllocationPreflight,
): Promise<ReservedOccurrenceBooking> {
  const databaseTime = await readDatabaseTime(manager);
  const finite = await manager.getRepository<OccurrenceRecord>(occurrenceEntityName).existsBy({
    organizationId: actor.organizationId,
    occurrenceId: input.occurrenceId,
    serviceOfferingId: input.serviceOfferingId,
    scopeNodeId: input.scopeNodeId,
    capacityState: "FINITE",
    state: "PUBLISHED",
  });
  if (finite) {
    await expireFixedOccurrenceHoldsInTransaction(manager.connection, manager, {
      organizationId: actor.organizationId,
      serviceOfferingId: input.serviceOfferingId,
      occurrenceId: input.occurrenceId,
      actorPrincipalId: actor.principalId,
      now: databaseTime,
      requestId: actor.requestId,
    });
  }
  await requireFixedOffering(manager, actor, input);
  const schedule = await requireOfferingSchedule(manager, actor, input);
  const occurrence = await lockOccurrence(manager, actor, input);
  const configuredPlan = await planConfiguredResourceAllocations(
    manager,
    actor.organizationId,
    input.serviceOfferingId,
    input.scopeNodeId,
    input.allocations ?? [],
    input.startInstant,
    input.endInstant,
    input.timeZone,
    true,
    databaseTime,
    preflight,
    { partySize: input.quantity },
  );
  if (!configuredPlan.configured && (input.allocations ?? []).length > 0) {
    throw resourceAssignmentConflict();
  }
  if (!configuredPlan.confirmationAllowed && input.status !== "PENDING") {
    throw resourceAssignmentConflict();
  }
  const effectiveInput = configuredPlan.configured
    ? createOccurrenceReservationInput({
        ...input,
        status: configuredPlan.confirmationAllowed ? input.status : "PENDING",
        unmetRequirements: Object.freeze([
          ...new Set([
            ...input.unmetRequirements,
            ...configuredPlan.unmetRequirementIds,
          ]),
        ]),
        allocations: configuredPlan.allocations,
      })
    : input;
  requireBookingEligibility(occurrence, schedule, databaseTime);
  if (configuredPlan.configured) {
    await lockAndCheckAllocationCapacity(
      manager,
      actor.organizationId,
      effectiveInput.timeZone,
      effectiveInput.allocations ?? [],
      databaseTime,
    );
  }
  await incrementFiniteInventory(
    manager,
    actor,
    occurrence,
    effectiveInput.quantity,
  );

  const booking: BookingRecord = Object.freeze({
    organizationId: actor.organizationId,
    bookingId: effectiveInput.bookingId,
    serviceOfferingId: occurrence.serviceOfferingId,
    scopeNodeId: occurrence.scopeNodeId,
    createdByPrincipalId: actor.principalId,
    occurrenceId: occurrence.occurrenceId,
    bookingSeriesId: null,
    recurrenceId: null,
    startAt: occurrence.startAt,
    endAt: occurrence.endAt,
    timeZone: occurrence.timeZone,
    partySize: effectiveInput.quantity,
    participantIds: JSON.stringify(effectiveInput.participantIds),
    status: effectiveInput.status ?? "CONFIRMED",
    policySnapshot: JSON.stringify(effectiveInput.policySnapshot),
    priceSnapshot: JSON.stringify(effectiveInput.priceSnapshot),
    unmetRequirements: JSON.stringify(effectiveInput.unmetRequirements),
    holdExpiresAt: null,
    cancelledAt: null,
    cancelledByPrincipalId: null,
    cancellationReason: null,
    completedAt: null,
    completedByPrincipalId: null,
    externalIdentifiers: JSON.stringify(effectiveInput.externalIdentifiers),
    metadata: JSON.stringify(effectiveInput.metadata),
    createdAt: databaseTime,
    updatedAt: databaseTime,
  });
  await manager.getRepository(bookingEntityName).insert(
    booking as unknown as ObjectLiteral,
  );
  const allocations = (effectiveInput.allocations ?? []).map((allocation) => ({
    organizationId: actor.organizationId,
    bookingAllocationId: allocation.bookingAllocationId,
    bookingId: effectiveInput.bookingId,
    resourceRequirementId: allocation.resourceRequirementId,
    targetKind: allocation.targetKind,
    targetId: allocation.targetId,
    quantity: allocation.quantity,
    allocationStartAt: new Date(allocation.allocationStartInstant),
    allocationEndAt: new Date(allocation.allocationEndInstant),
    timeZone: allocation.timeZone,
  } satisfies BookingAllocationRecord));
  if (allocations.length > 0) {
    await manager.getRepository(bookingAllocationEntityName).insert(
      allocations as unknown as ObjectLiteral[],
    );
  }
  return Object.freeze({
    bookingId: effectiveInput.bookingId,
    occurrenceId: effectiveInput.occurrenceId,
    status: effectiveInput.status ?? "CONFIRMED",
  });
}

async function lockBookingForRelease(
  manager: EntityManager,
  actor: Actor,
  input: OccurrenceReleaseInput,
): Promise<BookingRecord> {
  const query = manager.getRepository(bookingEntityName)
    .createQueryBuilder("booking")
    .where({
      organizationId: actor.organizationId,
      bookingId: input.bookingId,
      occurrenceId: input.occurrenceId,
    });
  if (locksRows(manager)) {
    query.setLock("pessimistic_write");
  }
  const booking = await query.getOne() as BookingRecord | null;
  if (booking === null) {
    throw tenantRecordNotFound();
  }
  if (!capacityBearingBookingStatuses.includes(booking.status)) {
    throw occurrenceInventoryAlreadyReleased();
  }
  if (!Number.isSafeInteger(booking.partySize) || booking.partySize <= 0) {
    throw new TypeError("Stored booking party size is invalid.");
  }
  return booking;
}

async function lockReleaseOccurrence(
  manager: EntityManager,
  actor: Actor,
  occurrenceId: string,
): Promise<OccurrenceRecord> {
  const query = manager.getRepository(occurrenceEntityName)
    .createQueryBuilder("occurrence")
    .where({ organizationId: actor.organizationId, occurrenceId });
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

async function decrementFiniteInventory(
  manager: EntityManager,
  actor: Actor,
  occurrence: OccurrenceRecord,
  quantity: number,
) {
  if (occurrence.capacityState === "UNLIMITED") {
    if (occurrence.capacity !== null || occurrence.reservedQuantity !== null) {
      throw new TypeError("Stored occurrence capacity is invalid.");
    }
    return;
  }
  const result = await manager.getRepository(occurrenceEntityName)
    .createQueryBuilder()
    .update()
    .set({
      reservedQuantity: () => "reserved_quantity - :quantity",
    } as QueryDeepPartialEntity<ObjectLiteral>)
    .where({
      organizationId: actor.organizationId,
      occurrenceId: occurrence.occurrenceId,
      capacityState: "FINITE",
    })
    .andWhere("reserved_quantity >= :quantity", { quantity })
    .setParameter("quantity", quantity)
    .execute();
  if (result.affected !== 1) {
    throw occurrenceInventoryReleaseConflict();
  }
}

function requireReleaseOccurrenceLinkage(
  booking: BookingRecord,
  occurrence: OccurrenceRecord,
) {
  if (
    booking.serviceOfferingId !== occurrence.serviceOfferingId
    || booking.scopeNodeId !== occurrence.scopeNodeId
    || booking.startAt.getTime() !== occurrence.startAt.getTime()
    || booking.endAt.getTime() !== occurrence.endAt.getTime()
    || booking.timeZone !== occurrence.timeZone
  ) {
    throw tenantRecordNotFound();
  }
}

function terminalBookingUpdate(
  actor: Actor,
  input: OccurrenceReleaseInput,
  databaseTime: Date,
): QueryDeepPartialEntity<ObjectLiteral> {
  const common: Record<string, unknown> = {
    status: input.terminalOutcome.status,
    updatedAt: databaseTime,
  };
  if (input.terminalOutcome.status === "CANCELLED") {
    return {
      ...common,
      cancelledAt: databaseTime,
      cancelledByPrincipalId: actor.principalId,
      cancellationReason: input.terminalOutcome.reason,
    };
  }
  if (
    input.terminalOutcome.status === "COMPLETED"
    || input.terminalOutcome.status === "NO_SHOW"
  ) {
    return {
      ...common,
      completedAt: databaseTime,
      completedByPrincipalId: actor.principalId,
    };
  }
  return common;
}

async function releaseInManager(
  manager: EntityManager,
  actor: Actor,
  input: OccurrenceReleaseInput,
): Promise<ReleasedOccurrenceBooking> {
  const booking = await lockBookingForRelease(manager, actor, input);
  const occurrence = await lockReleaseOccurrence(
    manager,
    actor,
    input.occurrenceId,
  );
  requireReleaseOccurrenceLinkage(booking, occurrence);
  const databaseTime = await readDatabaseTime(manager);
  await decrementFiniteInventory(
    manager,
    actor,
    occurrence,
    booking.partySize,
  );
  const result = await manager.getRepository(bookingEntityName)
    .createQueryBuilder()
    .update()
    .set(terminalBookingUpdate(actor, input, databaseTime))
    .where({
      organizationId: actor.organizationId,
      bookingId: input.bookingId,
      occurrenceId: input.occurrenceId,
    })
    .andWhere("status IN (:...capacityBearingStatuses)", {
      capacityBearingStatuses: capacityBearingBookingStatuses,
    })
    .execute();
  if (result.affected !== 1) {
    throw occurrenceInventoryAlreadyReleased();
  }
  return Object.freeze({
    bookingId: input.bookingId,
    occurrenceId: input.occurrenceId,
    status: input.terminalOutcome.status,
  });
}

export function createTypeOrmOccurrenceInventoryRepository(
  dataSource: DataSource,
  retryOptions: InventoryRetryOptions = {},
): OccurrenceInventoryRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return Object.freeze<OccurrenceInventoryRepository>({
    async reserve(context, suppliedInput) {
      const actor = requireActor(context);
      const input = requireCreatedOccurrenceReservationInput(suppliedInput);
      requireReservationPersistenceInstants(input);
      try {
        const allocations = input.allocations ?? [];
        createInventoryGuardKeys(actor.organizationId, allocations);
        const preflight = await preflightConfiguredResourceAllocations(
          dataSource,
          actor.organizationId,
          input.serviceOfferingId,
          input.scopeNodeId,
          allocations,
          input.startInstant,
          input.endInstant,
          input.timeZone,
          true,
        );
        return await retryInventoryTransaction(
          () => runOccurrenceTransaction(
            dataSource,
            (manager) => reserveInManager(manager, actor, input, preflight),
          ),
          retryOptions,
        );
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async release(context, suppliedInput) {
      const actor = requireActor(context);
      const input = requireCreatedOccurrenceReleaseInput(suppliedInput);
      try {
        return await retryInventoryTransaction(
          () => runOccurrenceTransaction(
            dataSource,
            (manager) => releaseInManager(manager, actor, input),
          ),
          retryOptions,
        );
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
  });
}
