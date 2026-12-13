import {
  cancelBooking,
  createInventoryAllocationInputs,
  createInventoryGuardKeys,
  createWeeklyBookingSeriesForwardSplitMetadata,
  inventoryCapacityConflict,
  maximumInventoryGuardKeysPerRequest,
  requireCreatedBookingSeriesPlan,
  requireIdentifier,
  requireTrustedOrganizationId,
  requireUtcInstant,
  startBooking,
  type BookingSeriesCreatePersistenceInput,
  type BookingSeriesForwardSplitPersistenceInput,
  type BookingSeriesOccurrenceOverridePersistenceInput,
  type BookingSeriesPersistenceResult,
  type BookingSeriesReplacementInput,
  type BookingSeriesRepository,
  type BookingSeriesWholeEditPersistenceInput,
  type Booking,
  type InventoryAllocationInput,
  type InventoryGuardKey,
  type TrustedOrganizationContext,
  type WeeklyBookingSeriesRule,
} from "@reserbase/core";
import {
  In,
  type DataSource,
  type EntityManager,
  type ObjectLiteral,
} from "typeorm";

import {
  bookingOccurrenceOverrideEntityName,
  type BookingOccurrenceOverrideRecord,
} from "../entities/booking-occurrence-override.js";
import {
  bookingSeriesEntityName,
  type BookingSeriesRecord,
} from "../entities/booking-series.js";
import {
  bookingEntityName,
  type BookingRecord,
} from "../entities/booking.js";
import { inventoryGuardEntityName } from "../entities/inventory-guard.js";
import {
  occurrenceEntityName,
  type OccurrenceRecord,
} from "../entities/occurrence.js";
import { offeringAssignmentPolicyEntityName } from "../entities/offering-assignment-policy.js";
import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import { resourcePoolEntityName } from "../entities/resource-pool.js";
import { resourceRequirementEligibilityEntityName } from "../entities/resource-requirement-eligibility.js";
import { resourceRequirementEntityName } from "../entities/resource-requirement.js";
import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import { resourceEntityName } from "../entities/resource.js";
import { scheduleExceptionEntityName } from "../entities/schedule-exception.js";
import { scheduleRuleEntityName } from "../entities/schedule-rule.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import { waitlistEntryEntityName } from "../entities/waitlist-entry.js";
import {
  createTypeOrmBookingTransitionRepository,
} from "./booking-transition-repository.js";
import { readDatabaseTime } from "./database-time.js";
import { exactIdentityComparison } from "./exact-identity.js";
import { lockMysqlInventoryGuards } from "./mysql-inventory-guards.js";
import {
  lockAndCheckAllocationCapacity,
  planConfiguredResourceAllocations,
  preflightConfiguredResourceAllocations,
  type ConfiguredAllocationPreflight,
} from "./resource-allocation.js";
import { tenantRecordNotFound } from "./repository-errors.js";
import { requireReservationPersistenceInstants } from "./reservation-persistence-instants.js";
import {
  requireActiveTransactionManager,
  runInventoryInTransaction,
} from "./transaction.js";

type TypeOrmOccurrenceOverrideInput = Omit<BookingSeriesOccurrenceOverridePersistenceInput, "replacement"> & {
  readonly replacement: BookingSeriesReplacementInput | null
    | ((booking: Booking) => Promise<BookingSeriesReplacementInput>);
};

type TypeOrmWholeEditInput = Omit<BookingSeriesWholeEditPersistenceInput, "replacements"> & {
  readonly replacements: readonly BookingSeriesReplacementInput[]
    | ((bookings: readonly Booking[]) => Promise<readonly BookingSeriesReplacementInput[]>);
};

export interface TypeOrmBookingSeriesRepository extends BookingSeriesRepository {
  recordOccurrenceOverride(
    context: TrustedOrganizationContext,
    input: TypeOrmOccurrenceOverrideInput,
  ): Promise<BookingSeriesPersistenceResult>;
  editWhole(
    context: TrustedOrganizationContext,
    input: TypeOrmWholeEditInput,
  ): Promise<BookingSeriesPersistenceResult>;
}

export type TypeOrmBookingSeriesRepositoryOptions = Readonly<{
  deriveResourceTimeZones?: boolean;
  recordInventoryChange?(before: readonly Booking[], after: readonly Booking[]): Promise<void>;
  prepareReplacements?(
    bookings: readonly Booking[],
  ): Promise<readonly (Readonly<{
    externalIdentifiers: Readonly<Record<string, string>>;
    persist(bookingId: string): Promise<void>;
  }> | undefined)[]>;
  createPreflights?: readonly Readonly<{
    bookingId: string;
    preflight: ConfiguredAllocationPreflight;
  }>[];
}>;

