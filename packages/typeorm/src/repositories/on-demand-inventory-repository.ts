import {
  createInventoryGuardKeys,
  createOnDemandReservationInput,
  inventoryCapacityConflict,
  resourceAssignmentConflict,
  requireTrustedOrganizationId,
  type InventoryAllocationInput,
  type OnDemandInventoryRepository,
  type ReservedOnDemandBooking,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import type {
  DataSource,
  EntityManager,
  ObjectLiteral,
} from "typeorm";

import { measureInventoryLock, startInventoryLockMeasurement } from "../diagnostics.js";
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
  resourceEntityName,
  type ResourceRecord,
} from "../entities/resource.js";
import {
  scheduleRuleEntityName,
  type ScheduleRuleRecord,
} from "../entities/schedule-rule.js";
import {
  serviceOfferingEntityName,
} from "../entities/service-offering.js";
import { readDatabaseTime } from "./database-time.js";
import {
  type InventoryRetryOptions,
  retryInventoryTransaction,
} from "./inventory-retry.js";
import { lockMysqlInventoryGuards } from "./mysql-inventory-guards.js";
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

function requireReservationPersistenceInstants(
  input: ReturnType<typeof createOnDemandReservationInput>,
) {
  const instants = [
    input.startInstant,
    input.endInstant,
    ...(input.holdExpiresInstant === null ? [] : [input.holdExpiresInstant]),
    ...input.allocations.flatMap((allocation) => [
      allocation.allocationStartInstant,
      allocation.allocationEndInstant,
    ]),
  ];
  if (instants.some((instant) => (
    instant < minimumReservationPersistenceInstant
    || instant > maximumReservationPersistenceInstant
  ))) {
    throw new TypeError(reservationPersistenceInstantRangeMessage);
  }
}

function requireActor(context: TrustedOrganizationContext) {
  const organizationId = requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw tenantRecordNotFound();
  }
  return Object.freeze({
    organizationId,
    principalId: context.principal.principalId,
  });
}

function runInventoryTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
) {
  return dataSource.options.type === "better-sqlite3"
    ? runSqliteImmediateTransaction(dataSource, operation)
    : runInventoryInTransaction(dataSource, operation);
}

