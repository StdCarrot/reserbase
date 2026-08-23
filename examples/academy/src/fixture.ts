import {
  calculateScheduleAvailability,
  createBookingLifecyclePolicySnapshot,
  createFixedOccurrenceWaitlistTarget,
  createInventoryAllocationInputs,
  createInventoryGuardKeys,
  createSchedule,
  createScheduleOwnerReference,
  createWaitlistEntry,
  createWeeklyBookingSeriesPlan,
  requireOrganizationContext,
  type BookingSeriesPlan,
  type BookingStartInput,
  type InventoryAllocationInput,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
  type WaitlistEntry,
} from "@reserbase/core";
import {
  createBookingSeriesService,
  createBookingService,
} from "@reserbase/server";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  createTypeOrmWaitlistRepository,
} from "@reserbase/typeorm";
import { DataSource, In } from "typeorm";

const organizationId = "organization-a";
const otherOrganizationId = "organization-b";
const scopeNodeId = "academy";
const customerId = "customer";
const classroomId = "classroom";
const instructorId = "instructor";
const mathOfferingId = "math-offering";
const createdInstant = "2026-07-16T00:00:00.000Z";

function futureMonday() {
  const value = new Date();
  value.setUTCHours(0, 0, 0, 0);
  const daysUntilMonday = (8 - value.getUTCDay()) % 7 || 7;
  value.setUTCDate(value.getUTCDate() + daysUntilMonday + 7);
  return value;
}

function dateAfterWeeks(base: Date, weeks: number) {
  const value = new Date(base);
  value.setUTCDate(value.getUTCDate() + weeks * 7);
  return value;
}

function localDate(value: Date) {
  return value.toISOString().slice(0, 10);
}

const firstEvidenceDate = futureMonday();
const evidenceWeekOffsets = [0, 1, 2, 3, 4, 5, 8, 9, 10] as const;
export const academyEvidenceDates = Object.freeze({
  localDates: Object.freeze(evidenceWeekOffsets.map((weeks) => (
    localDate(dateAfterWeeks(firstEvidenceDate, weeks))
  ))),
  occurrenceStarts: Object.freeze(evidenceWeekOffsets.map((weeks) => (
    `${localDate(dateAfterWeeks(firstEvidenceDate, weeks))}T10:00:00.000Z`
  ))),
});

type Subject = "math" | "science";

type SeriesFragmentCounts = Readonly<{
  allocations: number;
  bookings: number;
  series: number;
}>;

type PersistedAllocationEvidence = Readonly<{
  allocationEndInstant: string;
  allocationStartInstant: string;
  targetId: string;
}>;

type PersistedBookingEvidence = Readonly<{
  allocations: readonly PersistedAllocationEvidence[];
  bookingId: string;
  endInstant: string;
  occurrenceId: string;
  startInstant: string;
}>;

type SeriesEditEvidence = Readonly<{
  forwardSplit: Readonly<{
    members: readonly Readonly<{
      bookingId: string;
      recurrenceId: string;
    }>[];
    stableRecurrenceIds: boolean;
  }>;
  occurrenceReplacement: PersistedBookingEvidence & Readonly<{
    overrideKind: string;
  }>;
  wholeEdit: Readonly<{
    durationMinutes: number;
    replacements: readonly PersistedBookingEvidence[];
  }>;
}>;

