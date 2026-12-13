import { applyActiveOfferingAudience, applyInviteOnlyOfferingAudience } from "./offering-invitations.js";
import {
  calculateScheduleAvailability,
  createBooking,
  createBookingLifecyclePolicySnapshot,
  createFixedOccurrenceWaitlistTarget,
  createOccurrence,
  createOnDemandWaitlistTarget,
  createPublicCursorQuery,
  createPublicPage,
  createWaitlistEntry,
  createWeeklyBookingSeriesPlan,
  requireCreatedOperationScope,
  requireCreatedScheduleOwnerReference,
  requireIdentifier,
  type Booking,
  type BookingSeriesPlan,
  type JsonCompatibleValue,
  type Occurrence,
  type OrganizationOperationScope,
  type PublicBookingQueryRepository,
  type PublicCursorQuery,
  type PublicOccurrenceRepository,
  type PublicPage,
  type PublicScheduleAvailabilityRepository,
  type PublicWaitlistQueryRepository,
  type ScheduleOwnerReference,
  type WaitlistEntry,
} from "@reserbase/core";
import { In, type DataSource, type EntityManager, type SelectQueryBuilder } from "typeorm";

import {
  bookingAllocationEntityName,
  type BookingAllocationRecord,
} from "../entities/booking-allocation.js";
import {
  bookingSeriesEntityName,
  type BookingSeriesRecord,
} from "../entities/booking-series.js";
import { bookingEntityName, type BookingRecord } from "../entities/booking.js";
import { membershipEntityName } from "../entities/membership.js";
import { membershipScopeAssignmentEntityName } from "../entities/membership-scope-assignment.js";
import { organizationEntityName } from "../entities/organization.js";
import { principalEntityName } from "../entities/principal.js";
import { resourceEntityName } from "../entities/resource.js";
import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { occurrenceEntityName, type OccurrenceRecord } from "../entities/occurrence.js";
import {
  serviceOfferingEntityName,
  type ServiceOfferingRecord,
} from "../entities/service-offering.js";
import {
  waitlistEntryEntityName,
  type WaitlistEntryRecord,
} from "../entities/waitlist-entry.js";
import { readDatabaseTime } from "./database-time.js";
import { exactIdentityComparison } from "./exact-identity.js";
import { readFixedOccurrenceAvailability } from "./fixed-occurrence-availability.js";
import { filterConfiguredAvailability } from "./resource-allocation.js";
import { findSchedule, runScheduleReadInTransaction } from "./schedule-repository.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { requireActiveTransactionManager, runDatabaseOperation, runInventoryInTransaction, runInTransaction } from "./transaction.js";
import { requireScopedOperationPermission } from "./live-operation-authority.js";
import { jsonArrayIncludes, withinManagerSubtree } from "./public-query-access.js";

export type TypeOrmPublicReservationRepositories = Readonly<{
  schedules: PublicScheduleAvailabilityRepository;
  occurrences: PublicOccurrenceRepository;
  bookings: PublicBookingQueryRepository;
  waitlist: PublicWaitlistQueryRepository;
}>;

function organizationId(scope: OrganizationOperationScope) {
  const created = requireCreatedOperationScope(scope);
  if (created.kind !== "ORGANIZATION") {
    throw new TypeError("An organization operation scope is required.");
  }
  return requireIdentifier(created.organizationId);
}

function parseJson(value: string, label: string): JsonCompatibleValue {
  try {
    return JSON.parse(value) as JsonCompatibleValue;
  } catch (error) {
    throw new TypeError(`${label} must contain valid JSON.`, { cause: error });
  }
}

function parseArray(value: string, label: string): unknown[] {
  const parsed = parseJson(value, label);
  if (!Array.isArray(parsed)) {
    throw new TypeError(`${label} must contain a JSON array.`);
  }
  return parsed as unknown[];
}