export async function prepareTypeOrmBookingSeriesCreate(
  dataSource: DataSource,
  suppliedManager: EntityManager,
  organizationId: string,
  bookings: readonly BookingSeriesCreatePersistenceInput["bookings"][number][],
  options: Readonly<{ deriveResourceTimeZones?: boolean }> = {},
): Promise<TypeOrmBookingSeriesRepositoryOptions> {
  const manager = requireActiveTransactionManager(dataSource, suppliedManager);
  for (const booking of bookings) {
    if (booking.organizationId !== organizationId) {
      throw tenantRecordNotFound();
    }
  }
  const ordered = [...bookings].sort((left, right) => {
    const leftKey = `${left.recurrenceId ?? ""}\u0000${left.bookingId}`;
    const rightKey = `${right.recurrenceId ?? ""}\u0000${right.bookingId}`;
    return compareCodeUnits(leftKey, rightKey);
  });
  const createPreflights = [];
  for (const booking of ordered) {
    requireReservationPersistenceInstants(booking);
    createPreflights.push(Object.freeze({
      bookingId: booking.bookingId,
      preflight: await preflightConfiguredResourceAllocations(
        manager,
        organizationId,
        booking.serviceOfferingId,
        booking.scopeNodeId,
        booking.allocations,
        booking.startInstant,
        booking.endInstant,
        booking.timeZone,
        booking.occurrenceId !== null,
        options.deriveResourceTimeZones,
      ),
    }));
  }
  return Object.freeze({
    ...options,
    createPreflights: Object.freeze(createPreflights),
  });
}

function actor(context: TrustedOrganizationContext) {
  const organizationId = requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw tenantRecordNotFound();
  }
  return Object.freeze({
    organizationId,
    principalId: requireIdentifier(context.principal.principalId),
  });
}

function locksRows(manager: EntityManager) {
  return manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
}

function recurrenceIdentifier(value: unknown) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > 255
  ) {
    throw new TypeError(
      "Recurrence identifier must contain 1 through 255 characters.",
    );
  }
  return value;
}

function compareCodeUnits(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function storedExclusions(value: string) {
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed)) {
    throw new TypeError("Stored booking series exclusions are invalid.");
  }
  const exclusions = parsed.map(recurrenceIdentifier);
  if (new Set(exclusions).size !== exclusions.length) {
    throw new TypeError("Stored booking series exclusions are invalid.");
  }
  return exclusions;
}

function splitSeriesMetadata(
  record: BookingSeriesRecord,
  selectedRecurrenceId: string,
  knownRecurrenceIds: readonly string[],
) {
  const exclusions = storedExclusions(record.exclusions);
  const metadata = createWeeklyBookingSeriesForwardSplitMetadata({
    exclusionRecurrenceIds: exclusions,
    firstLocalDate: record.firstLocalDate,
    knownRecurrenceIds,
    rule: JSON.parse(record.recurrenceRule) as WeeklyBookingSeriesRule,
    selectedRecurrenceId,
  });
  return Object.freeze({
    forwardExclusions: JSON.stringify(metadata.forwardExclusions),
    forwardFirstLocalDate: metadata.forwardFirstLocalDate,
    forwardRule: JSON.stringify(metadata.forwardRule),
    originalExclusions: JSON.stringify(metadata.originalExclusions),
    originalRule: JSON.stringify(metadata.originalRule),
  });
}

function positiveSafeInteger(value: unknown, label: string) {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value <= 0
  ) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value;
}

async function lockOffering(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
) {
  const query = manager.getRepository(serviceOfferingEntityName)
    .createQueryBuilder("offering")
    .where({ organizationId, serviceOfferingId });
  if (locksRows(manager)) {
    query.setLock("pessimistic_read");
  }
  const offering = await query.getOne();
  if (offering === null || offering.state !== "ACTIVE") {
    throw tenantRecordNotFound();
  }
}

async function lockOccurrenceKeys(
  manager: EntityManager,
  organizationId: string,
  occurrenceIds: readonly string[],
) {
  const occurrences = new Map<string, OccurrenceRecord>();
  for (const occurrenceId of [...new Set(occurrenceIds)].sort()) {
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
    occurrences.set(occurrenceId, occurrence);
  }
  return occurrences;
}

async function lockGuardKeys(
  manager: EntityManager,
  guards: readonly InventoryGuardKey[],
) {
  if (manager.connection.options.type === "mysql") {
    await lockMysqlInventoryGuards(manager, guards);
    return;
  }
  const repository = manager.getRepository(inventoryGuardEntityName);
  for (const guard of guards) {
    await repository.createQueryBuilder().insert().values(guard)
      .orIgnore().execute();
    if (locksRows(manager)) {
      await repository.createQueryBuilder("guard")
        .setLock("pessimistic_write")
        .where(guard)
        .getOneOrFail();
    }
  }
}

type AllocationFingerprint = Readonly<{
  requirements?: readonly Readonly<{
    resourceRequirementId: string;
    targetKind: "RESOURCE" | "RESOURCE_POOL";
    targetId: string;
    eligibleResourceIds: readonly string[];
  }>[];
  pools?: readonly Readonly<{ resourcePoolId: string }>[];
  resources?: readonly Readonly<{ resourceId: string }>[];
}>;

function allocationFingerprint(preflight: ConfiguredAllocationPreflight) {
  const parsed = JSON.parse(preflight.baseFingerprint) as AllocationFingerprint;
  if (
    typeof parsed !== "object"
    || parsed === null
    || !Array.isArray(parsed.requirements)
    || !Array.isArray(parsed.pools)
    || !Array.isArray(parsed.resources)
  ) {
    throw new TypeError("Configured allocation preflight is invalid.");
  }
  return parsed;
}

async function lockQueryRows(
  manager: EntityManager,
  entityName: string,
  alias: string,
  where: Readonly<Record<string, unknown>>,
  order: readonly string[],
) {
  const query = manager.getRepository(entityName)
    .createQueryBuilder(alias)
    .where(where);
  for (const [index, property] of order.entries()) {
    if (index === 0) {
      query.orderBy(`${alias}.${property}`, "ASC");
    } else {
      query.addOrderBy(`${alias}.${property}`, "ASC");
    }
  }
  if (locksRows(manager)) {
    query.setLock("pessimistic_read");
  }
  await query.getMany();
}