export interface AcademyFixture {
  readonly evidenceSurface: "ENGINE_EVIDENCE";
  readonly evidenceLimitations: readonly string[];
  close(): Promise<void>;
  competeSeries(): Promise<Readonly<{
    canonicalResourceTargets: readonly string[];
    committed: SeriesFragmentCounts;
    results: PromiseSettledResult<StoredIdempotencyOutcome>[];
  }>>;
  createConflictingSeries(bookingSeriesId: string): Promise<StoredIdempotencyOutcome>;
  createWeeklySeries(bookingSeriesId: string): Promise<Readonly<{
    allocationCount: number;
    bookingCount: number;
    persistedRecurrenceIds: readonly string[];
    recurrenceIds: readonly string[];
  }>>;
  editSeriesEvidence(): Promise<SeriesEditEvidence>;
  enrollOne(
    subject: Subject,
    occurrenceId: string,
    bookingId: string,
  ): Promise<Readonly<{
    occurrenceId: string;
    serviceOfferingId: string;
    status: string;
  }>>;
  enrollOtherOrganization(occurrenceId: string): Promise<never>;
  fillClass(occurrenceId: string): Promise<void>;
  joinClassWaitlist(entryId: string, quantity: number): Promise<WaitlistEntry>;
  scheduleExceptionEvidence(): Promise<Readonly<{
    closedStarts: readonly string[];
    existingBookingRecurrenceId: string;
    existingBookingStart: string;
    existingOccurrenceStart: string;
    movedStarts: readonly string[];
  }>>;
  seriesFragments(bookingSeriesId: string): Promise<SeriesFragmentCounts>;
  seriesRetryEvidence(): Promise<Readonly<{
    allocations: number;
    attempts: number;
    bookings: number;
    series: number;
  }>>;
}

function context(
  activeOrganizationId = organizationId,
): TrustedOrganizationContext {
  return requireOrganizationContext(Object.freeze({
    principal: Object.freeze({ kind: "principal" as const, principalId: customerId }),
    organizationId: activeOrganizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `academy-${activeOrganizationId}`,
  }));
}

function classSchedule() {
  return createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1],
      intervals: [{ startTime: "10:00", endTime: "11:00" }],
    }],
    exceptions: [],
    startIncrementMinutes: 60,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

function exceptionSchedule() {
  return createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1],
      intervals: [{ startTime: "10:00", endTime: "11:00" }],
    }],
    exceptions: [
      { localDate: academyEvidenceDates.localDates[0]!, intervals: [] },
      {
        localDate: academyEvidenceDates.localDates[1]!,
        intervals: [{ startTime: "13:00", endTime: "14:00" }],
      },
    ],
    startIncrementMinutes: 60,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

function policy() {
  return createBookingLifecyclePolicySnapshot({
    approvalRequirementId: null,
    paymentRequirementId: null,
    paymentTiming: null,
    assignmentRequirementIds: [],
    cancellationCutoffMinutes: null,
    reschedulingCutoffMinutes: null,
  });
}

function offeringId(subject: Subject) {
  return `${subject}-offering`;
}

function occurrenceStart(index: number) {
  return academyEvidenceDates.occurrenceStarts[index - 1]!;
}

function addMinutes(instant: string, minutes: number) {
  return new Date(new Date(instant).getTime() + minutes * 60_000).toISOString();
}

function plan(
  bookingSeriesId: string,
  firstLocalDate = academyEvidenceDates.localDates[0]!,
) {
  return createWeeklyBookingSeriesPlan({
    organizationId,
    bookingSeriesId,
    serviceOfferingId: mathOfferingId,
    scopeNodeId,
    createdByPrincipalId: customerId,
    firstLocalDate,
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    rule: {
      frequency: "WEEKLY",
      intervalWeeks: 1,
      byWeekday: [1],
      boundary: { kind: "COUNT", count: 3 },
    },
  });
}

function allocations(
  bookingId: string,
  startInstant: string,
  endInstant: string,
  reversed = false,
) {
  const targets = reversed
    ? [instructorId, classroomId]
    : [classroomId, instructorId];
  return createInventoryAllocationInputs(targets.map((targetId) => ({
    bookingAllocationId: `${bookingId}-${targetId}`,
    resourceRequirementId: null,
    targetKind: "RESOURCE" as const,
    targetId,
    quantity: 1,
    allocationStartInstant: startInstant,
    allocationEndInstant: endInstant,
    timeZone: "UTC",
  })));
}