function cursorIdentifier(query: PublicCursorQuery) {
  if (query.cursor === null) {
    return null;
  }
  let value: string;
  try {
    value = Buffer.from(query.cursor, "base64url").toString("utf8");
  } catch (error) {
    throw new TypeError("Public cursor is invalid.", { cause: error });
  }
  if (Buffer.from(value, "utf8").toString("base64url") !== query.cursor) {
    throw new TypeError("Public cursor is invalid.");
  }
  return requireIdentifier(value);
}

function cursorFor(identifier: string) {
  return Buffer.from(identifier, "utf8").toString("base64url");
}

function page<T>(
  values: readonly T[],
  limit: number,
  identifier: (value: T) => string,
): PublicPage<T> {
  const hasNext = values.length > limit;
  const items = values.slice(0, limit);
  return createPublicPage({
    items,
    nextCursor: hasNext && items.length > 0
      ? cursorFor(identifier(items.at(-1) as T))
      : null,
  });
}

function occurrenceFromRecord(record: OccurrenceRecord): Occurrence {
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
  });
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
  };
}

async function bookingFromRecord(
  manager: EntityManager,
  record: BookingRecord,
): Promise<Booking> {
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const allocations = await manager.getRepository<BookingAllocationRecord>(
    bookingAllocationEntityName,
  ).createQueryBuilder("allocation")
    .where(exact("allocation.organizationId", ":organizationId"), { organizationId: record.organizationId })
    .andWhere(exact("allocation.bookingId", ":bookingId"), { bookingId: record.bookingId })
    .orderBy("allocation.bookingAllocationId", "ASC").getMany();
  const policySnapshot = parseJson(
    record.policySnapshot,
    "Stored booking policy snapshot",
  );
  if (
    typeof policySnapshot !== "object"
    || policySnapshot === null
    || Array.isArray(policySnapshot)
  ) {
    throw new TypeError("Stored booking policy snapshot must be an object.");
  }
  const policyRecord = policySnapshot as Readonly<
    Record<string, JsonCompatibleValue>
  >;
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
    participantIds: parseArray(record.participantIds, "Stored participants") as string[],
    status: record.status,
    policySnapshot: createBookingLifecyclePolicySnapshot({
      ...policyRecord,
      approvalRequirementId: policyRecord.approvalRequirementId ?? null,
      paymentRequirementId: policyRecord.paymentRequirementId ?? null,
      paymentTiming: policyRecord.paymentTiming ?? null,
      assignmentRequirementIds: policyRecord.assignmentRequirementIds ?? [],
      cancellationCutoffMinutes:
        policyRecord.cancellationCutoffMinutes ?? null,
      reschedulingCutoffMinutes:
        policyRecord.reschedulingCutoffMinutes ?? null,
    } as never),
    priceSnapshot: parseJson(record.priceSnapshot, "Stored booking price"),
    unmetRequirements: parseArray(
      record.unmetRequirements,
      "Stored unmet requirements",
    ) as string[],
    holdExpiresInstant: record.holdExpiresAt?.toISOString() ?? null,
    cancelledInstant: record.cancelledAt?.toISOString() ?? null,
    cancelledByPrincipalId: record.cancelledByPrincipalId,
    cancellationReason: record.cancellationReason,
    completedInstant: record.completedAt?.toISOString() ?? null,
    completedByPrincipalId: record.completedByPrincipalId,
    externalIdentifiers: parseJson(
      record.externalIdentifiers,
      "Stored external identifiers",
    ),
    metadata: parseJson(record.metadata, "Stored booking metadata"),
    createdInstant: record.createdAt.toISOString(),
    updatedInstant: record.updatedAt.toISOString(),
    allocations: allocations.map(allocationFromRecord),
  });
}

function seriesFromRecord(record: BookingSeriesRecord): BookingSeriesPlan {
  return createWeeklyBookingSeriesPlan({
    organizationId: record.organizationId,
    bookingSeriesId: record.bookingSeriesId,
    serviceOfferingId: record.serviceOfferingId,
    scopeNodeId: record.scopeNodeId,
    createdByPrincipalId: record.createdByPrincipalId,
    firstLocalDate: record.firstLocalDate,
    localStartTime: record.localStartTime,
    durationMinutes: record.durationMinutes,
    timeZone: record.timeZone,
    rule: parseJson(record.recurrenceRule, "Stored recurrence rule") as never,
    limits: parseJson(record.limitsSnapshot, "Stored series limits") as never,
    exclusionRecurrenceIds: parseArray(
      record.exclusions,
      "Stored series exclusions",
    ) as string[],
  });
}

