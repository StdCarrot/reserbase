import { applyInviteOnlyOfferingAudience } from "./offering-invitations.js";
import {
  calculateScheduleAvailability,
  createBooking,
  createBookingLifecyclePolicySnapshot,
  createFixedOccurrenceWaitlistTarget,
  createOccurrence,
  createOnDemandWaitlistTarget,
  createPublicCursorQuery,
  createPublicPage,
  createSchedule,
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
  type Schedule,
  type ScheduleOwnerReference,
  type WaitlistEntry,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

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
import { resourceEntityName } from "../entities/resource.js";
import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import { occurrenceEntityName, type OccurrenceRecord } from "../entities/occurrence.js";
import {
  scheduleExceptionEntityName,
  type ScheduleExceptionRecord,
} from "../entities/schedule-exception.js";
import {
  scheduleRuleEntityName,
  type ScheduleRuleRecord,
} from "../entities/schedule-rule.js";
import {
  serviceOfferingEntityName,
  type ServiceOfferingRecord,
} from "../entities/service-offering.js";
import {
  waitlistEntryEntityName,
  type WaitlistEntryRecord,
} from "../entities/waitlist-entry.js";
import { readDatabaseTime } from "./database-time.js";
import { readFixedOccurrenceAvailability } from "./fixed-occurrence-availability.js";
import { filterConfiguredAvailability } from "./resource-allocation.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { runDatabaseOperation, runInTransaction } from "./transaction.js";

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

function scheduleFromRecords(
  record: ScheduleRuleRecord,
  exceptions: readonly ScheduleExceptionRecord[],
): Schedule {
  return createSchedule({
    timeZone: record.timeZone,
    rules: parseArray(record.rules, "Stored schedule rules") as never,
    exceptions: exceptions.map((exception) => ({
      localDate: exception.localDate,
      intervals: parseArray(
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

async function findSchedule(
  manager: EntityManager,
  ownerOrganizationId: string,
  owner: ScheduleOwnerReference,
) {
  const where = {
    organizationId: ownerOrganizationId,
    ownerKind: owner.kind,
    ownerId: owner.ownerId,
  };
  const row = await manager.getRepository<ScheduleRuleRecord>(
    scheduleRuleEntityName,
  ).findOneBy(where);
  if (row === null) {
    return null;
  }
  const exceptions = await manager.getRepository<ScheduleExceptionRecord>(
    scheduleExceptionEntityName,
  ).find({ where, order: { localDate: "ASC" } });
  return scheduleFromRecords(row, exceptions);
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
  const allocations = await manager.getRepository<BookingAllocationRecord>(
    bookingAllocationEntityName,
  ).find({
    where: {
      organizationId: record.organizationId,
      bookingId: record.bookingId,
    },
    order: { bookingAllocationId: "ASC" },
  });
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
) {
  const offering = await manager.getRepository(serviceOfferingEntityName)
    .findOneBy({ organizationId: ownerOrganizationId, serviceOfferingId }) as
      ServiceOfferingRecord | null;
  if (
    offering === null
    || offering.state !== "ACTIVE"
    || (scopeNodeId !== undefined && offering.scopeNodeId !== scopeNodeId)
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
      return runDatabaseOperation(
        dataSource,
        () => findSchedule(dataSource.manager, ownerOrganizationId, owner),
      );
    },
    async readAvailability(
      scope: OrganizationOperationScope,
      input: Parameters<PublicScheduleAvailabilityRepository["readAvailability"]>[1],
    ) {
      const ownerOrganizationId = organizationId(scope);
      const isolation = dataSource.options.type === "postgres"
        || dataSource.options.type === "mysql"
        ? "REPEATABLE READ"
        : undefined;
      return runInTransaction(dataSource, async (manager) => {
        const offering = await requireActiveOffering(
          manager,
          ownerOrganizationId,
          requireIdentifier(input.serviceOfferingId),
        );
        if (offering.visibility === "INVITE_ONLY" && !await applyInviteOnlyOfferingAudience(
          manager.getRepository<ServiceOfferingRecord>(serviceOfferingEntityName)
            .createQueryBuilder("offering")
            .where({ organizationId: ownerOrganizationId, serviceOfferingId: offering.serviceOfferingId }),
          "offering",
          scope.principal.kind === "principal" ? scope.principal.principalId : null,
        ).getExists()) {
          throw tenantRecordNotFound();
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
      }, isolation);
    },
  });
}

export function createTypeOrmPublicOccurrenceRepository(
  dataSource: DataSource,
): PublicOccurrenceRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return Object.freeze<PublicOccurrenceRepository>({
    async list(scope: OrganizationOperationScope, query: PublicCursorQuery) {
      const ownerOrganizationId = organizationId(scope);
      const validatedQuery = createPublicCursorQuery(query);
      const cursor = cursorIdentifier(validatedQuery);
      return runDatabaseOperation(dataSource, async () => {
        const builder = dataSource.manager.getRepository<OccurrenceRecord>(
          occurrenceEntityName,
        ).createQueryBuilder("occurrence")
          .where({ organizationId: ownerOrganizationId })
          .orderBy("occurrence.occurrenceId", "ASC")
          .take(validatedQuery.limit + 1);
        if (cursor !== null) {
          builder.andWhere("occurrence.occurrenceId > :cursor", { cursor });
        }
        const rows = await builder.getMany();
        return page(rows.map(occurrenceFromRecord), validatedQuery.limit, (item) => (
          item.occurrenceId
        ));
      });
    },
    async findById(scope: OrganizationOperationScope, occurrenceId: string) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(occurrenceId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await dataSource.manager.getRepository<OccurrenceRecord>(
          occurrenceEntityName,
        ).findOneBy({ organizationId: ownerOrganizationId, occurrenceId: id });
        return row === null ? null : occurrenceFromRecord(row);
      });
    },
    async insert(
      scope: OrganizationOperationScope,
      input: Parameters<PublicOccurrenceRepository["insert"]>[1],
    ) {
      const ownerOrganizationId = organizationId(scope);
      const occurrence = createOccurrence({
        ...input,
        organizationId: ownerOrganizationId,
        state: "PUBLISHED",
        reservedQuantity: input.capacityState === "FINITE" ? 0 : null,
      });
      try {
        return await runInTransaction(dataSource, async (manager) => {
          await requireActiveOffering(
            manager,
            ownerOrganizationId,
            occurrence.serviceOfferingId,
            occurrence.scopeNodeId,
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
    ) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(occurrenceId);
      return runInTransaction(dataSource, async (manager) => {
        const repository = manager.getRepository<OccurrenceRecord>(
          occurrenceEntityName,
        );
        const current = await repository.findOneBy({
          organizationId: ownerOrganizationId,
          occurrenceId: id,
        });
        if (current === null) {
          throw tenantRecordNotFound();
        }
        await requireActiveOffering(
          manager,
          ownerOrganizationId,
          input.serviceOfferingId,
          input.scopeNodeId,
        );
        const updated = createOccurrence({
          ...input,
          organizationId: ownerOrganizationId,
          occurrenceId: id,
          state: current.state,
          reservedQuantity: input.capacityState === "FINITE"
            ? current.reservedQuantity ?? 0
            : null,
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
          reservedQuantity: updated.reservedQuantity,
        });
        return updated;
      });
    },
    async deactivate(scope: OrganizationOperationScope, occurrenceId: string) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(occurrenceId);
      return runInTransaction(dataSource, async (manager) => {
        const repository = manager.getRepository<OccurrenceRecord>(
          occurrenceEntityName,
        );
        const current = await repository.findOneBy({
          organizationId: ownerOrganizationId,
          occurrenceId: id,
        });
        if (current === null) {
          throw tenantRecordNotFound();
        }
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
            "organization.organizationId = membership.organizationId AND organization.state = :active")
          .where({
            organizationId: ownerOrganizationId, principalId: principal.principalId, state: "ACTIVE",
          })
          .setParameter("active", "ACTIVE")
          .getOne();
        const roles = Array.isArray(membership?.roles) ? membership.roles : [];
        const livePermissions = Array.isArray(membership?.permissionIds) ? membership.permissionIds : [];
        const builder = manager.getRepository<BookingRecord>(
          bookingEntityName,
        ).createQueryBuilder("booking")
          .where({ organizationId: ownerOrganizationId })
          .orderBy("booking.bookingId", "ASC")
          .take(validatedQuery.limit + 1);
        if (cursor !== null) {
          builder.andWhere("booking.bookingId > :cursor", { cursor });
        }
        const visible: string[] = [];
        if (permissions.own && livePermissions.includes("reserbase.booking.read")) {
          const participant = dataSource.options.type === "postgres"
            ? "CAST(booking.participantIds AS jsonb) @> CAST(:participant AS jsonb)"
            : dataSource.options.type === "mysql"
              ? "JSON_CONTAINS(booking.participantIds, :participant)"
              : "EXISTS (SELECT 1 FROM json_each(booking.participantIds) WHERE value = :principalId)";
          visible.push(`booking.createdByPrincipalId = :principalId OR ${participant}`);
          builder.setParameters({
            principalId: principal.principalId, participant: JSON.stringify([principal.principalId]),
          });
        }
        const managed = permissions.managed && livePermissions.includes("reserbase.booking.manage");
        if (managed && roles.includes("MANAGER")) {
          const scopes = builder.subQuery().select("1")
            .from(membershipScopeAssignmentEntityName, "assignment")
            .innerJoin(scopeAncestryEntityName, "ancestry",
              "ancestry.organizationId = assignment.organizationId AND ancestry.ancestorScopeNodeId = assignment.scopeNodeId")
            .where("assignment.organizationId = booking.organizationId")
            .andWhere("assignment.membershipId = :membershipId")
            .andWhere("ancestry.descendantScopeNodeId = booking.scopeNodeId")
            .getQuery();
          visible.push(`EXISTS ${scopes}`);
          builder.setParameter("membershipId", membership?.membershipId);
        }
        if (managed && roles.includes("EMPLOYEE")) {
          const assigned = builder.subQuery().select("1")
            .from(membershipScopeAssignmentEntityName, "assignment")
            .innerJoin(scopeAncestryEntityName, "ancestry",
              "ancestry.organizationId = assignment.organizationId AND ancestry.ancestorScopeNodeId = assignment.scopeNodeId")
            .leftJoin(resourceScopeAssignmentEntityName, "resourceScope",
              "resourceScope.organizationId = resource.organizationId AND resourceScope.resourceId = resource.resourceId")
            .where("assignment.organizationId = resource.organizationId")
            .andWhere("assignment.membershipId = :membershipId")
            .andWhere("(ancestry.descendantScopeNodeId = resource.primaryScopeNodeId OR ancestry.descendantScopeNodeId = resourceScope.scopeNodeId)")
            .getQuery();
          const allocated = builder.subQuery().select("1")
            .from(bookingAllocationEntityName, "allocation")
            .innerJoin(resourceEntityName, "resource",
              "resource.organizationId = allocation.organizationId AND resource.resourceId = allocation.targetId")
            .where("allocation.organizationId = booking.organizationId")
            .andWhere("allocation.bookingId = booking.bookingId")
            .andWhere("allocation.targetKind = :resourceKind")
            .andWhere(`(resource.ownerPrincipalId = :principalId OR EXISTS ${assigned})`)
            .getQuery();
          visible.push(`EXISTS ${allocated}`);
          builder.setParameters({
            membershipId: membership?.membershipId, principalId: principal.principalId, resourceKind: "RESOURCE",
          });
        }
        if (!managed || !roles.includes("ORG_ADMIN")) {
          if (visible.length === 0) return page([], validatedQuery.limit, (item: Booking) => item.bookingId);
          builder.andWhere(`(${visible.join(" OR ")})`);
        }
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
        ).findOneBy({ organizationId: ownerOrganizationId, bookingId: id });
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
        ).findOneBy({
          organizationId: ownerOrganizationId,
          bookingSeriesId: id,
        });
        return row === null ? null : seriesFromRecord(row);
      });
    },
  });
}

export function createTypeOrmPublicWaitlistQueryRepository(
  dataSource: DataSource,
): PublicWaitlistQueryRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return Object.freeze<PublicWaitlistQueryRepository>({
    async findById(
      scope: OrganizationOperationScope,
      waitlistEntryId: string,
    ) {
      const ownerOrganizationId = organizationId(scope);
      const id = requireIdentifier(waitlistEntryId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await dataSource.manager.getRepository<WaitlistEntryRecord>(
          waitlistEntryEntityName,
        ).findOneBy({
          organizationId: ownerOrganizationId,
          waitlistEntryId: id,
        });
        return row === null ? null : waitlistFromRecord(row);
      });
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
          .where({ organizationId: ownerOrganizationId })
          .orderBy("entry.waitlistEntryId", "ASC")
          .take(validatedQuery.limit + 1);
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