function seriesBooking(
  series: BookingSeriesPlan,
  index: number,
  targetOccurrenceId: string,
  reversed = false,
): BookingStartInput {
  const occurrence = series.occurrences[index]!;
  const bookingId = `${series.bookingSeriesId}-booking-${index + 1}`;
  return {
    organizationId,
    bookingId,
    serviceOfferingId: mathOfferingId,
    scopeNodeId,
    createdByPrincipalId: customerId,
    occurrenceId: targetOccurrenceId,
    bookingSeriesId: series.bookingSeriesId,
    recurrenceId: occurrence.recurrenceId,
    startInstant: occurrence.startInstant,
    endInstant: occurrence.endInstant,
    timeZone: "UTC",
    partySize: 1,
    participantIds: [customerId],
    policySnapshot: policy(),
    priceSnapshot: { amountMinor: 2_000, currency: "USD" },
    unmetRequirements: [],
    holdExpiresInstant: null,
    externalIdentifiers: {},
    metadata: {},
    createdInstant,
    allocations: allocations(
      bookingId,
      occurrence.startInstant,
      occurrence.endInstant,
      reversed,
    ),
  };
}

function createInput(
  series: BookingSeriesPlan,
  occurrenceIds: readonly string[],
  reversed = false,
) {
  return {
    auditEntryId: `audit-${series.bookingSeriesId}`,
    idempotencyKey: `create-${series.bookingSeriesId}`,
    series,
    bookings: occurrenceIds.map((occurrenceId, index) => (
      seriesBooking(series, index, occurrenceId, reversed)
    )),
  } as const;
}

function replacement(
  series: BookingSeriesPlan,
  index: number,
  bookingId: string,
  targetOccurrenceId: string,
  startInstant: string,
  durationMinutes = 60,
) {
  const endInstant = addMinutes(startInstant, durationMinutes);
  return Object.freeze({
    bookingId,
    occurrenceId: targetOccurrenceId,
    startInstant,
    endInstant,
    timeZone: "UTC",
    allocations: allocations(bookingId, startInstant, endInstant),
  });
}

async function runFromBarrier<T>(operations: readonly (() => Promise<T>)[]) {
  let release: (() => void) | undefined;
  let ready = 0;
  let markReady: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const allReady = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const attempts = operations.map(async (operation) => {
    ready += 1;
    if (ready === operations.length) {
      markReady?.();
    }
    await gate;
    return operation();
  });
  await allReady;
  release?.();
  return Promise.allSettled(attempts);
}