function waitlistFromRecord(record: WaitlistEntryRecord): WaitlistEntry {
  const target = record.targetKind === "FIXED_OCCURRENCE"
    ? createFixedOccurrenceWaitlistTarget({
        kind: "FIXED_OCCURRENCE",
        serviceOfferingId: record.serviceOfferingId,
        scopeNodeId: record.scopeNodeId,
        occurrenceId: record.occurrenceId as string,
        bookingSeriesId: record.bookingSeriesId,
        recurrenceId: record.recurrenceId,
        capacityState: "FINITE",
      })
    : createOnDemandWaitlistTarget({
        kind: "ON_DEMAND",
        serviceOfferingId: record.serviceOfferingId,
        scopeNodeId: record.scopeNodeId,
        startInstant: (record.startAt as Date).toISOString(),
        endInstant: (record.endAt as Date).toISOString(),
        timeZone: record.timeZone as string,
        resourcePreferences: parseArray(
          record.resourcePreferences,
          "Stored resource preferences",
        ) as never,
      });
  return createWaitlistEntry({
    organizationId: record.organizationId,
    waitlistEntryId: record.waitlistEntryId,
    createdByPrincipalId: record.createdByPrincipalId,
    target,
    quantity: record.quantity,
    promotionPolicy: record.promotionPolicy,
    state: record.state,
    eligibility: record.eligibilityStatus === "ELIGIBLE"
      ? { status: "ELIGIBLE" }
      : { status: "INELIGIBLE", reason: record.eligibilityReason as string },
    offerExpiresAt: record.offerExpiresAt?.toISOString() ?? null,
    promotionClaim: record.promotionClaimId === null
      ? null
      : {
          claimId: record.promotionClaimId,
          claimedAt: (record.promotionClaimedAt as Date).toISOString(),
        },
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  });
}