async function lockAllocationCatalog(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
  preflights: readonly ConfiguredAllocationPreflight[],
) {
  const fingerprints = preflights.map(allocationFingerprint);
  const requirementIds = [...new Set(fingerprints.flatMap((fingerprint) => (
    fingerprint.requirements?.map(({ resourceRequirementId }) => (
      resourceRequirementId
    )) ?? []
  )))].sort(compareCodeUnits);
  const poolIds = [...new Set(fingerprints.flatMap((fingerprint) => (
    fingerprint.pools?.map(({ resourcePoolId }) => resourcePoolId) ?? []
  )))].sort(compareCodeUnits);
  const resourceIds = [...new Set(fingerprints.flatMap((fingerprint) => (
    fingerprint.resources?.map(({ resourceId }) => resourceId) ?? []
  )))].sort(compareCodeUnits);
  await lockQueryRows(
    manager,
    offeringAssignmentPolicyEntityName,
    "assignmentPolicy",
    { organizationId, serviceOfferingId },
    ["serviceOfferingId"],
  );
  await lockQueryRows(
    manager,
    resourceRequirementEntityName,
    "requirement",
    { organizationId, serviceOfferingId },
    ["resourceRequirementId"],
  );
  if (requirementIds.length > 0) {
    await lockQueryRows(
      manager,
      resourceRequirementEligibilityEntityName,
      "eligibility",
      { organizationId, resourceRequirementId: In(requirementIds) },
      ["resourceRequirementId", "resourceId"],
    );
  }
  if (poolIds.length > 0) {
    await lockQueryRows(
      manager,
      resourcePoolEntityName,
      "pool",
      { organizationId, resourcePoolId: In(poolIds) },
      ["resourcePoolId"],
    );
  }
  if (resourceIds.length > 0) {
    await lockQueryRows(
      manager,
      resourceEntityName,
      "resource",
      { organizationId, resourceId: In(resourceIds) },
      ["resourceId"],
    );
    await lockQueryRows(
      manager,
      resourceScopeAssignmentEntityName,
      "scopeAssignment",
      { organizationId, resourceId: In(resourceIds) },
      ["resourceId", "scopeNodeId"],
    );
  }
  if (poolIds.length > 0 && resourceIds.length > 0) {
    await lockQueryRows(
      manager,
      resourcePoolMembershipEntityName,
      "poolMembership",
      {
        organizationId,
        resourcePoolId: In(poolIds),
        resourceId: In(resourceIds),
      },
      ["resourcePoolId", "resourceId"],
    );
  }
  if (resourceIds.length > 0) {
    await lockQueryRows(
      manager,
      scheduleRuleEntityName,
      "schedule",
      { organizationId, ownerKind: "RESOURCE", ownerId: In(resourceIds) },
      ["ownerId"],
    );
    await lockQueryRows(
      manager,
      scheduleExceptionEntityName,
      "scheduleException",
      { organizationId, ownerKind: "RESOURCE", ownerId: In(resourceIds) },
      ["ownerId", "localDate"],
    );
  }
}

function completeGuardSet(
  organizationId: string,
  allocationGroups: readonly (
    readonly ReturnType<typeof createInventoryAllocationInputs>[number][]
  )[],
  preflights: readonly ConfiguredAllocationPreflight[],
) {
  const byKey = new Map<string, InventoryGuardKey>();
  const addGuard = (guard: InventoryGuardKey) => {
    const key = `${guard.targetKind}\u0000${guard.targetId}\u0000${guard.localDate}`;
    if (byKey.has(key)) {
      return;
    }
    if (byKey.size === maximumInventoryGuardKeysPerRequest) {
      throw new TypeError(
        "Inventory request may create at most 4096 guard keys.",
      );
    }
    byKey.set(key, guard);
  };
  for (const allocations of allocationGroups) {
    for (const guard of createInventoryGuardKeys(
      organizationId,
      allocations,
    )) {
      addGuard(guard);
    }
  }
  for (const { guardKeys } of preflights) {
    for (const guard of guardKeys) {
      addGuard(guard);
    }
  }
  return [...byKey.values()].sort((left, right) => compareCodeUnits(
    `${left.targetKind}\u0000${left.targetId}\u0000${left.localDate}`,
    `${right.targetKind}\u0000${right.targetId}\u0000${right.localDate}`,
  ));
}

function createSeriesInventoryAllocationSet(
  bookings: readonly Readonly<{
    allocations: readonly InventoryAllocationInput[];
  }>[],
) {
  const groups = Object.freeze(bookings.map(({ allocations }) => (
    createInventoryAllocationInputs(allocations)
  )));
  const allocations = Object.freeze(groups.flat());
  const allocationIds = allocations.map(({ bookingAllocationId }) => (
    bookingAllocationId
  ));
  if (new Set(allocationIds).size !== allocationIds.length) {
    throw new TypeError(
      "Booking series allocation identifiers must be distinct.",
    );
  }
  return Object.freeze({ allocations, groups });
}