async function ensureAndLockGuards(
  manager: EntityManager,
  guards: ReturnType<typeof createInventoryGuardKeys>,
) {
  const repository = manager.getRepository(inventoryGuardEntityName);
  const rowLocks = manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
  const finish = rowLocks && guards.length > 0
    ? startInventoryLockMeasurement(manager.connection)
    : undefined;
  try {
    if (manager.connection.options.type === "mysql") {
      await lockMysqlInventoryGuards(manager, guards);
      return;
    }
    for (const guard of guards) {
      await repository.createQueryBuilder()
        .insert()
        .values(guard)
        .orIgnore()
        .execute();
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

async function requireOffering(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
  scopeNodeId: string,
) {
  const query = manager.getRepository(serviceOfferingEntityName)
    .createQueryBuilder("offering")
    .where({ organizationId, serviceOfferingId });
  const rowLocks = manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
  if (rowLocks) {
    query.setLock("pessimistic_read");
  }
  const offering = await (rowLocks
    ? measureInventoryLock(manager.connection, () => query.getOne())
    : query.getOne());
  if (
    offering === null
    || offering.scopeNodeId !== scopeNodeId
    || offering.inventoryMode !== "ON_DEMAND"
    || offering.state !== "ACTIVE"
  ) {
    throw tenantRecordNotFound();
  }
}

type AuthoritativeResourceTarget = Readonly<{
  allocations: readonly InventoryAllocationInput[];
  targetId: string;
  timeZone: string;
}>;

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function authoritativeResourceTargets(
  dataSource: DataSource,
  organizationId: string,
  allocations: readonly InventoryAllocationInput[],
): Promise<readonly AuthoritativeResourceTarget[]> {
  const grouped = new Map<string, InventoryAllocationInput[]>();
  for (const allocation of allocations) {
    if (allocation.targetKind === "RESOURCE_POOL") {
      continue;
    }
    const targetAllocations = grouped.get(allocation.targetId) ?? [];
    targetAllocations.push(allocation);
    grouped.set(allocation.targetId, targetAllocations);
  }
  const targets: AuthoritativeResourceTarget[] = [];
  for (const targetId of [...grouped.keys()].sort(compareText)) {
    const schedule = await dataSource.manager
      .getRepository(scheduleRuleEntityName)
      .findOneBy({
        organizationId,
        ownerKind: "RESOURCE",
        ownerId: targetId,
      });
    if (schedule === null) {
      throw tenantRecordNotFound();
    }
    const record = schedule as unknown as ScheduleRuleRecord;
    const targetAllocations = grouped.get(targetId) as InventoryAllocationInput[];
    if (targetAllocations.some(({ timeZone }) => timeZone !== record.timeZone)) {
      throw new TypeError(
        "Inventory allocation timezone must match the resource schedule timezone.",
      );
    }
    targets.push(Object.freeze({
      allocations: Object.freeze(targetAllocations),
      targetId,
      timeZone: record.timeZone,
    }));
  }
  return Object.freeze(targets);
}

async function lockAndRecheckResourceTarget(
  manager: EntityManager,
  organizationId: string,
  target: AuthoritativeResourceTarget,
): Promise<ResourceRecord> {
  const lockRows = manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
  const resourceQuery = manager.getRepository(resourceEntityName)
    .createQueryBuilder("resource")
    .where({ organizationId, resourceId: target.targetId });
  if (lockRows) {
    resourceQuery.setLock("pessimistic_read");
  }
  const resource = await resourceQuery.getOne();
  if (resource === null || resource.state !== "ACTIVE") {
    throw tenantRecordNotFound();
  }
  const scheduleQuery = manager.getRepository(scheduleRuleEntityName)
    .createQueryBuilder("schedule")
    .where({
      organizationId,
      ownerKind: "RESOURCE",
      ownerId: target.targetId,
    });
  if (lockRows) {
    scheduleQuery.setLock("pessimistic_read");
  }
  const schedule = await scheduleQuery.getOne();
  if (schedule === null) {
    throw tenantRecordNotFound();
  }
  if ((schedule as unknown as ScheduleRuleRecord).timeZone !== target.timeZone) {
    throw new TypeError("Resource schedule changed during reservation.");
  }
  return resource as unknown as ResourceRecord;
}

type CapacityInterval = Readonly<{
  end: number;
  quantity: number;
  start: number;
}>;

async function committedCapacityIntervals(
  manager: EntityManager,
  organizationId: string,
  allocations: readonly InventoryAllocationInput[],
  databaseTime: Date,
): Promise<readonly CapacityInterval[]> {
  const requestedStarts = allocations.map(({ allocationStartInstant }) => (
    new Date(allocationStartInstant).getTime()
  ));
  const requestedEnds = allocations.map(({ allocationEndInstant }) => (
    new Date(allocationEndInstant).getTime()
  ));
  const first = allocations[0] as InventoryAllocationInput;
  const rows = await manager.getRepository(bookingAllocationEntityName)
    .createQueryBuilder("allocation")
    .select([
      "allocation.allocationStartAt",
      "allocation.allocationEndAt",
      "allocation.quantity",
    ])
    .innerJoin(
      bookingEntityName,
      "booking",
      "booking.organizationId = allocation.organizationId "
        + "AND booking.bookingId = allocation.bookingId",
    )
    .where("allocation.organizationId = :organizationId", { organizationId })
    .andWhere("allocation.targetKind = :targetKind", {
      targetKind: first.targetKind,
    })
    .andWhere("allocation.targetId = :targetId", {
      targetId: first.targetId,
    })
    .andWhere("allocation.allocationStartAt < :requestedEnd", {
      requestedEnd: new Date(Math.max(...requestedEnds)),
    })
    .andWhere("allocation.allocationEndAt > :requestedStart", {
      requestedStart: new Date(Math.min(...requestedStarts)),
    })
    .andWhere("(booking.status IN (:...countingStatuses) OR ("
      + "booking.status = :holdStatus "
      + "AND booking.holdExpiresAt > :databaseTime))", {
      countingStatuses: ["PENDING", "CONFIRMED"],
      holdStatus: "HOLD",
      databaseTime,
    })
    .getMany();
  return rows.map((row) => {
    const stored = row as unknown as BookingAllocationRecord;
    const start = stored.allocationStartAt.getTime();
    const end = stored.allocationEndAt.getTime();
    if (
      !Number.isFinite(start)
      || !Number.isFinite(end)
      || start >= end
      || !Number.isSafeInteger(stored.quantity)
      || stored.quantity <= 0
    ) {
      throw new TypeError("Stored inventory allocation is invalid.");
    }
    return Object.freeze({ start, end, quantity: stored.quantity });
  });
}

function requestInterval(
  allocation: InventoryAllocationInput,
): CapacityInterval {
  return Object.freeze({
    start: new Date(allocation.allocationStartInstant).getTime(),
    end: new Date(allocation.allocationEndInstant).getTime(),
    quantity: allocation.quantity,
  });
}

function capacityFits(
  capacity: number,
  requested: readonly CapacityInterval[],
  committed: readonly CapacityInterval[],
) {
  const events = new Map<number, { committed: number; requested: number }>();
  const add = (
    interval: CapacityInterval,
    kind: "committed" | "requested",
  ) => {
    for (const [instant, delta] of [
      [interval.start, interval.quantity],
      [interval.end, -interval.quantity],
    ] as const) {
      const event = events.get(instant) ?? { committed: 0, requested: 0 };
      event[kind] += delta;
      events.set(instant, event);
    }
  };
  requested.forEach((interval) => add(interval, "requested"));
  committed.forEach((interval) => add(interval, "committed"));

  let committedQuantity = 0;
  let requestedQuantity = 0;
  for (const instant of [...events.keys()].sort((left, right) => left - right)) {
    const event = events.get(instant) as {
      committed: number;
      requested: number;
    };
    committedQuantity += event.committed;
    requestedQuantity += event.requested;
    if (
      !Number.isSafeInteger(committedQuantity)
      || committedQuantity < 0
    ) {
      throw new TypeError("Stored inventory quantity is invalid.");
    }
    if (
      !Number.isSafeInteger(requestedQuantity)
      || requestedQuantity + committedQuantity > capacity
    ) {
      return false;
    }
  }
  return true;
}

async function reserveInManager(
  manager: EntityManager,
  actor: Readonly<{ organizationId: string; principalId: string }>,
  input: ReturnType<typeof createOnDemandReservationInput>,
  authoritativeTargets: readonly AuthoritativeResourceTarget[],
  guards: ReturnType<typeof createInventoryGuardKeys>,
  preflight: ConfiguredAllocationPreflight,
): Promise<ReservedOnDemandBooking> {
  await requireOffering(
    manager,
    actor.organizationId,
    input.serviceOfferingId,
    input.scopeNodeId,
  );
  const databaseTime = await readDatabaseTime(manager);
  const configuredPlan = await planConfiguredResourceAllocations(
    manager,
    actor.organizationId,
    input.serviceOfferingId,
    input.scopeNodeId,
    input.allocations,
    input.startInstant,
    input.endInstant,
    input.timeZone,
    false,
    databaseTime,
    preflight,
    { partySize: input.partySize },
  );
  if (!configuredPlan.configured && input.allocations.length === 0) {
    throw resourceAssignmentConflict();
  }
  if (!configuredPlan.confirmationAllowed && input.status !== "PENDING") {
    throw resourceAssignmentConflict();
  }
  const effectiveInput = configuredPlan.configured
    ? createOnDemandReservationInput({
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
  if (configuredPlan.configured) {
    await lockAndCheckAllocationCapacity(
      manager,
      actor.organizationId,
      effectiveInput.timeZone,
      effectiveInput.allocations,
      databaseTime,
    );
  } else {
    const targets = new Map<string, {
      allocations: InventoryAllocationInput[];
      resource: ResourceRecord;
    }>();
    for (const target of authoritativeTargets) {
      const resource = await lockAndRecheckResourceTarget(
        manager,
        actor.organizationId,
        target,
      );
      targets.set(target.targetId, {
        allocations: [...target.allocations],
        resource,
      });
    }
    await ensureAndLockGuards(manager, guards);
    for (const { allocations, resource } of targets.values()) {
      if (resource.capacityState === "UNLIMITED") {
        continue;
      }
      const committed = await committedCapacityIntervals(
        manager,
        actor.organizationId,
        allocations,
        databaseTime,
      );
      if (
        !capacityFits(
          resource.capacityValue as number,
          allocations.map(requestInterval),
          committed,
        )
      ) {
        throw inventoryCapacityConflict();
      }
    }
  }

  const booking: BookingRecord = Object.freeze({
    organizationId: actor.organizationId,
    bookingId: effectiveInput.bookingId,
    serviceOfferingId: effectiveInput.serviceOfferingId,
    scopeNodeId: effectiveInput.scopeNodeId,
    createdByPrincipalId: actor.principalId,
    occurrenceId: null,
    bookingSeriesId: null,
    recurrenceId: null,
    startAt: new Date(effectiveInput.startInstant),
    endAt: new Date(effectiveInput.endInstant),
    timeZone: effectiveInput.timeZone,
    partySize: effectiveInput.partySize,
    participantIds: JSON.stringify(effectiveInput.participantIds),
    status: effectiveInput.status,
    policySnapshot: JSON.stringify(effectiveInput.policySnapshot),
    priceSnapshot: JSON.stringify(effectiveInput.priceSnapshot),
    unmetRequirements: JSON.stringify(effectiveInput.unmetRequirements),
    holdExpiresAt: effectiveInput.holdExpiresInstant === null
      ? null
      : new Date(effectiveInput.holdExpiresInstant),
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
  const allocations = effectiveInput.allocations.map((allocation) => ({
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
  await manager.getRepository(bookingAllocationEntityName).insert(
    allocations as unknown as ObjectLiteral[],
  );
  return Object.freeze({
    bookingId: effectiveInput.bookingId,
    status: effectiveInput.status,
    allocationIds: Object.freeze(effectiveInput.allocations.map(
      ({ bookingAllocationId }) => bookingAllocationId,
    )),
  });
}

export function createTypeOrmOnDemandInventoryRepository(
  dataSource: DataSource,
  retryOptions: InventoryRetryOptions = {},
): OnDemandInventoryRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return Object.freeze<OnDemandInventoryRepository>({
    async reserve(context, suppliedInput) {
      const actor = requireActor(context);
      const input = createOnDemandReservationInput(suppliedInput);
      requireReservationPersistenceInstants(input);
      try {
        const preflight = await preflightConfiguredResourceAllocations(
          dataSource,
          actor.organizationId,
          input.serviceOfferingId,
          input.scopeNodeId,
          input.allocations,
          input.startInstant,
          input.endInstant,
          input.timeZone,
          false,
        );
        const authoritativeTargets = await authoritativeResourceTargets(
          dataSource,
          actor.organizationId,
          input.allocations,
        );
        const guards = createInventoryGuardKeys(
          actor.organizationId,
          input.allocations,
        );
        return await retryInventoryTransaction(
          () => runInventoryTransaction(
            dataSource,
            (manager) => reserveInManager(
              manager,
              actor,
              input,
              authoritativeTargets,
              guards,
              preflight,
            ),
          ),
          retryOptions,
        );
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
  });
}