export async function createAcademyFixture(): Promise<AcademyFixture> {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "academy_",
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: false,
  });
  await dataSource.initialize();
  await dataSource.runMigrations();

  const customer = context();
  const otherCustomer = context(otherOrganizationId);
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId,
    displayName: "Academy",
    state: "ACTIVE",
  });
  await tenancy.systemOrganizations.insert({
    organizationId: otherOrganizationId,
    displayName: "Other Academy",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: customerId,
    kind: "principal",
  });
  for (const activeContext of [customer, otherCustomer]) {
    await tenancy.scopeHierarchy.createScope(activeContext, {
      scopeNodeId,
      kind: "LOCATION",
      displayName: "Academy",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await tenancy.memberships.insert(activeContext, {
      membershipId: "customer-membership",
      principalId: customerId,
      roles: ["CUSTOMER"],
      assignedScopeNodeIds: [],
      permissionIds: [],
      state: "ACTIVE",
    });
  }
  for (const subject of ["math", "science"] as const) {
    await tenancy.services.insert(customer, {
      serviceId: `${subject}-subject`,
      displayName: subject,
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(customer, {
      serviceOfferingId: offeringId(subject),
      serviceId: `${subject}-subject`,
      scopeNodeId,
      displayName: `${subject} class`,
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
  }
  await tenancy.services.insert(otherCustomer, {
    serviceId: "other-subject",
    displayName: "Other subject",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(otherCustomer, {
    serviceOfferingId: "other-offering",
    serviceId: "other-subject",
    scopeNodeId,
    displayName: "Other class",
    inventoryMode: "FIXED_OCCURRENCE",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: null,
    state: "ACTIVE",
  });
  for (const resourceId of [classroomId, instructorId]) {
    await tenancy.resources.insert(customer, {
      resourceId,
      primaryScopeNodeId: scopeNodeId,
      additionalScopeNodeIds: [],
      displayName: resourceId,
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
  }

  const occurrenceRows = Array.from({ length: 9 }, (_, index) => {
    const occurrenceId = `math-occurrence-${index + 1}`;
    const startInstant = occurrenceStart(index + 1);
    const durationMinutes = index === 4 || index === 5 ? 45 : 60;
    return {
      organizationId,
      occurrenceId,
      serviceOfferingId: mathOfferingId,
      scopeNodeId,
      startAt: new Date(startInstant),
      endAt: new Date(addMinutes(startInstant, durationMinutes)),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 2,
      reservedQuantity: 0,
    };
  });
  await dataSource.getRepository("ReserbaseOccurrence").insert([
    ...occurrenceRows,
    {
      organizationId,
      occurrenceId: "science-occurrence-1",
      serviceOfferingId: offeringId("science"),
      scopeNodeId,
      startAt: new Date(occurrenceStart(1)),
      endAt: new Date(addMinutes(occurrenceStart(1), 60)),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 2,
      reservedQuantity: 0,
    },
    {
      organizationId: otherOrganizationId,
      occurrenceId: "other-occurrence",
      serviceOfferingId: "other-offering",
      scopeNodeId,
      startAt: new Date(occurrenceStart(1)),
      endAt: new Date(addMinutes(occurrenceStart(1), 60)),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 2,
      reservedQuantity: 0,
    },
  ]);
  const schedules = createTypeOrmScheduleRepository(dataSource);
  for (const resourceId of [classroomId, instructorId]) {
    await schedules.replace(
      customer,
      createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
      classSchedule(),
    );
  }
  for (const subject of ["math", "science"] as const) {
    await schedules.replace(
      customer,
      createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: offeringId(subject),
      }),
      classSchedule(),
    );
  }

  const bookingService = createBookingService({ dataSource });
  const seriesService = createBookingSeriesService({ dataSource });

  function standaloneBooking(
    subject: Subject,
    targetOccurrenceId: string,
    bookingId: string,
    quantity = 1,
  ): BookingStartInput {
    return {
      organizationId,
      bookingId,
      serviceOfferingId: offeringId(subject),
      scopeNodeId,
      createdByPrincipalId: customerId,
      occurrenceId: targetOccurrenceId,
      bookingSeriesId: null,
      recurrenceId: null,
      startInstant: occurrenceStart(1),
      endInstant: addMinutes(occurrenceStart(1), 60),
      timeZone: "UTC",
      partySize: quantity,
      participantIds: [customerId],
      policySnapshot: policy(),
      priceSnapshot: { amountMinor: 2_000, currency: "USD" },
      unmetRequirements: [],
      holdExpiresInstant: null,
      externalIdentifiers: {},
      metadata: {},
      createdInstant,
      allocations: [],
    };
  }

  async function seriesFragments(bookingSeriesId: string) {
    const bookings = await dataSource.getRepository("ReserbaseBooking")
      .findBy({ organizationId, bookingSeriesId });
    const bookingIds = bookings.map(({ bookingId }) => String(bookingId));
    const allocationCount = bookingIds.length === 0
      ? 0
      : await dataSource.getRepository("ReserbaseBookingAllocation").countBy({
          organizationId,
          bookingId: In(bookingIds),
        });
    return Object.freeze({
      allocations: allocationCount,
      bookings: bookings.length,
      series: await dataSource.getRepository("ReserbaseBookingSeries").countBy({
        organizationId,
        bookingSeriesId,
      }),
    });
  }

  async function createWeekly(bookingSeriesId: string) {
    const series = plan(bookingSeriesId);
    const outcome = await seriesService.create(
      customer,
      createInput(series, [
        "math-occurrence-1",
        "math-occurrence-2",
        "math-occurrence-3",
      ]),
    );
    return { outcome, series } as const;
  }

  return Object.freeze<AcademyFixture>({
    evidenceSurface: "ENGINE_EVIDENCE",
    evidenceLimitations: Object.freeze([
      "Browser, payment, outbox, and protocol surfaces are not Stage 2 evidence",
      "Waitlist promotion remains Stage 5 evidence",
      "Calendar protocol behavior remains Stage 4 evidence",
      "The three-dialect contention matrix remains M2-T12 evidence",
    ]),
    async close() {
      if (dataSource.isInitialized) {
        await dataSource.destroy();
      }
    },
    async competeSeries() {
      const left = plan("contention-left");
      const right = plan("contention-right");
      const results = await runFromBarrier([
        () => seriesService.create(customer, createInput(left, [
          "math-occurrence-1",
          "math-occurrence-2",
          "math-occurrence-3",
        ], true)),
        () => seriesService.create(customer, createInput(right, [
          "math-occurrence-1",
          "math-occurrence-2",
          "math-occurrence-3",
        ], false)),
      ]);
      const fragments = await Promise.all([
        seriesFragments(left.bookingSeriesId),
        seriesFragments(right.bookingSeriesId),
      ]);
      const sampleAllocations = createInput(left, [
        "math-occurrence-1",
        "math-occurrence-2",
        "math-occurrence-3",
      ], true).bookings[0]!.allocations;
      return Object.freeze({
        canonicalResourceTargets: Object.freeze([
          ...new Set(createInventoryGuardKeys(
            organizationId,
            sampleAllocations,
          ).map(({ targetId }) => targetId)),
        ]),
        committed: Object.freeze({
          allocations: fragments.reduce((sum, value) => sum + value.allocations, 0),
          bookings: fragments.reduce((sum, value) => sum + value.bookings, 0),
          series: fragments.reduce((sum, value) => sum + value.series, 0),
        }),
        results,
      });
    },
    async createConflictingSeries(bookingSeriesId) {
      return (await createWeekly(bookingSeriesId)).outcome;
    },
    async createWeeklySeries(bookingSeriesId) {
      const { series } = await createWeekly(bookingSeriesId);
      const fragments = await seriesFragments(bookingSeriesId);
      const rows = await dataSource.getRepository("ReserbaseBooking")
        .find({ where: { organizationId, bookingSeriesId }, order: { startAt: "ASC" } });
      return Object.freeze({
        allocationCount: fragments.allocations,
        bookingCount: fragments.bookings,
        persistedRecurrenceIds: Object.freeze(rows.map(({ recurrenceId }) => (
          String(recurrenceId)
        ))),
        recurrenceIds: Object.freeze(series.occurrences.map(({ recurrenceId }) => (
          recurrenceId
        ))),
      });
    },
    async editSeriesEvidence() {
      const series = plan("editable-series");
      await seriesService.create(customer, createInput(series, [
        "math-occurrence-1",
        "math-occurrence-2",
        "math-occurrence-3",
      ]));
      const secondRecurrenceId = series.occurrences[1]!.recurrenceId;
      await seriesService.editOccurrence(customer, {
        auditEntryId: "audit-edit-occurrence",
        bookingSeriesId: series.bookingSeriesId,
        changedInstant: "2026-07-16T01:00:00.000Z",
        idempotencyKey: "edit-occurrence",
        occurrenceAuditEntryId: "audit-edit-occurrence-override",
        overrideId: "edit-occurrence-override",
        recurrenceId: secondRecurrenceId,
        replacement: replacement(
          series,
          1,
          "editable-series-occurrence-replacement",
          "math-occurrence-4",
          occurrenceStart(4),
        ),
      });
      await seriesService.editForward(customer, {
        auditEntryId: "audit-edit-forward",
        bookingSeriesId: series.bookingSeriesId,
        idempotencyKey: "edit-forward",
        newBookingSeriesId: "editable-series-forward",
        occurrenceAuditEntryId: "audit-edit-forward-override",
        overrideId: "edit-forward-override",
        recurrenceId: secondRecurrenceId,
      });
      const forwardMembers = await dataSource.getRepository("ReserbaseBooking")
        .find({
          where: {
            organizationId,
            bookingSeriesId: "editable-series-forward",
            status: "CONFIRMED",
          },
          order: { startAt: "ASC" },
        });
      await seriesService.editWhole(customer, {
        auditEntryId: "audit-edit-whole",
        bookingSeriesId: "editable-series-forward",
        changedInstant: "2026-07-16T02:00:00.000Z",
        durationMinutes: 45,
        idempotencyKey: "edit-whole",
        replacements: [
          replacement(
            series,
            1,
            "editable-series-whole-1",
            "math-occurrence-5",
            occurrenceStart(5),
            45,
          ),
          replacement(
            series,
            2,
            "editable-series-whole-2",
            "math-occurrence-6",
            occurrenceStart(6),
            45,
          ),
        ],
      });
      const override = await dataSource.getRepository(
        "ReserbaseBookingOccurrenceOverride",
      ).findOneByOrFail({
        organizationId,
        overrideId: "edit-occurrence-override",
      });
      const forward = await dataSource.getRepository("ReserbaseBookingSeries")
        .findOneByOrFail({
          organizationId,
          bookingSeriesId: "editable-series-forward",
        });
      const persistedBookingEvidence = async (
        bookingId: string,
      ): Promise<PersistedBookingEvidence> => {
        const booking = await dataSource.getRepository("ReserbaseBooking")
          .findOneByOrFail({ organizationId, bookingId });
        const persistedAllocations = await dataSource.getRepository(
          "ReserbaseBookingAllocation",
        ).find({
          where: { organizationId, bookingId },
          order: { targetId: "ASC" },
        });
        return Object.freeze({
          allocations: Object.freeze(persistedAllocations.map((allocation) => (
            Object.freeze({
              allocationEndInstant: allocation.allocationEndAt.toISOString(),
              allocationStartInstant: allocation.allocationStartAt.toISOString(),
              targetId: String(allocation.targetId),
            })
          ))),
          bookingId: String(booking.bookingId),
          endInstant: booking.endAt.toISOString(),
          occurrenceId: String(booking.occurrenceId),
          startInstant: booking.startAt.toISOString(),
        });
      };
      const expectedRecurrenceIds = series.occurrences.slice(1)
        .map(({ recurrenceId }) => recurrenceId).sort();
      const persistedForwardMembers = Object.freeze(forwardMembers.map((member) => (
        Object.freeze({
          bookingId: String(member.bookingId),
          recurrenceId: String(member.recurrenceId),
        })
      )).sort((left, right) => (
        left.recurrenceId < right.recurrenceId
          ? -1
          : left.recurrenceId > right.recurrenceId
            ? 1
            : 0
      )));
      const wholeReplacements = await Promise.all([
        persistedBookingEvidence("editable-series-whole-1"),
        persistedBookingEvidence("editable-series-whole-2"),
      ]);
      return Object.freeze({
        forwardSplit: Object.freeze({
          members: persistedForwardMembers,
          stableRecurrenceIds: persistedForwardMembers
            .map(({ recurrenceId }) => recurrenceId).sort()
            .every((value, index) => value === expectedRecurrenceIds[index]),
        }),
        occurrenceReplacement: Object.freeze({
          ...(await persistedBookingEvidence(
            "editable-series-occurrence-replacement",
          )),
          overrideKind: String(override.kind),
        }),
        wholeEdit: Object.freeze({
          durationMinutes: Number(forward.durationMinutes),
          replacements: Object.freeze(wholeReplacements),
        }),
      });
    },
    async enrollOne(subject, targetOccurrenceId, bookingId) {
      const result = await bookingService.create(customer, {
        auditEntryId: `audit-${bookingId}`,
        booking: standaloneBooking(subject, targetOccurrenceId, bookingId),
        idempotencyKey: `create-${bookingId}`,
      });
      const row = await dataSource.getRepository("ReserbaseBooking")
        .findOneByOrFail({ organizationId, bookingId });
      return Object.freeze({
        occurrenceId: String(row.occurrenceId),
        serviceOfferingId: String(row.serviceOfferingId),
        status: String((result.payload as Readonly<Record<string, unknown>>).status),
      });
    },
    async enrollOtherOrganization(targetOccurrenceId): Promise<never> {
      await bookingService.create(customer, {
        auditEntryId: "audit-other-organization",
        booking: {
          ...standaloneBooking("math", targetOccurrenceId, "other-organization"),
          serviceOfferingId: "other-offering",
        },
        idempotencyKey: "create-other-organization",
      });
      throw new TypeError("Cross-organization enrollment unexpectedly succeeded.");
    },
    async fillClass(targetOccurrenceId) {
      await bookingService.create(customer, {
        auditEntryId: "audit-fill-class",
        booking: standaloneBooking("math", targetOccurrenceId, "fill-class", 2),
        idempotencyKey: "fill-class",
      });
    },
    async joinClassWaitlist(entryId, quantity) {
      const entry = createWaitlistEntry({
        organizationId,
        waitlistEntryId: entryId,
        createdByPrincipalId: customerId,
        target: createFixedOccurrenceWaitlistTarget({
          kind: "FIXED_OCCURRENCE",
          serviceOfferingId: mathOfferingId,
          scopeNodeId,
          occurrenceId: "math-occurrence-1",
          bookingSeriesId: null,
          recurrenceId: null,
          capacityState: "FINITE",
        }),
        quantity,
        promotionPolicy: "FIFO_HOLD",
        state: "WAITING",
        eligibility: { status: "ELIGIBLE" },
        offerExpiresAt: null,
        promotionClaim: null,
        createdAt: "2026-07-16T00:10:00.000Z",
        updatedAt: "2026-07-16T00:10:00.000Z",
      });
      const waitlist = createTypeOrmWaitlistRepository(dataSource);
      await waitlist.insert(customer, entry);
      return (await waitlist.findById(customer, entryId))!;
    },
    async scheduleExceptionEvidence() {
      const series = plan("exception-active-series");
      await seriesService.create(customer, createInput(series, [
        "math-occurrence-1",
        "math-occurrence-2",
        "math-occurrence-3",
      ]));
      const replacementSchedule = exceptionSchedule();
      await schedules.replace(
        customer,
        createScheduleOwnerReference({ kind: "OFFERING", ownerId: mathOfferingId }),
        replacementSchedule,
      );
      const closed = calculateScheduleAvailability({
        schedule: replacementSchedule,
        startLocalDate: academyEvidenceDates.localDates[0]!,
        endLocalDate: academyEvidenceDates.localDates[0]!,
        durationMinutes: 60,
        nowInstant: createdInstant,
      });
      const moved = calculateScheduleAvailability({
        schedule: replacementSchedule,
        startLocalDate: academyEvidenceDates.localDates[1]!,
        endLocalDate: academyEvidenceDates.localDates[1]!,
        durationMinutes: 60,
        nowInstant: createdInstant,
      });
      const existingBooking = await dataSource.getRepository("ReserbaseBooking")
        .findOneByOrFail({
          organizationId,
          bookingId: "exception-active-series-booking-2",
        });
      const existingOccurrence = await dataSource.getRepository("ReserbaseOccurrence")
        .findOneByOrFail({ organizationId, occurrenceId: "math-occurrence-2" });
      return Object.freeze({
        closedStarts: Object.freeze(closed.map(({ startInstant }) => startInstant)),
        existingBookingRecurrenceId: String(existingBooking.recurrenceId),
        existingBookingStart: existingBooking.startAt.toISOString(),
        existingOccurrenceStart: existingOccurrence.startAt.toISOString(),
        movedStarts: Object.freeze(moved.map(({ startInstant }) => startInstant)),
      });
    },
    seriesFragments,
    async seriesRetryEvidence() {
      let attempts = 0;
      const retryService = createBookingSeriesService({
        dataSource,
        retryOptions: { delay: async () => undefined, random: () => 0 },
        async transactionProbe() {
          attempts += 1;
          if (attempts < 3) {
            throw Object.assign(new Error("database is busy"), {
              code: "SQLITE_BUSY",
            });
          }
        },
      });
      const series = plan(
        "retry-series",
        academyEvidenceDates.localDates[6]!,
      );
      await retryService.create(customer, createInput(series, [
        "math-occurrence-7",
        "math-occurrence-8",
        "math-occurrence-9",
      ]));
      return Object.freeze({
        ...(await seriesFragments(series.bookingSeriesId)),
        attempts,
      });
    },
  });
}