function requireOccurrencePlans(
  occurrences: ReadonlyMap<string, OccurrenceRecord>,
  bookings: readonly BookingSeriesCreatePersistenceInput["bookings"][number][],
) {
  const quantities = new Map<string, number>();
  for (const booking of bookings) {
    if (booking.occurrenceId === null) {
      continue;
    }
    const occurrence = occurrences.get(booking.occurrenceId);
    if (
      occurrence === undefined
      || occurrence.serviceOfferingId !== booking.serviceOfferingId
      || occurrence.scopeNodeId !== booking.scopeNodeId
      || occurrence.startAt.toISOString() !== booking.startInstant
      || occurrence.endAt.toISOString() !== booking.endInstant
      || occurrence.timeZone !== booking.timeZone
      || occurrence.state !== "PUBLISHED"
    ) {
      throw tenantRecordNotFound();
    }
    quantities.set(
      booking.occurrenceId,
      (quantities.get(booking.occurrenceId) ?? 0) + booking.partySize,
    );
  }
  for (const [occurrenceId, quantity] of quantities) {
    const occurrence = occurrences.get(occurrenceId) as OccurrenceRecord;
    if (
      occurrence.capacityState === "FINITE"
      && (
        occurrence.reservedQuantity === null
        || occurrence.capacity === null
        || occurrence.reservedQuantity + quantity > occurrence.capacity
      )
    ) {
      throw inventoryCapacityConflict();
    }
  }
}

function validateCreateInput(
  context: TrustedOrganizationContext,
  input: BookingSeriesCreatePersistenceInput,
) {
  const identity = actor(context);
  const series = requireCreatedBookingSeriesPlan(input.series);
  if (
    series.organizationId !== identity.organizationId
    || series.createdByPrincipalId !== identity.principalId
    || input.bookings.length !== series.occurrences.length
  ) {
    throw tenantRecordNotFound();
  }
  const occurrenceByRecurrence = new Map(
    series.occurrences.map((occurrence) => [occurrence.recurrenceId, occurrence]),
  );
  const bookingByRecurrence = new Map<string, BookingSeriesCreatePersistenceInput["bookings"][number]>();
  const suppliedRecurrences = new Set<string>();
  for (const booking of input.bookings) {
    if (
      booking.organizationId !== series.organizationId
      || booking.bookingSeriesId !== series.bookingSeriesId
      || booking.serviceOfferingId !== series.serviceOfferingId
      || booking.scopeNodeId !== series.scopeNodeId
      || booking.createdByPrincipalId !== series.createdByPrincipalId
      || booking.recurrenceId === null
    ) {
      throw tenantRecordNotFound();
    }
    const occurrence = occurrenceByRecurrence.get(booking.recurrenceId);
    if (
      occurrence === undefined
      || booking.startInstant !== occurrence.startInstant
      || booking.endInstant !== occurrence.endInstant
      || booking.timeZone !== occurrence.timeZone
      || suppliedRecurrences.has(booking.recurrenceId)
    ) {
      throw new TypeError(
        "Booking series members must match each planned recurrence exactly.",
      );
    }
    suppliedRecurrences.add(booking.recurrenceId);
    bookingByRecurrence.set(booking.recurrenceId, booking);
  }
  const bookings = series.occurrences.map(({ recurrenceId }) => {
    const booking = bookingByRecurrence.get(recurrenceId);
    if (booking === undefined) {
      throw new TypeError(
        "Booking series members must match each planned recurrence exactly.",
      );
    }
    return booking;
  });
  return Object.freeze({ identity, series, bookings: Object.freeze(bookings) });
}

function result(
  bookingSeriesId: string,
  rows: readonly Pick<BookingRecord, "bookingId" | "recurrenceId">[],
): BookingSeriesPersistenceResult {
  return Object.freeze({
    bookingSeriesId,
    bookingIds: Object.freeze(rows.map(({ bookingId }) => bookingId)),
    recurrenceIds: Object.freeze(rows.map(({ recurrenceId }) => {
      if (recurrenceId === null) {
        throw new TypeError("Stored booking series member lacks recurrence identity.");
      }
      return recurrenceId;
    })),
  });
}

function seriesRecord(
  series: ReturnType<typeof requireCreatedBookingSeriesPlan>,
  databaseTime: Date,
): BookingSeriesRecord {
  const first = series.occurrences[0];
  const last = series.occurrences.at(-1);
  if (first === undefined || last === undefined) {
    throw new TypeError("Booking series must contain occurrences.");
  }
  return Object.freeze({
    organizationId: series.organizationId,
    bookingSeriesId: series.bookingSeriesId,
    serviceOfferingId: series.serviceOfferingId,
    scopeNodeId: series.scopeNodeId,
    createdByPrincipalId: series.createdByPrincipalId,
    firstRecurrenceId: first.recurrenceId,
    lastRecurrenceId: last.recurrenceId,
    firstLocalDate: series.firstLocalDate,
    localStartTime: series.localStartTime,
    durationMinutes: series.durationMinutes,
    timeZone: series.timeZone,
    recurrenceRule: JSON.stringify(series.rule),
    limitsSnapshot: JSON.stringify(series.limits),
    exclusions: JSON.stringify(series.exclusions),
    createdAt: databaseTime,
    updatedAt: databaseTime,
  });
}