async function requireActiveOffering(
  manager: EntityManager,
  ownerOrganizationId: string,
  serviceOfferingId: string,
  scopeNodeId?: string,
  fixedOccurrenceWrite = false,
) {
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const query = manager.getRepository<ServiceOfferingRecord>(serviceOfferingEntityName)
    .createQueryBuilder("offering")
    .where(exact("offering.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
    .andWhere(exact("offering.serviceOfferingId", ":serviceOfferingId"), { serviceOfferingId });
  if (fixedOccurrenceWrite && manager.connection.options.type !== "better-sqlite3") {
    query.setLock("pessimistic_read");
  }
  const offering = await query.getOne();
  if (
    offering === null
    || offering.state !== "ACTIVE"
    || (scopeNodeId !== undefined && offering.scopeNodeId !== scopeNodeId)
    || (fixedOccurrenceWrite && offering.inventoryMode !== "FIXED_OCCURRENCE")
  ) {
    throw tenantRecordNotFound();
  }
  return offering;
}

export function createTypeOrmPublicScheduleAvailabilityRepository(
  dataSource: DataSource,
): PublicScheduleAvailabilityRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return Object.freeze<PublicScheduleAvailabilityRepository>({
    async readSchedule(
      scope: OrganizationOperationScope,
      suppliedOwner: ScheduleOwnerReference,
    ) {
      const ownerOrganizationId = organizationId(scope);
      const owner = requireCreatedScheduleOwnerReference(suppliedOwner);
      return runScheduleReadInTransaction(
        dataSource,
        (manager) => findSchedule(manager, ownerOrganizationId, owner),
      );
    },
    async readAvailability(
      scope: OrganizationOperationScope,
      input: Parameters<PublicScheduleAvailabilityRepository["readAvailability"]>[1],
    ) {
      const ownerOrganizationId = organizationId(scope);
      return runScheduleReadInTransaction(dataSource, async (manager) => {
        const offering = await requireActiveOffering(
          manager,
          ownerOrganizationId,
          requireIdentifier(input.serviceOfferingId),
        );
        const audience = scope.readAccess?.kind === "OFFERING_AUDIENCE" ? scope.readAccess : undefined;
        if (audience !== undefined || offering.visibility === "INVITE_ONLY") {
          if (audience !== undefined && audience.serviceOfferingId !== offering.serviceOfferingId) throw tenantRecordNotFound();
          const query = manager.getRepository<ServiceOfferingRecord>(serviceOfferingEntityName)
            .createQueryBuilder("offering")
            .where({ organizationId: ownerOrganizationId, serviceOfferingId: offering.serviceOfferingId });
          const applyAudience = audience === undefined ? applyInviteOnlyOfferingAudience : applyActiveOfferingAudience;
          const principalId = scope.principal.kind === "principal" ? scope.principal.principalId : null;
          if (!await applyAudience(query, "offering", principalId).getExists()) throw tenantRecordNotFound();
        }
        if (offering.inventoryMode === "FIXED_OCCURRENCE") {
          return readFixedOccurrenceAvailability(
            manager,
            ownerOrganizationId,
            offering.serviceOfferingId,
            offering.scopeNodeId,
            input,
            await readDatabaseTime(manager),
          );
        }
        const schedule = await findSchedule(manager, ownerOrganizationId, {
          kind: "OFFERING",
          ownerId: input.serviceOfferingId,
        } as ScheduleOwnerReference);
        if (schedule === null) {
          return Object.freeze([]);
        }
        const now = await readDatabaseTime(manager);
        const slots = calculateScheduleAvailability({
          schedule,
          startLocalDate: input.startLocalDate,
          endLocalDate: input.endLocalDate,
          durationMinutes: input.durationMinutes,
          nowInstant: now.toISOString(),
          displayTimeZone: input.displayTimeZone,
        });
        return filterConfiguredAvailability(
          manager,
          ownerOrganizationId,
          offering.serviceOfferingId,
          offering.scopeNodeId,
          slots,
          now,
        );
      });
    },
  });
}

function restrictOccurrenceQuery(builder: SelectQueryBuilder<OccurrenceRecord>, scope: OrganizationOperationScope) {
  const exact = (left: string, right: string) => exactIdentityComparison(builder.connection, left, right);
  const offering = builder.subQuery().select("1").from(serviceOfferingEntityName, "linkedOffering")
    .where(exact("linkedOffering.organizationId", "occurrence.organizationId"))
    .andWhere(exact("linkedOffering.serviceOfferingId", "occurrence.serviceOfferingId"));
  const principalId = scope.principal.kind === "principal" ? scope.principal.principalId : null;
  if (scope.readAccess?.kind === "OFFERING_AUDIENCE") {
    offering.andWhere(exact("linkedOffering.serviceOfferingId", ":visibleOfferingId"), {
      visibleOfferingId: scope.readAccess.serviceOfferingId,
    });
    applyActiveOfferingAudience(offering, "linkedOffering", principalId);
    builder.andWhere("occurrence.state = 'PUBLISHED'");
  } else {
    applyInviteOnlyOfferingAudience(offering, "linkedOffering", principalId);
    if (principalId === null) builder.andWhere("1 = 0");
  }
  return builder.andWhere(`EXISTS ${offering.getQuery()}`).setParameters(offering.getParameters())
    .andWhere(withinManagerSubtree(builder, scope, "occurrence.organizationId", "occurrence.scopeNodeId"));
}

export function createTypeOrmPublicOccurrenceRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): PublicOccurrenceRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const exact = (left: string, right: string) => exactIdentityComparison(dataSource, left, right);
  const runWrite = <T>(operation: (manager: EntityManager) => Promise<T>) => suppliedManager === undefined
    ? runInventoryInTransaction(dataSource, operation)
    : operation(requireActiveTransactionManager(dataSource, suppliedManager));
  const requireAuthority = async (
    manager: EntityManager,
    scope: OrganizationOperationScope,
    scopeNodeIds: readonly string[],
    permissions: readonly Readonly<{ permissionId: string }>[] | undefined,
  ) => {
    if (permissions === undefined) return;
    const permissionId = "reserbase.occurrence.manage";
    if (!permissions.some((permission) => permission.permissionId === permissionId)) {
      throw tenantRecordNotFound();
    }
    await requireScopedOperationPermission(manager, scope, permissionId, scopeNodeIds);
  };
  const lockCurrent = async (manager: EntityManager, ownerOrganizationId: string, id: string) => {
    const query = manager.getRepository<OccurrenceRecord>(occurrenceEntityName)
      .createQueryBuilder("occurrence")
      .where(exact("occurrence.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
      .andWhere(exact("occurrence.occurrenceId", ":occurrenceId"), { occurrenceId: id });
    if (manager.connection.options.type !== "better-sqlite3") {
      query.setLock("pessimistic_write");
    }
    const current = await query.getOne();
    if (current === null) throw tenantRecordNotFound();
    return current;
  };
  return Object.freeze<PublicOccurrenceRepository>({
    async list(scope: OrganizationOperationScope, query: PublicCursorQuery) {
      const ownerOrganizationId = organizationId(scope);
      const validatedQuery = createPublicCursorQuery(query);
      const cursor = cursorIdentifier(validatedQuery);
      return runDatabaseOperation(dataSource, async () => {
        const builder = dataSource.manager.getRepository<OccurrenceRecord>(
          occurrenceEntityName,
        ).createQueryBuilder("occurrence")
          .where(exact("occurrence.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .orderBy("occurrence.occurrenceId", "ASC")
          .take(validatedQuery.limit + 1);
        if (cursor !== null) {
          builder.andWhere("occurrence.occurrenceId > :cursor", { cursor });
        }
        const rows = await restrictOccurrenceQuery(builder, scope).getMany();
        return page(rows.map(occurrenceFromRecord), validatedQuery.limit, (item) => (
          item.occurrenceId
        ));
      });
    },
    async findById(scope: OrganizationOperationScope, occurrenceId: string) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(occurrenceId);
      return runDatabaseOperation(dataSource, async () => {
        const builder = dataSource.manager.getRepository<OccurrenceRecord>(
          occurrenceEntityName,
        ).createQueryBuilder("occurrence")
          .where(exact("occurrence.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .andWhere(exact("occurrence.occurrenceId", ":occurrenceId"), { occurrenceId: id });
        const row = await restrictOccurrenceQuery(builder, scope).getOne();
        return row === null ? null : occurrenceFromRecord(row);
      });
    },
    async insert(
      scope: OrganizationOperationScope,
      input: Parameters<PublicOccurrenceRepository["insert"]>[1],
      permissions,
    ) {
      const ownerOrganizationId = organizationId(scope);
      const occurrence = createOccurrence({
        ...input,
        organizationId: ownerOrganizationId,
        state: "PUBLISHED",
        reservedQuantity: input.capacityState === "FINITE" ? 0 : null,
      });
      try {
        return await runWrite(async (manager) => {
          await requireAuthority(manager, scope, [occurrence.scopeNodeId], permissions);
          await requireActiveOffering(
            manager,
            ownerOrganizationId,
            occurrence.serviceOfferingId,
            occurrence.scopeNodeId,
            true,
          );
          await manager.getRepository(occurrenceEntityName).insert({
            organizationId: ownerOrganizationId,
            occurrenceId: occurrence.occurrenceId,
            serviceOfferingId: occurrence.serviceOfferingId,
            scopeNodeId: occurrence.scopeNodeId,
            startAt: new Date(occurrence.startInstant),
            endAt: new Date(occurrence.endInstant),
            timeZone: occurrence.timeZone,
            state: occurrence.state,
            capacityState: occurrence.capacityState,
            capacity: occurrence.capacity,
            reservedQuantity: occurrence.reservedQuantity,
          } satisfies OccurrenceRecord);
          return occurrence;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async update(
      scope: OrganizationOperationScope,
      occurrenceId: string,
      input: Parameters<PublicOccurrenceRepository["update"]>[2],
      permissions,
    ) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(occurrenceId);
      return runWrite(async (manager) => {
        const repository = manager.getRepository<OccurrenceRecord>(
          occurrenceEntityName,
        );
        await requireActiveOffering(
          manager,
          ownerOrganizationId,
          input.serviceOfferingId,
          input.scopeNodeId,
          true,
        );
        const current = await lockCurrent(manager, ownerOrganizationId, id);
        await requireAuthority(manager, scope, [current.scopeNodeId, input.scopeNodeId], permissions);
        const reservedQuantity = input.capacityState === "UNLIMITED" ? null
          : current.capacityState === "FINITE" ? current.reservedQuantity
          : await manager.getRepository<BookingRecord>(bookingEntityName).sum("partySize", {
              organizationId: ownerOrganizationId,
              occurrenceId: id,
              status: In(["HOLD", "PENDING", "CONFIRMED"]),
            }) ?? 0;
        const updated = createOccurrence({
          ...input,
          organizationId: ownerOrganizationId,
          occurrenceId: id,
          state: current.state,
          reservedQuantity,
        });
        await repository.update({
          organizationId: ownerOrganizationId,
          occurrenceId: id,
        }, {
          serviceOfferingId: updated.serviceOfferingId,
          scopeNodeId: updated.scopeNodeId,
          startAt: new Date(updated.startInstant),
          endAt: new Date(updated.endInstant),
          timeZone: updated.timeZone,
          capacityState: updated.capacityState,
          capacity: updated.capacity,
          ...(current.capacityState === updated.capacityState ? {} : { reservedQuantity }),
        });
        return updated;
      });
    },
    async deactivate(scope: OrganizationOperationScope, occurrenceId: string, permissions) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(occurrenceId);
      return runWrite(async (manager) => {
        const repository = manager.getRepository<OccurrenceRecord>(
          occurrenceEntityName,
        );
        const current = await lockCurrent(manager, ownerOrganizationId, id);
        await requireAuthority(manager, scope, [current.scopeNodeId], permissions);
        await repository.update({
          organizationId: ownerOrganizationId,
          occurrenceId: id,
        }, { state: "CLOSED" });
        return occurrenceFromRecord({ ...current, state: "CLOSED" });
      });
    },
  });
}

export function createTypeOrmPublicBookingQueryRepository(
  dataSource: DataSource,
): PublicBookingQueryRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const exact = (left: string, right: string) => exactIdentityComparison(dataSource, left, right);
  return Object.freeze<PublicBookingQueryRepository>({
    async list(scope: OrganizationOperationScope, query: PublicCursorQuery, permissions) {
      const ownerOrganizationId = organizationId(scope);
      const validatedQuery = createPublicCursorQuery(query);
      const cursor = cursorIdentifier(validatedQuery);
      const principal = scope.principal;
      if (principal.kind !== "principal") {
        return page([], validatedQuery.limit, (item: Booking) => item.bookingId);
      }
      const isolation = dataSource.options.type === "better-sqlite3" ? undefined : "REPEATABLE READ";
      return runInTransaction(dataSource, async (manager) => {
        const membership = await manager.getRepository(membershipEntityName)
          .createQueryBuilder("membership")
          .innerJoin(organizationEntityName, "organization",
            `${exact("organization.organizationId", "membership.organizationId")} AND organization.state = 'ACTIVE'`)
          .innerJoin(principalEntityName, "principal", exact("principal.principalId", "membership.principalId"))
          .where(exact("membership.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .andWhere(exact("membership.principalId", ":principalId"), { principalId: principal.principalId })
          .orderBy("membership.membershipId", "ASC")
          .getOne();
        const roles = membership?.state === "ACTIVE" && Array.isArray(membership.roles) ? membership.roles : [];
        const livePermissions = membership?.state === "ACTIVE" && Array.isArray(membership.permissionIds)
          ? membership.permissionIds : [];
        const builder = manager.getRepository<BookingRecord>(
          bookingEntityName,
        ).createQueryBuilder("booking")
          .where(exact("booking.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .orderBy("booking.bookingId", "ASC")
          .take(validatedQuery.limit + 1);
        if (cursor !== null) {
          builder.andWhere("booking.bookingId > :cursor", { cursor });
        }
        const visible: string[] = [];
        if (permissions.own && livePermissions.includes("reserbase.booking.read")) {
          const participant = jsonArrayIncludes(builder, "booking.participantIds", "participant", principal.principalId);
          visible.push(`${exact("booking.createdByPrincipalId", ":principalId")} OR ${participant}`);
          builder.setParameter("principalId", principal.principalId);
        }
        const managed = permissions.managed && livePermissions.includes("reserbase.booking.manage");
        if (managed) {
          const currentScope = builder.subQuery().select("1").from(scopeNodeEntityName, "currentScope")
            .where(exact("currentScope.organizationId", "booking.organizationId"))
            .andWhere(exact("currentScope.scopeNodeId", "booking.scopeNodeId"))
            .getQuery();
          const assignmentQuery = (organizationColumn: string) => builder.subQuery().select("1")
            .from(membershipScopeAssignmentEntityName, "assignment")
            .innerJoin(scopeAncestryEntityName, "ancestry",
              `${exact("ancestry.organizationId", "assignment.organizationId")} AND ${exact("ancestry.ancestorScopeNodeId", "assignment.scopeNodeId")}`)
            .innerJoin(scopeNodeEntityName, "ancestor",
              `${exact("ancestor.organizationId", "ancestry.organizationId")} AND ${exact("ancestor.scopeNodeId", "ancestry.ancestorScopeNodeId")}`)
            .innerJoin(scopeNodeEntityName, "descendant",
              `${exact("descendant.organizationId", "ancestry.organizationId")} AND ${exact("descendant.scopeNodeId", "ancestry.descendantScopeNodeId")}`)
            .where(exact("assignment.organizationId", organizationColumn))
            .andWhere(exact("assignment.membershipId", ":membershipId"));
          const assigned = assignmentQuery("resource.organizationId")
            .leftJoin(resourceScopeAssignmentEntityName, "resourceScope",
              `${exact("resourceScope.organizationId", "resource.organizationId")} AND ${exact("resourceScope.resourceId", "resource.resourceId")}`)
            .andWhere(`(${exact("ancestry.descendantScopeNodeId", "resource.primaryScopeNodeId")} OR ${exact("ancestry.descendantScopeNodeId", "resourceScope.scopeNodeId")})`)
            .getQuery();
          const allocationQuery = () => builder.subQuery().select("1")
            .from(bookingAllocationEntityName, "allocation")
            .leftJoin(resourceEntityName, "resource",
              `${exact("resource.organizationId", "allocation.organizationId")} AND ${exact("resource.resourceId", "allocation.targetId")}`)
            .where(exact("allocation.organizationId", "booking.organizationId"))
            .andWhere(exact("allocation.bookingId", "booking.bookingId"))
            .andWhere("allocation.targetKind = 'RESOURCE'");
          if (roles.includes("ORG_ADMIN")) {
            const unresolvedResource = allocationQuery().andWhere("resource.resourceId IS NULL").getQuery();
            visible.push(`EXISTS ${currentScope} AND NOT EXISTS ${unresolvedResource}`);
          } else if (roles.includes("MANAGER")) {
            const scopes = assignmentQuery("booking.organizationId")
              .andWhere(exact("ancestry.descendantScopeNodeId", "booking.scopeNodeId")).getQuery();
            const denied = allocationQuery().andWhere(`NOT EXISTS ${assigned}`).getQuery();
            visible.push(`EXISTS ${scopes} AND NOT EXISTS ${denied}`);
          }
          if (roles.includes("EMPLOYEE")) {
            const any = allocationQuery().getQuery();
            const denied = allocationQuery()
              .andWhere(`(resource.ownerPrincipalId IS NULL OR NOT (${exact("resource.ownerPrincipalId", ":principalId")})) AND NOT EXISTS ${assigned}`)
              .getQuery();
            visible.push(`EXISTS ${any} AND NOT EXISTS ${denied}`);
          }
          builder.setParameters({
            membershipId: membership?.membershipId, principalId: principal.principalId,
          });
        }
        if (visible.length === 0) return page([], validatedQuery.limit, (item: Booking) => item.bookingId);
        builder.andWhere(`(${visible.join(" OR ")})`);
        const rows = await builder.getMany();
        const bookings = await Promise.all(
          rows.map((row) => bookingFromRecord(manager, row)),
        );
        return page(bookings, validatedQuery.limit, (item) => item.bookingId);
      }, isolation);
    },
    async findById(scope: OrganizationOperationScope, bookingId: string) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(bookingId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await dataSource.manager.getRepository<BookingRecord>(
          bookingEntityName,
        ).createQueryBuilder("booking")
          .where(exact("booking.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .andWhere(exact("booking.bookingId", ":bookingId"), { bookingId: id }).getOne();
        return row === null ? null : bookingFromRecord(dataSource.manager, row);
      });
    },
    async findSeriesById(
      scope: OrganizationOperationScope,
      bookingSeriesId: string,
    ) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(bookingSeriesId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await dataSource.manager.getRepository<BookingSeriesRecord>(
          bookingSeriesEntityName,
        ).createQueryBuilder("series")
          .where(exact("series.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .andWhere(exact("series.bookingSeriesId", ":bookingSeriesId"), { bookingSeriesId: id }).getOne();
        return row === null ? null : seriesFromRecord(row);
      });
    },
  });
}

export function createTypeOrmPublicWaitlistQueryRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): PublicWaitlistQueryRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const exact = (left: string, right: string) => exactIdentityComparison(dataSource, left, right);
  return Object.freeze<PublicWaitlistQueryRepository>({
    async findById(
      scope: OrganizationOperationScope,
      waitlistEntryId: string,
    ) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(waitlistEntryId);
      const find = async (manager: EntityManager) => {
        const row = await manager.getRepository<WaitlistEntryRecord>(
          waitlistEntryEntityName,
        ).createQueryBuilder("entry")
          .where(exact("entry.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .andWhere(exact("entry.waitlistEntryId", ":waitlistEntryId"), { waitlistEntryId: id }).getOne();
        return row === null ? null : waitlistFromRecord(row);
      };
      return suppliedManager === undefined
        ? runDatabaseOperation(dataSource, () => find(dataSource.manager))
        : find(requireActiveTransactionManager(dataSource, suppliedManager));
    },
    async listManaged(
      scope: OrganizationOperationScope,
      query: PublicCursorQuery,
    ) {
      const ownerOrganizationId = organizationId(scope);
      const validatedQuery = createPublicCursorQuery(query);
      const cursor = cursorIdentifier(validatedQuery);
      return runDatabaseOperation(dataSource, async () => {
        const builder = dataSource.manager.getRepository<WaitlistEntryRecord>(
          waitlistEntryEntityName,
        ).createQueryBuilder("entry")
          .where(exact("entry.organizationId", ":organizationId"), { organizationId: ownerOrganizationId })
          .orderBy("entry.waitlistEntryId", "ASC")
          .take(validatedQuery.limit + 1);
        builder.andWhere(withinManagerSubtree(builder, scope, "entry.organizationId", "entry.scopeNodeId"));
        if (cursor !== null) {
          builder.andWhere("entry.waitlistEntryId > :cursor", { cursor });
        }
        const rows = await builder.getMany();
        return page(rows.map(waitlistFromRecord), validatedQuery.limit, (item) => (
          item.waitlistEntryId
        ));
      });
    },
  });
}

export function createTypeOrmPublicReservationRepositories(
  dataSource: DataSource,
): TypeOrmPublicReservationRepositories {
  return Object.freeze({
    schedules: createTypeOrmPublicScheduleAvailabilityRepository(dataSource),
    occurrences: createTypeOrmPublicOccurrenceRepository(dataSource),
    bookings: createTypeOrmPublicBookingQueryRepository(dataSource),
    waitlist: createTypeOrmPublicWaitlistQueryRepository(dataSource),
  });
}