async function lockSeries(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  bookingSeriesIdValue: unknown,
) {
  const identity = actor(context);
  const bookingSeriesId = requireIdentifier(bookingSeriesIdValue);
  const query = manager.getRepository(bookingSeriesEntityName)
    .createQueryBuilder("series")
    .where(exactIdentityComparison(manager.connection, "series.organizationId", ":organizationId"), {
      organizationId: identity.organizationId,
    })
    .andWhere(exactIdentityComparison(manager.connection, "series.bookingSeriesId", ":bookingSeriesId"), { bookingSeriesId });
  if (locksRows(manager)) {
    query.setLock("pessimistic_write");
  }
  const record = await query.getOne() as BookingSeriesRecord | null;
  if (record === null) {
    throw tenantRecordNotFound();
  }
  return Object.freeze({ identity, record });
}

function bookingResourceIds(bookings: readonly Booking[]) {
  return [...new Set(bookings.flatMap(({ allocations }) => (
    allocations.flatMap(({ targetId, targetKind }) => (
      targetKind === "RESOURCE" ? [targetId] : []
    ))
  )))].sort(compareCodeUnits);
}

async function requireSeriesEditAuthority(
  transitions: ReturnType<typeof createTypeOrmBookingTransitionRepository>,
  context: TrustedOrganizationContext,
  identity: ReturnType<typeof actor>,
  record: BookingSeriesRecord,
  bookings: readonly Booking[],
  additionalResourceIds: readonly string[] = [],
) {
  if (
    identity.principalId === record.createdByPrincipalId
    || (
      bookings.length > 0
      && bookings.every(({ participantIds }) => (
        participantIds.includes(identity.principalId)
      ))
    )
  ) {
    return true;
  }
  if (bookings.length === 0) {
    throw tenantRecordNotFound();
  }
  const affectedResourceIds = [...new Set([
    ...bookingResourceIds(bookings),
    ...additionalResourceIds,
  ])].sort(compareCodeUnits);
  for (const booking of bookings) {
    await transitions.requireManagementAuthority(
      context,
      booking,
      affectedResourceIds,
    );
  }
  return false;
}

function replacementResourceIds(
  replacements: readonly Readonly<{
    allocations: readonly InventoryAllocationInput[];
  }>[],
) {
  return [...new Set(replacements.flatMap(({ allocations }) => (
    allocations.flatMap(({ targetId, targetKind }) => (
      targetKind === "RESOURCE" ? [targetId] : []
    ))
  )))].sort(compareCodeUnits);
}

async function memberRows(
  manager: EntityManager,
  organizationId: string,
  bookingSeriesId: string,
  includeHistory = false,
) {
  const query = manager.getRepository<BookingRecord>(bookingEntityName).createQueryBuilder("booking")
    .where(exactIdentityComparison(manager.connection, "booking.organizationId", ":organizationId"), { organizationId })
    .andWhere(exactIdentityComparison(manager.connection, "booking.bookingSeriesId", ":bookingSeriesId"), { bookingSeriesId })
    .orderBy("booking.recurrenceId", "ASC").addOrderBy("booking.bookingId", "ASC");
  if (!includeHistory) {
    query.andWhere("booking.status IN (:...active)", { active: ["HOLD", "PENDING", "CONFIRMED"] });
  }
  return query.getMany();
}

function seriesOverrides(manager: EntityManager, organizationId: string, bookingSeriesId: string) {
  return manager.getRepository<BookingOccurrenceOverrideRecord>(bookingOccurrenceOverrideEntityName)
    .createQueryBuilder("override")
    .where(exactIdentityComparison(manager.connection, "override.organizationId", ":organizationId"), { organizationId })
    .andWhere(exactIdentityComparison(manager.connection, "override.bookingSeriesId", ":bookingSeriesId"), { bookingSeriesId });
}

function requireSelectedMember(
  rows: readonly BookingRecord[],
  recurrenceIdValue: unknown,
) {
  const recurrenceId = recurrenceIdentifier(recurrenceIdValue);
  const index = rows.findIndex((row) => row.recurrenceId === recurrenceId);
  if (index < 0) {
    throw tenantRecordNotFound();
  }
  return Object.freeze({ index, recurrenceId });
}

function overrideRecord(
  organizationId: string,
  bookingSeriesId: string,
  input: BookingSeriesOccurrenceOverridePersistenceInput,
  databaseTime: Date,
): BookingOccurrenceOverrideRecord {
  const overrideId = requireIdentifier(input.overrideId);
  const recurrenceId = recurrenceIdentifier(input.recurrenceId);
  if (input.replacement === null) {
    return Object.freeze({
      organizationId,
      overrideId,
      bookingSeriesId,
      recurrenceId,
      kind: "EXCLUSION",
      replacementStartAt: null,
      replacementEndAt: null,
      createdAt: databaseTime,
    });
  }
  const startInstant = requireUtcInstant(input.replacement.startInstant);
  const endInstant = requireUtcInstant(input.replacement.endInstant);
  if (startInstant >= endInstant) {
    throw new TypeError("Occurrence override must have a positive range.");
  }
  return Object.freeze({
    organizationId,
    overrideId,
    bookingSeriesId,
    recurrenceId,
    kind: "REPLACEMENT",
    replacementStartAt: new Date(startInstant),
    replacementEndAt: new Date(endInstant),
    createdAt: databaseTime,
  });
}

export function createTypeOrmBookingSeriesRepository(
  dataSource: DataSource,
  suppliedManager: EntityManager,
  options: TypeOrmBookingSeriesRepositoryOptions = {},
): TypeOrmBookingSeriesRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const manager = requireActiveTransactionManager(dataSource, suppliedManager);
  return Object.freeze<TypeOrmBookingSeriesRepository>({
    async create(context, input) {
      const activeManager = requireActiveTransactionManager(dataSource, manager);
      const { identity, series, bookings } = validateCreateInput(context, input);
      for (const booking of bookings) requireReservationPersistenceInstants(booking);
      const preflightByBookingId = new Map(
        (options.createPreflights ?? []).map(({ bookingId, preflight }) => [
          requireIdentifier(bookingId),
          preflight,
        ]),
      );
      if (
        preflightByBookingId.size !== bookings.length
        || (options.createPreflights?.length ?? 0) !== bookings.length
      ) {
        throw new TypeError(
          "Booking series creation requires one allocation preflight per member.",
        );
      }
      const preflights = bookings.map(({ bookingId }) => {
        const preflight = preflightByBookingId.get(bookingId);
        if (preflight === undefined) {
          throw new TypeError(
            "Booking series creation requires one allocation preflight per member.",
          );
        }
        return preflight;
      });
      await lockOffering(
        activeManager,
        identity.organizationId,
        series.serviceOfferingId,
      );
      await lockAllocationCatalog(
        activeManager,
        identity.organizationId,
        series.serviceOfferingId,
        preflights,
      );
      const occurrences = await lockOccurrenceKeys(
        activeManager,
        identity.organizationId,
        bookings.flatMap(({ occurrenceId }) => (
          occurrenceId === null ? [] : [occurrenceId]
        )),
      );
      const allocationSet = createSeriesInventoryAllocationSet(bookings);
      const templateGuardGroups = options.deriveResourceTimeZones
        ? allocationSet.groups.map((group) => createInventoryAllocationInputs(
          group.filter(({ targetKind }) => targetKind !== "RESOURCE"),
        ))
        : allocationSet.groups;
      await lockGuardKeys(
        activeManager,
        completeGuardSet(identity.organizationId, templateGuardGroups, preflights),
      );
      const databaseTime = await readDatabaseTime(activeManager);
      requireOccurrencePlans(occurrences, bookings);
      const plannedBookings = [];
      const transitionBookings = [];
      const priorProposedAllocations: InventoryAllocationInput[] = [];
      for (const [index, booking] of bookings.entries()) {
        const planned = await planConfiguredResourceAllocations(
          activeManager,
          identity.organizationId,
          booking.serviceOfferingId,
          booking.scopeNodeId,
          booking.allocations,
          booking.startInstant,
          booking.endInstant,
          booking.timeZone,
          booking.occurrenceId !== null,
          databaseTime,
          preflights[index] as ConfiguredAllocationPreflight,
          { deriveResourceTimeZones: options.deriveResourceTimeZones, partySize: booking.partySize, priorProposedAllocations },
        );
        priorProposedAllocations.push(...planned.allocations.filter(
          ({ targetKind }) => targetKind === "RESOURCE",
        ));
        plannedBookings.push(Object.freeze({
          ...booking,
          allocations: planned.allocations,
        }));
        const templatesById = new Map(booking.allocations.map((allocation) => [
          allocation.bookingAllocationId,
          allocation,
        ]));
        transitionBookings.push(Object.freeze({
          ...booking,
          allocations: createInventoryAllocationInputs(
            planned.allocations.map((allocation) => {
              const template = templatesById.get(allocation.bookingAllocationId);
              if (template === undefined) {
                throw new TypeError(
                  "Planned resource allocation has no series member template.",
                );
              }
              return Object.freeze({
                ...allocation,
                allocationStartInstant: template.allocationStartInstant,
                allocationEndInstant: template.allocationEndInstant,
                timeZone: template.timeZone,
              });
            }),
          ),
        }));
      }
      const plannedAllocationSet = createSeriesInventoryAllocationSet(
        plannedBookings,
      );
      await lockAndCheckAllocationCapacity(
        activeManager,
        identity.organizationId,
        series.timeZone,
        plannedAllocationSet.allocations,
        [],
        completeGuardSet(
          identity.organizationId,
          plannedAllocationSet.groups,
          preflights,
        ),
      );
      await activeManager.getRepository(bookingSeriesEntityName).insert(
        seriesRecord(series, databaseTime) as unknown as ObjectLiteral,
      );
      const transitions = createTypeOrmBookingTransitionRepository(
        dataSource,
        activeManager,
      );
      const persisted = [];
      for (const booking of transitionBookings) {
        persisted.push(await transitions.apply(
          context,
          startBooking(booking),
          { allowOperationalSelection: true, deriveResourceTimeZones: options.deriveResourceTimeZones },
        ));
      }
      return result(series.bookingSeriesId, persisted);
    },

    async recordOccurrenceOverride(context, input) {
      const activeManager = requireActiveTransactionManager(dataSource, manager);
      const { identity, record } = await lockSeries(
        activeManager,
        context,
        input.bookingSeriesId,
      );
      const rows = await memberRows(
        activeManager,
        identity.organizationId,
        record.bookingSeriesId,
      );
      const selected = requireSelectedMember(rows, input.recurrenceId);
      const selectedRow = rows[selected.index];
      if (selectedRow === undefined) {
        throw tenantRecordNotFound();
      }
      const transitions = createTypeOrmBookingTransitionRepository(
        dataSource,
        activeManager,
      );
      const current = await transitions.findById(context, selectedRow.bookingId, {
        deferInventoryLocks: input.replacement !== null,
      });
      if (current === null) {
        throw tenantRecordNotFound();
      }
      const changedInstant = requireUtcInstant(input.changedInstant);
      const replacement = typeof input.replacement === "function"
        ? await input.replacement(current)
        : input.replacement;
      await requireSeriesEditAuthority(
        transitions,
        context,
        identity,
        record,
        [current],
        replacement === null ? [] : replacementResourceIds([replacement]),
      );
      let persistedReplacement: Booking | null = null;
      if (replacement !== null) {
        const [extension] = await options.prepareReplacements?.([current]) ?? [];
        [persistedReplacement] = await transitions.replaceHistory(
          context,
          [{
            changedInstant,
            currentBookingId: current.bookingId,
            replacement,
            externalIdentifiers: extension?.externalIdentifiers,
          }],
          { deriveResourceTimeZones: options.deriveResourceTimeZones },
        );
        if (persistedReplacement !== null) {
          await extension?.persist(persistedReplacement.bookingId);
        }
      } else {
        await transitions.apply(context, cancelBooking(current, {
          cancelledByPrincipalId: identity.principalId,
          cancelledInstant: changedInstant,
          reason: "Booking series occurrence excluded.",
        }));
      }
      await options.recordInventoryChange?.(
        [current],
        persistedReplacement === null ? [] : [persistedReplacement],
      );
      const overrideRepository = activeManager.getRepository(
        bookingOccurrenceOverrideEntityName,
      );
      const priorOverride = await seriesOverrides(activeManager, identity.organizationId, record.bookingSeriesId)
        .andWhere(exactIdentityComparison(activeManager.connection, "override.recurrenceId", ":recurrenceId"), {
          recurrenceId: selected.recurrenceId,
        }).getOne();
      if (priorOverride !== null) {
        await overrideRepository.delete({ organizationId: identity.organizationId, overrideId: priorOverride.overrideId });
      }
      await overrideRepository.insert(overrideRecord(
        identity.organizationId,
        record.bookingSeriesId,
        {
          ...input,
          replacement: persistedReplacement,
        },
        await readDatabaseTime(activeManager),
      ) as unknown as ObjectLiteral);
      const activeRows = (await memberRows(
        activeManager,
        identity.organizationId,
        record.bookingSeriesId,
      )).filter(({ status }) => (
        status === "HOLD" || status === "PENDING" || status === "CONFIRMED"
      ));
      return result(record.bookingSeriesId, activeRows);
    },

    async splitForward(context, input) {
      const activeManager = requireActiveTransactionManager(dataSource, manager);
      const { identity, record } = await lockSeries(
        activeManager,
        context,
        input.bookingSeriesId,
      );
      const rows = await memberRows(
        activeManager,
        identity.organizationId,
        record.bookingSeriesId,
      );
      const selected = requireSelectedMember(rows, input.recurrenceId);
      const newBookingSeriesId = requireIdentifier(input.newBookingSeriesId);
      if (newBookingSeriesId === record.bookingSeriesId) {
        throw new TypeError("Forward series identifier must be new.");
      }
      const movedRows = rows.slice(selected.index);
      const retainedRows = rows.slice(0, selected.index);
      const transitions = createTypeOrmBookingTransitionRepository(
        dataSource,
        activeManager,
      );
      const currentBookings = [];
      for (const row of rows) {
        const current = await transitions.findById(context, row.bookingId);
        if (current === null) {
          throw tenantRecordNotFound();
        }
        currentBookings.push(current);
      }
      await requireSeriesEditAuthority(
        transitions,
        context,
        identity,
        record,
        currentBookings,
      );
      const databaseTime = await readDatabaseTime(activeManager);
      const overrideRepository = activeManager.getRepository(
        bookingOccurrenceOverrideEntityName,
      );
      const storedOverrides = await seriesOverrides(activeManager, identity.organizationId, record.bookingSeriesId).getMany();
      const historicalRows = await memberRows(activeManager, identity.organizationId, record.bookingSeriesId, true);
      const metadata = splitSeriesMetadata(
        record,
        selected.recurrenceId,
        [...new Set([
          ...historicalRows.flatMap(({ recurrenceId }) => (
            recurrenceId === null ? [] : [recurrenceId]
          )),
          ...storedOverrides.map(({ recurrenceId }) => recurrenceId),
        ])],
      );
      await activeManager.getRepository(bookingSeriesEntityName).insert({
        ...record,
        bookingSeriesId: newBookingSeriesId,
        firstRecurrenceId: selected.recurrenceId,
        lastRecurrenceId: movedRows.at(-1)?.recurrenceId,
        firstLocalDate: metadata.forwardFirstLocalDate,
        recurrenceRule: metadata.forwardRule,
        exclusions: metadata.forwardExclusions,
        createdAt: databaseTime,
        updatedAt: databaseTime,
      } as unknown as ObjectLiteral);
      const movedOverrideIds = storedOverrides.filter(({ recurrenceId }) => (
        compareCodeUnits(recurrenceId, selected.recurrenceId) >= 0
      )).map(({ overrideId }) => overrideId);
      if (movedOverrideIds.length > 0) {
        await overrideRepository.update({
          organizationId: identity.organizationId,
          overrideId: In(movedOverrideIds),
        }, { bookingSeriesId: newBookingSeriesId });
      }
      await activeManager.getRepository(bookingEntityName).update({
        organizationId: identity.organizationId,
        bookingSeriesId: record.bookingSeriesId,
        bookingId: In(movedRows.map(({ bookingId }) => bookingId)),
      }, { bookingSeriesId: newBookingSeriesId });
      const movedRecurrences = new Map<string, string[]>();
      for (const { occurrenceId, recurrenceId } of movedRows) {
        if (occurrenceId === null || recurrenceId === null) continue;
        const recurrences = movedRecurrences.get(occurrenceId) ?? [];
        recurrences.push(recurrenceId);
        movedRecurrences.set(occurrenceId, recurrences);
      }
      const waitlist = activeManager.getRepository(waitlistEntryEntityName);
      for (const [occurrenceId, recurrenceIds] of movedRecurrences) {
        await waitlist.update({
          organizationId: identity.organizationId,
          bookingSeriesId: record.bookingSeriesId,
          occurrenceId,
          recurrenceId: In(recurrenceIds),
          state: "WAITING",
        }, { bookingSeriesId: newBookingSeriesId, updatedAt: databaseTime });
      }
      await activeManager.getRepository(bookingSeriesEntityName).update({
        organizationId: identity.organizationId,
        bookingSeriesId: record.bookingSeriesId,
      }, {
        firstRecurrenceId: retainedRows[0]?.recurrenceId
          ?? selected.recurrenceId,
        lastRecurrenceId: selected.recurrenceId,
        recurrenceRule: metadata.originalRule,
        exclusions: metadata.originalExclusions,
        updatedAt: databaseTime,
      });
      const boundaryInput: BookingSeriesOccurrenceOverridePersistenceInput = {
        bookingSeriesId: record.bookingSeriesId,
        changedInstant: databaseTime.toISOString(),
        overrideId: input.overrideId,
        recurrenceId: selected.recurrenceId,
        replacement: null,
      };
      await activeManager.getRepository(
        bookingOccurrenceOverrideEntityName,
      ).insert(overrideRecord(
        identity.organizationId,
        record.bookingSeriesId,
        boundaryInput,
        databaseTime,
      ) as unknown as ObjectLiteral);
      return result(newBookingSeriesId, movedRows);
    },

    async editWhole(context, input) {
      const activeManager = requireActiveTransactionManager(dataSource, manager);
      const { identity, record } = await lockSeries(
        activeManager,
        context,
        input.bookingSeriesId,
      );
      const durationMinutes = positiveSafeInteger(
        input.durationMinutes,
        "Booking series duration",
      );
      const rows = await memberRows(
        activeManager,
        identity.organizationId,
        record.bookingSeriesId,
      );
      const changedInstant = requireUtcInstant(input.changedInstant);
      const transitions = createTypeOrmBookingTransitionRepository(
        dataSource,
        activeManager,
      );
      const currentBookings = [];
      for (const row of rows) {
        const current = await transitions.findById(context, row.bookingId, {
          deferInventoryLocks: true,
        });
        if (current === null) {
          throw tenantRecordNotFound();
        }
        currentBookings.push(current);
      }
      const replacements = typeof input.replacements === "function"
        ? await input.replacements(currentBookings)
        : input.replacements;
      if (!Array.isArray(replacements) || replacements.length !== rows.length) {
        throw new TypeError("Whole-series edits require one replacement per active recurrence.");
      }
      for (const replacement of replacements) {
        const replacementDuration = (
          new Date(replacement.endInstant).getTime()
          - new Date(replacement.startInstant).getTime()
        ) / 60_000;
        if (replacementDuration !== durationMinutes) {
          throw new TypeError(
            "Whole-series replacement duration must match the series duration.",
          );
        }
      }
      let authorityBookings = currentBookings;
      if (authorityBookings.length === 0) {
        const historicalRows = await memberRows(activeManager, identity.organizationId, record.bookingSeriesId, true);
        const historicalBookings = [];
        for (const row of historicalRows) {
          const historical = await transitions.findById(
            context,
            row.bookingId,
          );
          if (historical === null) {
            throw tenantRecordNotFound();
          }
          historicalBookings.push(historical);
        }
        authorityBookings = historicalBookings;
      }
      await requireSeriesEditAuthority(
        transitions,
        context,
        identity,
        record,
        authorityBookings,
        replacementResourceIds(replacements),
      );
      const extensions = currentBookings.length === 0
        ? undefined
        : await options.prepareReplacements?.(currentBookings);
      const persisted = currentBookings.length === 0
        ? Object.freeze([])
        : await transitions.replaceHistory(
            context,
            currentBookings.map((current, index) => ({
              changedInstant,
              currentBookingId: current.bookingId,
              replacement: replacements[index]!,
              externalIdentifiers: extensions?.[index]?.externalIdentifiers,
            })),
            { deriveResourceTimeZones: options.deriveResourceTimeZones },
          );
      for (const [index, replacement] of replacements.entries()) {
        await extensions?.[index]?.persist(replacement.bookingId);
      }
      await options.recordInventoryChange?.(currentBookings, persisted);
      const update = await activeManager.getRepository(bookingSeriesEntityName)
        .update({
          organizationId: identity.organizationId,
          bookingSeriesId: record.bookingSeriesId,
        }, {
          durationMinutes,
          updatedAt: await readDatabaseTime(activeManager),
        });
      if (update.affected !== 1) {
        throw tenantRecordNotFound();
      }
      return result(record.bookingSeriesId, persisted);
    },
  });
}

export function runTypeOrmBookingSeriesTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return runInventoryInTransaction(dataSource, operation);
}
