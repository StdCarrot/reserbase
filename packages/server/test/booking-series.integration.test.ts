import * as core from "@reserbase/core";
import { createDatabaseFixture, type DatabaseFixture } from "@reserbase/testing";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource, In } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as server from "../src/index.js";

type SeriesPlan = Readonly<{
  bookingSeriesId: string;
  organizationId: string;
  serviceOfferingId: string;
  scopeNodeId: string;
  createdByPrincipalId: string;
  durationMinutes: number;
  exclusions: readonly string[];
  firstLocalDate: string;
  limits: Readonly<{ maxMonths: number; maxOccurrences: number }>;
  localStartTime: string;
  rule: core.WeeklyBookingSeriesRule;
  timeZone: string;
  occurrences: readonly Readonly<{
    recurrenceId: string;
    startInstant: string;
    endInstant: string;
  }>[];
}>;

type SeriesReplacement = Readonly<{
  bookingId: string;
  occurrenceId: string | null;
  startInstant: string;
  endInstant: string;
  timeZone: string;
  allocations: readonly core.InventoryAllocationInput[];
}>;

type SeriesService = Readonly<{
  createPublic(
    context: core.TrustedOrganizationContext,
    input: unknown,
  ): Promise<core.StoredIdempotencyOutcome>;
  editOccurrencePublic(
    context: core.TrustedOrganizationContext,
    input: unknown,
  ): Promise<core.StoredIdempotencyOutcome>;
  create(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    idempotencyKey: string;
    series: SeriesPlan;
    bookings: readonly core.BookingStartInput[];
  }>): Promise<core.StoredIdempotencyOutcome>;
  editOccurrence(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    bookingSeriesId: string;
    changedInstant: string;
    idempotencyKey: string;
    occurrenceAuditEntryId: string;
    overrideId: string;
    recurrenceId: string;
    replacement: SeriesReplacement | null;
  }>): Promise<core.StoredIdempotencyOutcome>;
  editForward(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    bookingSeriesId: string;
    idempotencyKey: string;
    newBookingSeriesId: string;
    occurrenceAuditEntryId: string;
    overrideId: string;
    recurrenceId: string;
  }>): Promise<core.StoredIdempotencyOutcome>;
  editWhole(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    bookingSeriesId: string;
    changedInstant: string;
    durationMinutes: number;
    idempotencyKey: string;
    replacements: readonly SeriesReplacement[];
  }>): Promise<core.StoredIdempotencyOutcome>;
}>;

const openDataSources = new Set<DataSource>();
const openDatabaseFixtures = new Set<DatabaseFixture>();

afterEach(async () => {
  try {
    for (const dataSource of openDataSources) {
      if (dataSource.isInitialized) {
        await dataSource.destroy();
      }
    }
  } finally {
    openDataSources.clear();
    for (const fixture of openDatabaseFixtures) await fixture.dispose();
    openDatabaseFixtures.clear();
  }
});

function context(
  principalId = "customer",
  organizationId = "organization-a",
) {
  return core.requireOrganizationContext(Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId,
    }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: "request-series",
  }));
}

function schedule(bookingHorizonMinutes = 525_600) {
  return core.createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "00:00", endTime: "23:59" }],
    }],
    exceptions: [],
    startIncrementMinutes: 1,
    duration: {
      kind: "RANGE",
      minimumMinutes: 15,
      maximumMinutes: 120,
      incrementMinutes: 15,
    },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes,
  });
}

function automaticResourceSchedule() {
  return core.createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "00:00", endTime: "23:59" }],
    }],
    exceptions: [],
    startIncrementMinutes: 1,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 720,
    cleanupBufferMinutes: 720,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

function policy() {
  return core.createBookingLifecyclePolicySnapshot({
    approvalRequirementId: null,
    paymentRequirementId: null,
    paymentTiming: null,
    assignmentRequirementIds: [],
    cancellationCutoffMinutes: null,
    reschedulingCutoffMinutes: null,
  });
}

function createPlan(
  bookingSeriesId: string,
  count = 3,
  firstLocalDate = "2026-07-20",
): SeriesPlan {
  const factory = (core as unknown as Record<string, unknown>)
    .createWeeklyBookingSeriesPlan;
  if (typeof factory !== "function") {
    throw new TypeError("createWeeklyBookingSeriesPlan export is missing.");
  }
  return (factory as (input: unknown) => SeriesPlan)({
    organizationId: "organization-a",
    bookingSeriesId,
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    createdByPrincipalId: "customer",
    firstLocalDate,
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    rule: {
      frequency: "WEEKLY",
      intervalWeeks: 1,
      byWeekday: [1],
      boundary: { kind: "COUNT", count },
    },
  });
}

function createMaximumPlan(bookingSeriesId: string): SeriesPlan {
  const factory = (core as unknown as Record<string, unknown>)
    .createWeeklyBookingSeriesPlan as (input: unknown) => SeriesPlan;
  return factory({
    organizationId: "organization-a",
    bookingSeriesId,
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    createdByPrincipalId: "customer",
    firstLocalDate: "2026-07-20",
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    rule: {
      frequency: "WEEKLY",
      intervalWeeks: 1,
      byWeekday: [1],
      boundary: { kind: "COUNT", count: 366 },
    },
    limits: { maxOccurrences: 366, maxMonths: 120 },
  });
}

function createPlanWithExclusions(bookingSeriesId: string) {
  const base = createPlan(bookingSeriesId, 5);
  const exclusions = [
    base.occurrences[1]!.recurrenceId,
    base.occurrences[3]!.recurrenceId,
  ];
  const factory = (core as unknown as Record<string, unknown>)
    .createWeeklyBookingSeriesPlan as (input: unknown) => SeriesPlan;
  const plan = factory({
    organizationId: "organization-a",
    bookingSeriesId,
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    createdByPrincipalId: "customer",
    firstLocalDate: "2026-07-20",
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    rule: {
      frequency: "WEEKLY",
      intervalWeeks: 1,
      byWeekday: [1],
      boundary: { kind: "COUNT", count: 5 },
    },
    exclusionRecurrenceIds: exclusions,
  });
  return { exclusions, plan } as const;
}

function createMultiWeekPlan(bookingSeriesId: string) {
  const factory = (core as unknown as Record<string, unknown>)
    .createWeeklyBookingSeriesPlan as (input: unknown) => SeriesPlan;
  const common = {
    organizationId: "organization-a",
    bookingSeriesId,
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    createdByPrincipalId: "customer",
    firstLocalDate: "2026-07-20",
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    rule: {
      frequency: "WEEKLY",
      intervalWeeks: 2,
      byWeekday: [1, 3],
      boundary: { kind: "COUNT", count: 7 },
    },
  } as const;
  const unexcluded = factory(common);
  const exclusions = [unexcluded.occurrences[4]!.recurrenceId];
  return Object.freeze({
    exclusions,
    plan: factory({ ...common, exclusionRecurrenceIds: exclusions }),
  });
}

function createAutomaticPlan(
  bookingSeriesId: string,
  count = 2,
): SeriesPlan {
  const factory = (core as unknown as Record<string, unknown>)
    .createWeeklyBookingSeriesPlan as (input: unknown) => SeriesPlan;
  return factory({
    organizationId: "organization-a",
    bookingSeriesId,
    serviceOfferingId: "offering-auto",
    scopeNodeId: "location",
    createdByPrincipalId: "customer",
    firstLocalDate: "2026-07-20",
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    rule: {
      frequency: "WEEKLY",
      intervalWeeks: 1,
      byWeekday: [1],
      boundary: { kind: "COUNT", count },
    },
  });
}

function createOverlappingAutomaticPlan(bookingSeriesId: string): SeriesPlan {
  const factory = (core as unknown as Record<string, unknown>)
    .createWeeklyBookingSeriesPlan as (input: unknown) => SeriesPlan;
  return factory({
    organizationId: "organization-a",
    bookingSeriesId,
    serviceOfferingId: "offering-auto",
    scopeNodeId: "location",
    createdByPrincipalId: "customer",
    firstLocalDate: "2026-07-20",
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    rule: {
      frequency: "WEEKLY",
      intervalWeeks: 1,
      byWeekday: [1, 2],
      boundary: { kind: "COUNT", count: 2 },
    },
  });
}

function automaticBooking(
  plan: SeriesPlan,
  index: number,
  occurrenceId = `auto-occurrence-${index + 1}`,
  assignmentPolicy: core.AssignmentPolicy = "ASSIGN_AT_HOLD",
): core.BookingStartInput {
  const input = booking(plan, index, occurrenceId);
  return {
    ...input,
    policySnapshot: core.createBookingLifecyclePolicySnapshot({
      ...policy(),
      assignmentPolicy,
      assignmentRequirementIds: ["auto-resource"],
    }),
    unmetRequirements: ["auto-resource"],
    allocations: core.createInventoryAllocationInputs(
      assignmentPolicy === "MANUAL_ASSIGNMENT"
        ? []
        : [{
            bookingAllocationId: `${plan.bookingSeriesId}-auto-template-${index + 1}`,
            resourceRequirementId: "auto-resource",
            targetKind: "RESOURCE_POOL",
            targetId: "auto-pool",
            quantity: 1,
            allocationStartInstant: plan.occurrences[index]!.startInstant,
            allocationEndInstant: plan.occurrences[index]!.endInstant,
            timeZone: "UTC",
          }],
    ),
  };
}

function booking(
  plan: SeriesPlan,
  index: number,
  occurrenceId: string,
): core.BookingStartInput {
  const occurrence = plan.occurrences[index]!;
  return {
    organizationId: plan.organizationId,
    bookingId: `${plan.bookingSeriesId}-booking-${index + 1}`,
    serviceOfferingId: plan.serviceOfferingId,
    scopeNodeId: plan.scopeNodeId,
    createdByPrincipalId: plan.createdByPrincipalId,
    occurrenceId,
    bookingSeriesId: plan.bookingSeriesId,
    recurrenceId: occurrence.recurrenceId,
    startInstant: occurrence.startInstant,
    endInstant: occurrence.endInstant,
    timeZone: plan.timeZone,
    partySize: 1,
    participantIds: ["customer", "participant"],
    policySnapshot: policy(),
    priceSnapshot: { amountMinor: 1000, currency: "USD" },
    unmetRequirements: [],
    holdExpiresInstant: null,
    externalIdentifiers: {},
    metadata: {},
    createdInstant: "2026-07-16T00:00:00.000Z",
    allocations: core.createInventoryAllocationInputs([{
      bookingAllocationId: `${plan.bookingSeriesId}-allocation-${index + 1}`,
      resourceRequirementId: null,
      targetKind: "RESOURCE",
      targetId: "classroom",
      quantity: 1,
      allocationStartInstant: occurrence.startInstant,
      allocationEndInstant: occurrence.endInstant,
      timeZone: "UTC",
    }]),
  };
}

function replacementBooking(
  plan: SeriesPlan,
  recurrenceIndex: number,
  bookingId: string,
  occurrenceId: string,
  startInstant: string,
  durationMinutes = 60,
): SeriesReplacement {
  const original = booking(
    plan,
    recurrenceIndex,
    `occurrence-${recurrenceIndex + 1}`,
  );
  const endInstant = new Date(
    new Date(startInstant).getTime() + durationMinutes * 60_000,
  ).toISOString();
  return {
    bookingId,
    occurrenceId,
    startInstant,
    endInstant,
    timeZone: original.timeZone,
    allocations: core.createInventoryAllocationInputs([{
      ...original.allocations[0]!,
      bookingAllocationId: `${bookingId}-allocation`,
      allocationStartInstant: startInstant,
      allocationEndInstant: endInstant,
    }]),
  };
}

function pendingAssignmentReplacement(
  plan: SeriesPlan,
  index: number,
  bookingId: string,
  occurrenceId: string,
  assignmentPolicy: core.AssignmentPolicy,
): SeriesReplacement {
  const original = automaticBooking(
    plan,
    index,
    occurrenceId,
    assignmentPolicy,
  );
  return {
    bookingId,
    occurrenceId,
    startInstant: original.startInstant,
    endInstant: original.endInstant,
    timeZone: original.timeZone,
    allocations: core.createInventoryAllocationInputs(
      original.allocations.map((allocation) => ({
        ...allocation,
        bookingAllocationId: `${bookingId}-allocation`,
      })),
    ),
  };
}

function serviceFactory() {
  const factory = (server as unknown as Record<string, unknown>)
    .createBookingSeriesService;
  if (typeof factory !== "function") {
    throw new TypeError("createBookingSeriesService export is missing.");
  }
  return factory as (config: Readonly<{
    dataSource: DataSource;
    retryOptions?: typeormAdapter.InventoryRetryOptions;
    transactionProbe?: (input: Readonly<{
      attempt: number;
      phase: "BEFORE_COMMIT";
    }>) => Promise<void>;
  }>) => SeriesService;
}

function useFixedDatabaseTime(dataSource: DataSource, instant: string) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  let reads = 0;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      if (
        arguments_[0] === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time"
        || arguments_[0] === 'SELECT CURRENT_TIMESTAMP AS "current_time"'
        || arguments_[0] === 'SELECT clock_timestamp() AS "current_time"'
      ) {
        reads += 1;
        return [{ current_time: instant }];
      }
      if (arguments_[0] === "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS current_time_ms") {
        reads += 1;
        return [{ current_time_ms: Date.parse(instant) }];
      }
      return originalQuery(...arguments_);
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return () => reads;
}

type WaitlistVariant = "postgres" | "mysql-database" | "mysql-prefix";

async function createFixture(variant?: WaitlistVariant) {
  const fixture = variant === undefined
    ? undefined
    : await createDatabaseFixture(variant === "postgres" ? "postgres" : "mysql");
  if (fixture !== undefined) openDatabaseFixtures.add(fixture);
  const namespace = typeormAdapter.createDatabaseNamespace(
    variant === "postgres" ? { dialect: "postgres", schema: "booking_series" }
      : variant === "mysql-database" && fixture !== undefined ? {
        dialect: "mysql",
        database: fixture.namespaceDatabaseName,
      }
      : variant === "mysql-prefix" ? { dialect: "mysql", tablePrefix: "booking_series_" }
      : { dialect: "sqlite", tablePrefix: "booking_series_" },
  );
  const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(namespace);
  const dataSource = fixture?.createDataSource(configuration) ?? new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: false,
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();

  const activeContext = context();
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId: "organization-a",
    displayName: "Organization A",
    state: "ACTIVE",
  });
  await tenancy.systemOrganizations.insert({
    organizationId: "organization-b",
    displayName: "Organization B",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "customer", kind: "principal" },
    { principalId: "participant", kind: "principal" },
    { principalId: "manager", kind: "principal" },
    { principalId: "organization-admin", kind: "principal" },
    { principalId: "distant-manager", kind: "principal" },
    { principalId: "outsider", kind: "principal" },
  ]);
  await tenancy.scopeHierarchy.createScope(activeContext, {
    scopeNodeId: "location",
    kind: "LOCATION",
    displayName: "Academy",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.scopeHierarchy.createScope(activeContext, {
    scopeNodeId: "other-location",
    kind: "LOCATION",
    displayName: "Other academy",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(activeContext, {
    membershipId: "customer-membership",
    principalId: "customer",
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: [],
    permissionIds: ["reserbase.booking.create"],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(activeContext, {
    membershipId: "participant-membership",
    principalId: "participant",
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: [],
    permissionIds: ["reserbase.booking.create"],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(activeContext, {
    membershipId: "manager-membership",
    principalId: "manager",
    roles: ["MANAGER"],
    assignedScopeNodeIds: ["location"],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(activeContext, {
    membershipId: "organization-admin-membership",
    principalId: "organization-admin",
    roles: ["ORG_ADMIN"],
    assignedScopeNodeIds: [],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(activeContext, {
    membershipId: "distant-manager-membership",
    principalId: "distant-manager",
    roles: ["MANAGER"],
    assignedScopeNodeIds: ["other-location"],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(activeContext, {
    membershipId: "outsider-membership",
    principalId: "outsider",
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: [],
    permissionIds: ["reserbase.booking.create"],
    state: "ACTIVE",
  });
  await tenancy.services.insert(activeContext, {
    serviceId: "service-math",
    displayName: "Mathematics",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(activeContext, {
    serviceOfferingId: "offering-fixed",
    serviceId: "service-math",
    scopeNodeId: "location",
    displayName: "Weekly mathematics",
    inventoryMode: "FIXED_OCCURRENCE",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: null,
    state: "ACTIVE",
  });
  await tenancy.resources.insert(activeContext, {
    resourceId: "classroom",
    primaryScopeNodeId: "location",
    additionalScopeNodeIds: [],
    displayName: "Classroom",
    capacity: { state: "VALUE", value: 4 },
    ownership: { kind: "ORGANIZATION" },
    state: "ACTIVE",
  });
  const schedules = typeormAdapter.createTypeOrmScheduleRepository(dataSource);
  await schedules.replace(
    activeContext,
    core.createScheduleOwnerReference({
      kind: "RESOURCE",
      ownerId: "classroom",
    }),
    schedule(),
  );
  await schedules.replace(
    activeContext,
    core.createScheduleOwnerReference({
      kind: "OFFERING",
      ownerId: "offering-fixed",
    }),
    schedule(),
  );

  const occurrenceRows = [
    ["occurrence-1", "2026-07-20T10:00:00.000Z", 60],
    ["occurrence-2", "2026-07-27T10:00:00.000Z", 60],
    ["occurrence-3", "2026-08-03T10:00:00.000Z", 60],
    ["occurrence-4", "2026-08-10T10:00:00.000Z", 60],
    ["occurrence-5", "2026-08-17T10:00:00.000Z", 60],
    ["occurrence-6", "2026-08-24T10:00:00.000Z", 60],
    ["occurrence-7", "2026-08-31T10:00:00.000Z", 45],
    ["occurrence-8", "2026-09-07T10:00:00.000Z", 45],
  ] as const;
  await dataSource.getRepository("ReserbaseOccurrence").insert(
    occurrenceRows.map(([occurrenceId, startInstant, durationMinutes]) => ({
      organizationId: "organization-a",
      occurrenceId,
      serviceOfferingId: "offering-fixed",
      scopeNodeId: "location",
      startAt: new Date(startInstant),
      endAt: new Date(new Date(startInstant).getTime() + durationMinutes * 60_000),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 2,
      reservedQuantity: 0,
    })),
  );
  const databaseTimeReads = useFixedDatabaseTime(
    dataSource,
    "2026-07-16T00:00:00.000Z",
  );
  return { activeContext, databaseTimeReads, dataSource };
}

async function insertPlanOccurrences(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  plan: SeriesPlan,
  prefix: string,
) {
  const occurrenceIds = plan.occurrences.map((_, index) => (
    `${prefix}-${index + 1}`
  ));
  await fixture.dataSource.getRepository("ReserbaseOccurrence").insert(
    plan.occurrences.map((occurrence, index) => ({
      organizationId: "organization-a",
      occurrenceId: occurrenceIds[index],
      serviceOfferingId: "offering-fixed",
      scopeNodeId: "location",
      startAt: new Date(occurrence.startInstant),
      endAt: new Date(occurrence.endInstant),
      timeZone: plan.timeZone,
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 2,
      reservedQuantity: 0,
    })),
  );
  return occurrenceIds;
}

async function configureAutomaticSeries(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  resourceIds: readonly string[] = ["auto-a", "auto-b"],
  assignmentPolicy: core.AssignmentPolicy = "ASSIGN_AT_HOLD",
  inventoryMode: "FIXED_OCCURRENCE" | "ON_DEMAND" = "FIXED_OCCURRENCE",
) {
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(
    fixture.dataSource,
  );
  await tenancy.serviceOfferings.insert(fixture.activeContext, {
    serviceOfferingId: "offering-auto",
    serviceId: "service-math",
    scopeNodeId: "location",
    displayName: "Automatically assigned class",
    inventoryMode,
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: null,
    state: "ACTIVE",
  });
  for (const resourceId of resourceIds) {
    await tenancy.resources.insert(fixture.activeContext, {
      resourceId,
      primaryScopeNodeId: "location",
      additionalScopeNodeIds: [],
      displayName: resourceId,
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
  }
  await tenancy.resourcePools.insert(fixture.activeContext, {
    resourcePoolId: "auto-pool",
    displayName: "Automatic resources",
    resourceIds: [...resourceIds].reverse(),
    state: "ACTIVE",
  });
  const schedules = typeormAdapter.createTypeOrmScheduleRepository(
    fixture.dataSource,
  );
  for (const resourceId of resourceIds) {
    await schedules.replace(
      fixture.activeContext,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
      inventoryMode === "FIXED_OCCURRENCE" ? automaticResourceSchedule() : core.createSchedule({
        ...schedule(), setupBufferMinutes: 45,
      }),
    );
  }
  await schedules.replace(
    fixture.activeContext,
    core.createScheduleOwnerReference({
      kind: "OFFERING",
      ownerId: "offering-auto",
    }),
    inventoryMode === "FIXED_OCCURRENCE" ? schedule() : core.createSchedule({
      ...schedule(), setupBufferMinutes: 30, cleanupBufferMinutes: 15,
    }),
  );
  const requirements = typeormAdapter
    .createTypeOrmResourceRequirementRepository(fixture.dataSource);
  await requirements.replace(
    fixture.activeContext,
    core.createOfferingAssignmentPolicy({
      organizationId: "organization-a",
      serviceOfferingId: "offering-auto",
      assignmentPolicy,
    }),
    [core.createResourceRequirement({
      organizationId: "organization-a",
      resourceRequirementId: "auto-resource",
      serviceOfferingId: "offering-auto",
      targetKind: "RESOURCE_POOL",
      targetId: "auto-pool",
      resourceCount: 1,
      capacityUnitsPerResource: 1,
      customerSelectionAllowed: false,
      deferredPoolCapacity: 1,
      eligibleResourceIds: resourceIds,
    })],
  );
  if (inventoryMode === "ON_DEMAND") return;
  await fixture.dataSource.getRepository("ReserbaseOccurrence").insert([
    ["auto-occurrence-1", "2026-07-20T10:00:00.000Z"],
    ["auto-occurrence-overlap-2", "2026-07-21T10:00:00.000Z"],
    ["auto-occurrence-2", "2026-07-27T10:00:00.000Z"],
  ].map(([occurrenceId, startInstant]) => ({
    organizationId: "organization-a",
    occurrenceId,
    serviceOfferingId: "offering-auto",
    scopeNodeId: "location",
    startAt: new Date(startInstant as string),
    endAt: new Date(new Date(startInstant as string).getTime() + 60 * 60_000),
    timeZone: "UTC",
    state: "PUBLISHED",
    capacityState: "FINITE",
    capacity: 2,
    reservedQuantity: 0,
  })));
}

function recordQueries(dataSource: DataSource) {
  const queries: { parameters: unknown; sql: string }[] = [];
  const originalCreateQueryRunner = dataSource.createQueryRunner
    .bind(dataSource);
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (...arguments_: Parameters<typeof originalQuery>) => {
      queries.push({
        parameters: arguments_[1],
        sql: String(arguments_[0]),
      });
      return originalQuery(...arguments_);
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return queries;
}

function canonicalPreSeriesTrace(
  queries: readonly { parameters: unknown; sql: string }[],
) {
  const seriesInsert = queries.findIndex(({ sql }) => (
    /INSERT INTO .*booking_series_booking_series/.test(sql)
  ));
  expect(seriesInsert).toBeGreaterThan(0);
  return queries.slice(0, seriesInsert).filter(({ sql }) => (
    [
      "booking_series_resource_requirement",
      "booking_series_resource_requirement_eligibility",
      "booking_series_resource_pool",
      "booking_series_resource_pool_membership",
      "booking_series_resource\"",
      "booking_series_schedule_rule",
      "booking_series_schedule_exception",
      "booking_series_occurrence",
      "booking_series_inventory_guard",
    ].some((tableName) => sql.includes(tableName))
  )).map(({ parameters, sql }) => (
    `${sql.replaceAll(/\s+/g, " ").trim()}|${JSON.stringify(parameters)}`
  ));
}

function createInput(plan: SeriesPlan, occurrenceIds: readonly string[]) {
  return {
    auditEntryId: `${plan.bookingSeriesId}-audit`,
    idempotencyKey: `${plan.bookingSeriesId}-key`,
    series: plan,
    bookings: occurrenceIds.map((occurrenceId, index) => (
      booking(plan, index, occurrenceId)
    )),
  } as const;
}

describe("atomic booking series persistence", () => {
  test("preserves deferred and later concrete targets in public series time edits", async () => {
    const fixture = await createFixture();
    const { activeContext, dataSource } = fixture;
    await configureAutomaticSeries(fixture, ["auto-a", "auto-b"], "ASSIGN_AT_APPROVAL", "ON_DEMAND");
    const series = server.createBookingSeriesService({ dataSource });
    const bookings = server.createBookingService({ dataSource });
    const created = await series.createPublic(activeContext, {
      serviceOfferingId: "offering-auto",
      firstLocalDate: core.requireLocalDate("2026-07-20"),
      localStartTime: core.requireLocalTime("10:00"),
      durationMinutes: 60,
      timeZone: core.requireTimeZone("UTC"),
      recurrence: {
        frequency: "WEEKLY", intervalWeeks: 1, byWeekday: [1], boundary: { kind: "COUNT", count: 2 },
      },
      exclusionRecurrenceIds: [], occurrenceIds: [], partySize: 1, participantIds: [],
      resourceSelections: [], idempotencyKey: "create-deferred-series",
    });
    const { bookingSeriesId, bookingIds, recurrenceIds } = created.payload as {
      bookingSeriesId: string; bookingIds: string[]; recurrenceIds: string[];
    };
    const permissions = [{ permissionId: "reserbase.booking.assign" }];
    await dataSource.getRepository("ReserbaseMembership").update({
      organizationId: "organization-a", principalId: "manager",
    }, { permissionIds: permissions.map(({ permissionId }) => permissionId) });
    const manager = core.requireOrganizationContext({ ...context("manager"), permissions, locale: "en", timeZone: "UTC" });
    await bookings.assignPublic(manager, {
      bookingId: bookingIds[1]!, requirementId: "auto-resource",
      resourceSelections: [{ requirementId: "auto-resource", targetKind: "RESOURCE", targetId: "auto-b" }],
      idempotencyKey: "assign-later-series-member",
    });

    for (const [index, date] of ["2026-07-20", "2026-07-27"].entries()) {
      await expect(series.editOccurrencePublic(activeContext, {
        bookingSeriesId, selectedRecurrenceId: recurrenceIds[index]!,
        replacement: {
          kind: "ON_DEMAND", timeZone: core.requireTimeZone("UTC"),
          startInstant: core.requireUtcInstant(`${date}T12:00:00.000Z`),
          endInstant: core.requireUtcInstant(`${date}T13:00:00.000Z`),
        },
        resourceSelections: [], idempotencyKey: `move-series-member-${index}`,
      })).resolves.toMatchObject({ category: "VALUE" });
    }
    const edit = { bookingSeriesId, durationMinutes: 45, resourceSelections: [], idempotencyKey: "shorten-series" };
    const resized = await series.editWholePublic(activeContext, edit);
    await expect(series.editWholePublic(activeContext, edit)).resolves.toEqual(resized);
    const { bookingIds: replacementIds } = resized.payload as { bookingIds: string[] };
    const allocations = dataSource.getRepository("ReserbaseBookingAllocation");
    await expect(allocations.findOneByOrFail({ bookingId: replacementIds[0] })).resolves.toMatchObject({
      targetKind: "RESOURCE_POOL", targetId: "auto-pool", quantity: 1,
      allocationStartAt: new Date("2026-07-20T11:30:00.000Z"),
      allocationEndAt: new Date("2026-07-20T13:00:00.000Z"),
    });
    await expect(allocations.findOneByOrFail({ bookingId: replacementIds[1] })).resolves.toMatchObject({
      targetKind: "RESOURCE", targetId: "auto-b", quantity: 1,
      allocationStartAt: new Date("2026-07-27T11:15:00.000Z"),
      allocationEndAt: new Date("2026-07-27T13:00:00.000Z"),
    });
    const bookingRows = dataSource.getRepository("ReserbaseBooking");
    await expect(bookingRows.findOneByOrFail({ bookingId: replacementIds[0] })).resolves.toMatchObject({
      recurrenceId: recurrenceIds[0], status: "PENDING", unmetRequirements: JSON.stringify(["auto-resource"]),
    });
    await expect(bookingRows.findOneByOrFail({ bookingId: replacementIds[1] })).resolves.toMatchObject({
      recurrenceId: recurrenceIds[1], status: "CONFIRMED", unmetRequirements: JSON.stringify([]),
    });
  });

  test("derives a public on-demand series from current command state", async () => {
    const fixture = await createFixture();
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(
      fixture.dataSource,
    );
    await tenancy.serviceOfferings.insert(fixture.activeContext, {
      serviceOfferingId: "offering-public-series",
      serviceId: "service-math",
      scopeNodeId: "location",
      displayName: "Public series",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    await typeormAdapter.createTypeOrmScheduleRepository(fixture.dataSource)
      .replace(
        fixture.activeContext,
        core.createScheduleOwnerReference({
          kind: "OFFERING",
          ownerId: "offering-public-series",
        }),
        schedule(),
      );
    await typeormAdapter.createTypeOrmResourceRequirementRepository(
      fixture.dataSource,
    ).replace(
      fixture.activeContext,
      core.createOfferingAssignmentPolicy({
        organizationId: "organization-a",
        serviceOfferingId: "offering-public-series",
        assignmentPolicy: "ASSIGN_AT_HOLD",
      }),
      [core.createResourceRequirement({
        organizationId: "organization-a",
        resourceRequirementId: "classroom-requirement",
        serviceOfferingId: "offering-public-series",
        targetKind: "RESOURCE",
        targetId: "classroom",
        resourceCount: 1,
        capacityUnitsPerResource: 2,
        customerSelectionAllowed: true,
        deferredPoolCapacity: null,
        eligibleResourceIds: [],
      })],
    );

    const result = await serviceFactory()({
      dataSource: fixture.dataSource,
    }).createPublic(fixture.activeContext, {
      serviceOfferingId: "offering-public-series",
      firstLocalDate: "2026-07-20",
      localStartTime: "10:00",
      durationMinutes: 60,
      timeZone: "UTC",
      recurrence: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1],
        boundary: { kind: "COUNT", count: 2 },
      },
      exclusionRecurrenceIds: [],
      occurrenceIds: [],
      partySize: 1,
      participantIds: [],
      resourceSelections: [{
        requirementId: "classroom-requirement",
        targetKind: "RESOURCE",
        targetId: "classroom",
      }],
      idempotencyKey: "public-series",
    });

    expect(result).toMatchObject({
      category: "CREATED",
      payload: { bookingIds: expect.any(Array) },
    });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ serviceOfferingId: "offering-public-series" }))
      .resolves.toBe(2);
    const payload = result.payload as Readonly<{
      bookingSeriesId: string;
      recurrenceIds: readonly string[];
    }>;
    await expect(serviceFactory()({ dataSource: fixture.dataSource })
      .editOccurrencePublic(fixture.activeContext, {
        bookingSeriesId: payload.bookingSeriesId,
        selectedRecurrenceId: payload.recurrenceIds[0],
        replacement: null,
        resourceSelections: [],
        idempotencyKey: "public-series-exclusion",
      })).resolves.toMatchObject({ category: "VALUE" });
    const release = await fixture.dataSource.getRepository("ReserbaseOutboxRecord")
      .findOneByOrFail({ jobId: server.WAITLIST_PROMOTION_JOB_ID });
    expect(JSON.parse(release.payload)).toMatchObject({
      releasedQuantity: 2,
      target: {
        kind: "ON_DEMAND",
        startInstant: "2026-07-20T10:00:00.000Z",
        endInstant: "2026-07-20T11:00:00.000Z",
        resourcePreferences: [{ targetKind: "RESOURCE", targetId: "classroom" }],
      },
    });
  }, 30_000);

  test("requires the expected publication interval for a fixed series replacement", async () => {
    const { dataSource, activeContext } = await createFixture();
    const service = serviceFactory()({ dataSource });
    const plan = createPlan("series-expected-interval", 2);
    await service.create(activeContext, createInput(plan, ["occurrence-1", "occurrence-2"]) as never);
    await expect(service.editOccurrencePublic(activeContext, {
      bookingSeriesId: plan.bookingSeriesId,
      selectedRecurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement: {
        kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-1",
        expectedInterval: {
          startInstant: "2026-07-20T09:00:00.000Z", endInstant: "2026-07-20T10:00:00.000Z",
        },
      },
      resourceSelections: [],
      idempotencyKey: "series-expected-interval-edit",
    })).rejects.toMatchObject({ code: "OCCURRENCE_INTERVAL_CONFLICT" });
    await expect(dataSource.getRepository("ReserbaseBookingOccurrenceOverride").count()).resolves.toBe(0);
  });

  test("derives a public fixed-occurrence series from verified occurrences", async () => {
    const fixture = await createFixture();

    const result = await serviceFactory()({
      dataSource: fixture.dataSource,
    }).createPublic(fixture.activeContext, {
      serviceOfferingId: "offering-fixed",
      firstLocalDate: "2026-07-20",
      localStartTime: "10:00",
      durationMinutes: 60,
      timeZone: "UTC",
      recurrence: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1],
        boundary: { kind: "COUNT", count: 2 },
      },
      exclusionRecurrenceIds: [],
      occurrenceIds: ["occurrence-1", "occurrence-2"],
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "public-fixed-series",
    });

    expect(result).toMatchObject({
      category: "CREATED",
      payload: { bookingIds: expect.any(Array) },
    });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ serviceOfferingId: "offering-fixed" })).resolves.toBe(2);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence").find({
      where: { occurrenceId: In(["occurrence-1", "occurrence-2"]) },
      order: { occurrenceId: "ASC" },
    })).resolves.toEqual([
      expect.objectContaining({ occurrenceId: "occurrence-1", reservedQuantity: 1 }),
      expect.objectContaining({ occurrenceId: "occurrence-2", reservedQuantity: 1 }),
    ]);
  });

  test("a public series automatically assigns resources from an automatic-only pool", async () => {
    const fixture = await createFixture();
    await configureAutomaticSeries(fixture);
    const result = await serviceFactory()({
      dataSource: fixture.dataSource,
    }).createPublic(fixture.activeContext, {
      serviceOfferingId: "offering-auto",
      firstLocalDate: "2026-07-20",
      localStartTime: "10:00",
      durationMinutes: 60,
      timeZone: "UTC",
      recurrence: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1],
        boundary: { kind: "COUNT", count: 2 },
      },
      exclusionRecurrenceIds: [],
      occurrenceIds: ["auto-occurrence-1", "auto-occurrence-2"],
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "public-auto-pool-series",
    });
    expect(result).toMatchObject({ category: "CREATED" });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findBy({ resourceRequirementId: "auto-resource" })).resolves.toEqual([
      expect.objectContaining({ targetKind: "RESOURCE", targetId: "auto-a" }),
      expect.objectContaining({ targetKind: "RESOURCE", targetId: "auto-a" }),
    ]);
  });

  test("rolls back every fragment when one member conflicts", async () => {
    const fixture = await createFixture();
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-2",
    }, { reservedQuantity: 2 });
    const plan = createPlan("series-conflict");
    const input = createInput(plan, ["occurrence-1", "occurrence-2", "occurrence-3"]);
    const service = serviceFactory()({ dataSource: fixture.dataSource });

    await expect(service.create(fixture.activeContext, input)).rejects
      .toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ occurrenceId: "occurrence-1", reservedQuantity: 0 }),
          expect.objectContaining({ occurrenceId: "occurrence-2", reservedQuantity: 2 }),
          expect.objectContaining({ occurrenceId: "occurrence-3", reservedQuantity: 0 }),
        ]),
      );
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(0);
    expect(fixture.databaseTimeReads()).toBeGreaterThan(0);
  });

  test("persists the configured maximum with per-member allocations", async () => {
    const fixture = await createFixture();
    const longHorizon = 10 * 366 * 24 * 60;
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    for (const owner of [
      core.createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: "offering-fixed",
      }),
      core.createScheduleOwnerReference({
        kind: "RESOURCE",
        ownerId: "classroom",
      }),
    ]) {
      await schedules.replace(
        fixture.activeContext,
        owner,
        schedule(longHorizon),
      );
    }
    const plan = createMaximumPlan("series-maximum");
    const occurrenceIds = await insertPlanOccurrences(
      fixture,
      plan,
      "maximum-occurrence",
    );
    const input = createInput(plan, occurrenceIds);

    const service = serviceFactory()({
      dataSource: fixture.dataSource,
    });
    const maximumOutcome = await service.create(
      fixture.activeContext,
      input,
    );
    expect(maximumOutcome).toEqual(expect.objectContaining({
      category: "CREATED",
      payload: {
        bookingSeriesId: plan.bookingSeriesId,
        bookingIds: input.bookings.map(({ bookingId }) => bookingId),
        recurrenceIds: plan.occurrences.map(({ recurrenceId }) => recurrenceId),
      },
    }));
    await expect(service.create(fixture.activeContext, input))
      .resolves.toEqual(maximumOutcome);

    const bookings = await fixture.dataSource
      .getRepository("ReserbaseBooking")
      .findBy({
        organizationId: "organization-a",
        bookingSeriesId: plan.bookingSeriesId,
      });
    const occurrences = await fixture.dataSource
      .getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" });
    expect(bookings).toHaveLength(366);
    expect(new Set(bookings.map(({ recurrenceId }) => recurrenceId)).size)
      .toBe(366);
    const occurrenceByRecurrence = new Map(plan.occurrences.map(
      ({ recurrenceId }, index) => [recurrenceId, occurrenceIds[index]],
    ));
    expect(bookings.every(({ occurrenceId, recurrenceId }) => (
      recurrenceId !== null
      && occurrenceId === occurrenceByRecurrence.get(recurrenceId)
    ))).toBe(true);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .countBy({
        organizationId: "organization-a",
        bookingSeriesId: plan.bookingSeriesId,
      })).resolves.toBe(1);
    const allocations = await fixture.dataSource
      .getRepository("ReserbaseBookingAllocation")
      .findBy({ organizationId: "organization-a" });
    expect(allocations).toHaveLength(366);
    expect(new Set(allocations.map(({ bookingAllocationId }) => (
      bookingAllocationId
    ))).size).toBe(366);
    expect(new Map(bookings.map(({ bookingId }) => [
      bookingId,
      allocations.filter((allocation) => (
        allocation.bookingId === bookingId
      )).length,
    ]))).toEqual(new Map(bookings.map(({ bookingId }) => [bookingId, 1])));
    expect(occurrences.filter(({ occurrenceId }) => (
      occurrenceIds.includes(occurrenceId)
    )).reduce((sum, { reservedQuantity }) => (
      sum + Number(reservedQuantity)
    ), 0)).toBe(366);
    const audit = await fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .findOneByOrFail({
        organizationId: "organization-a",
        auditEntryId: input.auditEntryId,
      });
    expect(JSON.parse(audit.changeSummary)).toEqual(expect.objectContaining({
      resultingBookingSeriesId: plan.bookingSeriesId,
      bookingCount: 366,
      bookingIdsDigest: expect.stringMatching(/^[a-f\d]{64}$/),
      recurrenceCount: 366,
      recurrenceIdsDigest: expect.stringMatching(/^[a-f\d]{64}$/),
    }));
    const idempotency = await fixture.dataSource
      .getRepository("ReserbaseIdempotencyRecord")
      .findOneByOrFail({ organizationId: "organization-a" });
    expect(idempotency.status).toBe("COMPLETED");
    expect(JSON.parse(idempotency.outcome)).toEqual(expect.objectContaining({
      payload: expect.objectContaining({
        bookingSeriesId: plan.bookingSeriesId,
        bookingCount: 366,
        bookingIdsDigest: expect.stringMatching(/^[a-f\d]{64}$/),
        recurrenceCount: 366,
        recurrenceIdsDigest: expect.stringMatching(/^[a-f\d]{64}$/),
      }),
    }));
  }, 30_000);

  test("rejects a series-wide guard set above the request limit", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-guard-limit");
    const input = createInput(
      plan,
      ["occurrence-1", "occurrence-2", "occurrence-3"],
    );
    let sentinelReads = 0;

    await expect(typeormAdapter.runTypeOrmBookingSeriesTransaction(
      fixture.dataSource,
      async (manager) => {
        const prepared = await typeormAdapter.prepareTypeOrmBookingSeriesCreate(
          fixture.dataSource,
          manager,
          "organization-a",
          input.bookings,
        );
        const createPreflights = prepared.createPreflights?.map(
          (entry, memberIndex) => {
            const guardKeys = Array.from(
              { length: 1_366 },
              (_, guardIndex) => Object.freeze({
                organizationId: "organization-a",
                targetKind: "RESOURCE" as const,
                targetId: `guard-${memberIndex}-${guardIndex}`,
                localDate: "2026-07-20",
              }),
            );
            if (memberIndex === 2) {
              Object.defineProperty(guardKeys, "1362", {
                configurable: true,
                enumerable: true,
                get() {
                  sentinelReads += 1;
                  throw new Error("Guard sentinel was read.");
                },
              });
            }
            return Object.freeze({
              ...entry,
              preflight: Object.freeze({
                ...entry.preflight,
                guardKeys: Object.freeze(guardKeys),
              }),
            });
          },
        );
        return typeormAdapter.createTypeOrmBookingSeriesRepository(
          fixture.dataSource,
          manager,
          { createPreflights },
        ).create(
          fixture.activeContext,
          input as unknown as core.BookingSeriesCreatePersistenceInput,
        );
      },
    )).rejects.toThrow(
      "Inventory request may create at most 4096 guard keys.",
    );
    expect(sentinelReads).toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseInventoryGuard")
      .count()).resolves.toBe(0);
  });

  test("snapshots the series member array before asynchronous persistence", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-snapshot");
    const original = createInput(
      plan,
      ["occurrence-1", "occurrence-2", "occurrence-3"],
    );
    const bookings = [...original.bookings];
    const service = serviceFactory()({ dataSource: fixture.dataSource });

    const pending = service.create(fixture.activeContext, {
      ...original,
      bookings,
    });
    bookings[0] = Object.freeze({
      ...bookings[0]!,
      bookingId: "mutated-booking",
    });

    await expect(pending).resolves.toMatchObject({ category: "CREATED" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findBy({
        organizationId: "organization-a",
        bookingSeriesId: plan.bookingSeriesId,
      })).resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({ bookingId: original.bookings[0]!.bookingId }),
      ]));
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({
        organizationId: "organization-a",
        bookingId: "mutated-booking",
      })).resolves.toBe(0);
  });

  test("rejects executable series member containers without reading them", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-container");
    const input = createInput(
      plan,
      ["occurrence-1", "occurrence-2", "occurrence-3"],
    );
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    let proxyReads = 0;
    const proxyBookings = new Proxy([...input.bookings], {
      get(target, property, receiver) {
        proxyReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    let accessorReads = 0;
    const accessorBookings = [...input.bookings];
    Object.defineProperty(accessorBookings, "0", {
      configurable: true,
      enumerable: true,
      get() {
        accessorReads += 1;
        return input.bookings[0];
      },
    });

    expect(() => service.create(fixture.activeContext, {
      ...input,
      bookings: proxyBookings,
    })).toThrow("Booking series members must be a plain data array.");
    expect(proxyReads).toBe(0);
    expect(() => service.create(fixture.activeContext, {
      ...input,
      bookings: accessorBookings,
    })).toThrow("Booking series members must contain data properties only.");
    expect(accessorReads).toBe(0);

    let inputProxyReads = 0;
    const inputProxy = new Proxy(input, {
      get(target, property, receiver) {
        inputProxyReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    let inputAccessorReads = 0;
    const inputAccessor = { ...input };
    Object.defineProperty(inputAccessor, "bookings", {
      configurable: true,
      enumerable: true,
      get() {
        inputAccessorReads += 1;
        return input.bookings;
      },
    });
    expect(() => service.create(fixture.activeContext, inputProxy))
      .toThrow("Booking series create input must be a plain data record.");
    expect(inputProxyReads).toBe(0);
    expect(() => service.create(fixture.activeContext, inputAccessor))
      .toThrow("Booking series create input must contain data properties only.");
    expect(inputAccessorReads).toBe(0);
  });

  test("replays an equivalent create and rejects conflicting key reuse", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-replay");
    const input = createInput(plan, ["occurrence-1", "occurrence-2", "occurrence-3"]);
    const service = serviceFactory()({ dataSource: fixture.dataSource });

    const created = await service.create(fixture.activeContext, input);
    await expect(service.create(fixture.activeContext, input)).resolves.toEqual(created);
    await expect(service.create(fixture.activeContext, {
      ...input,
      bookings: [...input.bookings].reverse(),
    })).resolves.toEqual(created);
    await expect(service.create(fixture.activeContext, {
      ...input,
      bookings: input.bookings.map((value, index) => index === 0
        ? { ...value, partySize: 2 }
        : value),
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .count()).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .count()).resolves.toBe(3);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .count()).resolves.toBe(3);
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .count()).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(1);
    const outbox = await fixture.dataSource.getRepository("ReserbaseOutboxRecord").find();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      eventId: input.auditEntryId,
      eventType: "booking_series.created",
      state: "AVAILABLE",
    });
    const payload = JSON.parse(String(outbox[0]!.payload)) as Record<string, unknown>;
    expect(payload).toMatchObject({ bookingCount: 3, recurrenceCount: 3 });
    expect(payload).not.toHaveProperty("bookingIds");
    expect(payload).not.toHaveProperty("recurrenceIds");
  });

  test("plans and locks automatic assignments before writing the series", async () => {
    const fixture = await createFixture();
    await configureAutomaticSeries(fixture);
    const queries = recordQueries(fixture.dataSource);
    const plan = createAutomaticPlan("series-auto-locks");
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const reversedBookings = [
      automaticBooking(plan, 1),
      automaticBooking(plan, 0),
    ];

    const input = {
      auditEntryId: "audit-auto-locks",
      idempotencyKey: "auto-locks",
      series: plan,
      bookings: reversedBookings,
    } as const;
    const created = await service.create(fixture.activeContext, input);
    expect(created).toMatchObject({ category: "CREATED" });

    const seriesInsert = queries.findIndex(({ sql }) => (
      /INSERT INTO .*booking_series_booking_series/.test(sql)
    ));
    expect(seriesInsert).toBeGreaterThan(0);
    const beforeSeriesInsert = queries.slice(0, seriesInsert);
    expect(beforeSeriesInsert.some(({ sql }) => (
      sql.includes("booking_series_resource_requirement")
    ))).toBe(true);
    expect(beforeSeriesInsert.some(({ sql }) => (
      sql.includes("booking_series_schedule_rule")
    ))).toBe(true);
    expect(beforeSeriesInsert.some(({ parameters, sql }) => (
      sql.includes("booking_series_inventory_guard")
      && JSON.stringify(parameters).includes("RESOURCE")
      && JSON.stringify(parameters).includes("auto-a")
    ))).toBe(true);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            bookingId: "series-auto-locks-booking-1",
            resourceRequirementId: "auto-resource",
            targetKind: "RESOURCE",
            targetId: "auto-a",
          }),
          expect.objectContaining({
            bookingId: "series-auto-locks-booking-2",
            resourceRequirementId: "auto-resource",
            targetKind: "RESOURCE",
            targetId: "auto-a",
          }),
        ]),
      );
    await fixture.dataSource.getRepository(
      "ReserbaseOfferingAssignmentPolicy",
    ).delete({
      organizationId: "organization-a",
      serviceOfferingId: "offering-auto",
    });
    await expect(service.create(fixture.activeContext, input)).resolves
      .toEqual(created);

    const forwardFixture = await createFixture();
    await configureAutomaticSeries(forwardFixture);
    const forwardQueries = recordQueries(forwardFixture.dataSource);
    const forwardPlan = createAutomaticPlan("series-auto-locks");
    await serviceFactory()({ dataSource: forwardFixture.dataSource }).create(
      forwardFixture.activeContext,
      {
        auditEntryId: "audit-auto-locks",
        idempotencyKey: "auto-locks",
        series: forwardPlan,
        bookings: [
          automaticBooking(forwardPlan, 0),
          automaticBooking(forwardPlan, 1),
        ],
      },
    );
    expect(canonicalPreSeriesTrace(queries)).toEqual(
      canonicalPreSeriesTrace(forwardQueries),
    );
  }, 30_000);

  test("rejects malformed cross-tenant members before catalog preflight", async () => {
    const fixture = await createFixture();
    await configureAutomaticSeries(fixture);
    const queries = recordQueries(fixture.dataSource);
    const plan = createAutomaticPlan("series-cross-tenant", 2);
    const service = serviceFactory()({ dataSource: fixture.dataSource });

    await expect(service.create(fixture.activeContext, {
      auditEntryId: "audit-cross-tenant",
      idempotencyKey: "cross-tenant",
      series: plan,
      bookings: [
        automaticBooking(plan, 0),
        {
          ...automaticBooking(plan, 1),
          organizationId: "organization-b",
        },
      ],
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    expect(queries.some(({ sql }) => (
      sql.includes("booking_series_resource_requirement")
    ))).toBe(false);
    expect(queries.some(({ parameters, sql }) => (
      sql.includes("booking_series_resource_requirement")
      && JSON.stringify(parameters).includes("organization-b")
    ))).toBe(false);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(0);
  });

  test("jointly assigns overlapping series members across available resources", async () => {
    const fixture = await createFixture();
    await configureAutomaticSeries(fixture);
    const plan = createOverlappingAutomaticPlan("series-auto-joint");
    const service = serviceFactory()({ dataSource: fixture.dataSource });

    await expect(service.create(fixture.activeContext, {
      auditEntryId: "audit-auto-joint",
      idempotencyKey: "auto-joint",
      series: plan,
      bookings: [
        automaticBooking(plan, 0, "auto-occurrence-1"),
        automaticBooking(plan, 1, "auto-occurrence-overlap-2"),
      ],
    })).resolves.toMatchObject({ category: "CREATED" });

    const allocations = await fixture.dataSource.getRepository(
      "ReserbaseBookingAllocation",
    ).find({
      where: { organizationId: "organization-a" },
      order: { bookingId: "ASC" },
    });
    expect(allocations.map(({ targetId }) => targetId)).toEqual([
      "auto-a",
      "auto-b",
    ]);
  });

  test("rolls back every member when planned automatic allocations exceed capacity", async () => {
    const fixture = await createFixture();
    await configureAutomaticSeries(fixture, ["auto-a"]);
    const plan = createOverlappingAutomaticPlan("series-auto-aggregate-conflict");
    const service = serviceFactory()({ dataSource: fixture.dataSource });

    await expect(service.create(fixture.activeContext, {
      auditEntryId: "audit-auto-aggregate-conflict",
      idempotencyKey: "auto-aggregate-conflict",
      series: plan,
      bookings: [
        automaticBooking(plan, 0, "auto-occurrence-1"),
        automaticBooking(plan, 1, "auto-occurrence-overlap-2"),
      ],
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });

    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            occurrenceId: "auto-occurrence-1",
            reservedQuantity: 0,
          }),
          expect.objectContaining({
            occurrenceId: "auto-occurrence-overlap-2",
            reservedQuantity: 0,
          }),
        ]),
      );
  });

  test.each([
    "ASSIGN_AT_APPROVAL",
    "MANUAL_ASSIGNMENT",
  ] as const)(
    "preserves %s pending assignment in an occurrence replacement",
    async (assignmentPolicy) => {
      const fixture = await createFixture();
      await configureAutomaticSeries(
        fixture,
        ["auto-a"],
        assignmentPolicy,
      );
      const plan = createAutomaticPlan(
        `series-pending-occurrence-${assignmentPolicy.toLowerCase()}`,
        1,
      );
      const service = serviceFactory()({ dataSource: fixture.dataSource });
      await service.create(fixture.activeContext, {
        auditEntryId: `audit-create-pending-occurrence-${assignmentPolicy}`,
        idempotencyKey: `create-pending-occurrence-${assignmentPolicy}`,
        series: plan,
        bookings: [automaticBooking(
          plan,
          0,
          "auto-occurrence-1",
          assignmentPolicy,
        )],
      });
      const replacementId = `pending-occurrence-${assignmentPolicy.toLowerCase()}-new`;

      await expect(service.editOccurrence(fixture.activeContext, {
        auditEntryId: `audit-pending-occurrence-${assignmentPolicy}`,
        bookingSeriesId: plan.bookingSeriesId,
        changedInstant: "2026-07-16T01:00:00.000Z",
        idempotencyKey: `pending-occurrence-${assignmentPolicy}`,
        occurrenceAuditEntryId: `audit-pending-occurrence-override-${assignmentPolicy}`,
        overrideId: `override-pending-occurrence-${assignmentPolicy}`,
        recurrenceId: plan.occurrences[0]!.recurrenceId,
        replacement: pendingAssignmentReplacement(
          plan,
          0,
          replacementId,
          "auto-occurrence-1",
          assignmentPolicy,
        ),
      })).resolves.toMatchObject({ category: "VALUE" });

      await expect(fixture.dataSource.getRepository("ReserbaseBooking")
        .findOneByOrFail({
          organizationId: "organization-a",
          bookingId: replacementId,
        })).resolves.toMatchObject({
          status: "PENDING",
          unmetRequirements: JSON.stringify(["auto-resource"]),
        });
      const allocations = await fixture.dataSource.getRepository(
        "ReserbaseBookingAllocation",
      ).findBy({
        organizationId: "organization-a",
        bookingId: replacementId,
      });
      if (assignmentPolicy === "ASSIGN_AT_APPROVAL") {
        expect(allocations).toEqual([
          expect.objectContaining({
            resourceRequirementId: "auto-resource",
            targetKind: "RESOURCE_POOL",
            targetId: "auto-pool",
          }),
        ]);
      } else {
        expect(allocations).toEqual([]);
      }
      await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
        .findOneByOrFail({
          organizationId: "organization-a",
          occurrenceId: "auto-occurrence-1",
        })).resolves.toMatchObject({ reservedQuantity: 1 });
    },
  );

  test.each([
    "ASSIGN_AT_APPROVAL",
    "MANUAL_ASSIGNMENT",
  ] as const)(
    "preserves %s pending assignment across a whole-series replacement",
    async (assignmentPolicy) => {
      const fixture = await createFixture();
      await configureAutomaticSeries(
        fixture,
        ["auto-a"],
        assignmentPolicy,
      );
      const plan = createAutomaticPlan(
        `series-pending-whole-${assignmentPolicy.toLowerCase()}`,
        2,
      );
      const service = serviceFactory()({ dataSource: fixture.dataSource });
      await service.create(fixture.activeContext, {
        auditEntryId: `audit-create-pending-whole-${assignmentPolicy}`,
        idempotencyKey: `create-pending-whole-${assignmentPolicy}`,
        series: plan,
        bookings: [
          automaticBooking(
            plan,
            0,
            "auto-occurrence-1",
            assignmentPolicy,
          ),
          automaticBooking(
            plan,
            1,
            "auto-occurrence-2",
            assignmentPolicy,
          ),
        ],
      });
      const replacementIds = [
        `pending-whole-${assignmentPolicy.toLowerCase()}-new-1`,
        `pending-whole-${assignmentPolicy.toLowerCase()}-new-2`,
      ];

      await expect(service.editWhole(fixture.activeContext, {
        auditEntryId: `audit-pending-whole-${assignmentPolicy}`,
        bookingSeriesId: plan.bookingSeriesId,
        changedInstant: "2026-07-16T01:00:00.000Z",
        durationMinutes: 60,
        idempotencyKey: `pending-whole-${assignmentPolicy}`,
        replacements: replacementIds.map((bookingId, index) => (
          pendingAssignmentReplacement(
            plan,
            index,
            bookingId,
            `auto-occurrence-${index + 1}`,
            assignmentPolicy,
          )
        )),
      })).resolves.toMatchObject({ category: "VALUE" });

      const replacementRows = await fixture.dataSource.getRepository(
        "ReserbaseBooking",
      ).find({
        where: {
          organizationId: "organization-a",
          bookingId: In(replacementIds),
        },
        order: { bookingId: "ASC" },
      });
      expect(replacementRows).toHaveLength(2);
      expect(replacementRows).toEqual(expect.arrayContaining([
        expect.objectContaining({
          status: "PENDING",
          unmetRequirements: JSON.stringify(["auto-resource"]),
        }),
        expect.objectContaining({
          status: "PENDING",
          unmetRequirements: JSON.stringify(["auto-resource"]),
        }),
      ]));
      const allocationRows = await fixture.dataSource.getRepository(
        "ReserbaseBookingAllocation",
      ).find({
        where: {
          organizationId: "organization-a",
          bookingId: In(replacementIds),
        },
      });
      if (assignmentPolicy === "ASSIGN_AT_APPROVAL") {
        expect(allocationRows).toHaveLength(2);
        expect(allocationRows.every(({ targetKind, targetId }) => (
          targetKind === "RESOURCE_POOL" && targetId === "auto-pool"
        ))).toBe(true);
      } else {
        expect(allocationRows).toEqual([]);
      }
    },
  );

  test("plans pending and concrete whole-series replacements per member", async () => {
    const fixture = await createFixture();
    await configureAutomaticSeries(
      fixture,
      ["auto-a"],
      "ASSIGN_AT_APPROVAL",
    );
    const plan = createAutomaticPlan("series-mixed-assignment-phase", 2);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(fixture.activeContext, {
      auditEntryId: "audit-create-mixed-assignment-phase",
      idempotencyKey: "create-mixed-assignment-phase",
      series: plan,
      bookings: [
        automaticBooking(
          plan,
          0,
          "auto-occurrence-1",
          "ASSIGN_AT_APPROVAL",
        ),
        automaticBooking(
          plan,
          1,
          "auto-occurrence-2",
          "ASSIGN_AT_APPROVAL",
        ),
      ],
    });
    await fixture.dataSource.getRepository("ReserbaseBooking").update({
      organizationId: "organization-a",
      bookingId: `${plan.bookingSeriesId}-booking-2`,
    }, {
      status: "CONFIRMED",
      unmetRequirements: JSON.stringify([]),
    });
    await fixture.dataSource.getRepository("ReserbaseBookingAllocation").update({
      organizationId: "organization-a",
      bookingId: `${plan.bookingSeriesId}-booking-2`,
    }, {
      targetKind: "RESOURCE",
      targetId: "auto-a",
    });
    const pendingReplacement = pendingAssignmentReplacement(
      plan,
      0,
      "mixed-assignment-pending-new",
      "auto-occurrence-1",
      "ASSIGN_AT_APPROVAL",
    );
    const concreteTemplate = pendingAssignmentReplacement(
      plan,
      1,
      "mixed-assignment-concrete-new",
      "auto-occurrence-2",
      "ASSIGN_AT_APPROVAL",
    );
    const concreteReplacement = {
      ...concreteTemplate,
      allocations: core.createInventoryAllocationInputs(
        concreteTemplate.allocations.map((allocation) => ({
          ...allocation,
          targetKind: "RESOURCE",
          targetId: "auto-a",
        })),
      ),
    };

    await expect(service.editWhole(fixture.activeContext, {
      auditEntryId: "audit-mixed-assignment-phase",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      durationMinutes: 60,
      idempotencyKey: "mixed-assignment-phase",
      replacements: [pendingReplacement, concreteReplacement],
    })).resolves.toMatchObject({ category: "VALUE" });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "mixed-assignment-pending-new",
      })).resolves.toMatchObject({
        status: "PENDING",
        unmetRequirements: JSON.stringify(["auto-resource"]),
      });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "mixed-assignment-pending-new",
      })).resolves.toMatchObject({ targetKind: "RESOURCE_POOL" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "mixed-assignment-concrete-new",
      })).resolves.toMatchObject({
        status: "CONFIRMED",
        unmetRequirements: JSON.stringify([]),
      });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "mixed-assignment-concrete-new",
      })).resolves.toMatchObject({
        targetKind: "RESOURCE",
        targetId: "auto-a",
      });
  });

  test("admits exactly one concurrent series for the same limited resource", async () => {
    const fixture = await createFixture();
    await configureAutomaticSeries(fixture, ["auto-a"]);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const planA = createAutomaticPlan("series-concurrent-a", 1);
    const planB = createAutomaticPlan("series-concurrent-b", 1);
    const outcomes = await Promise.allSettled([
      service.create(fixture.activeContext, {
        auditEntryId: "audit-concurrent-a",
        idempotencyKey: "concurrent-a",
        series: planA,
        bookings: [automaticBooking(planA, 0)],
      }),
      service.create(fixture.activeContext, {
        auditEntryId: "audit-concurrent-b",
        idempotencyKey: "concurrent-b",
        series: planB,
        bookings: [automaticBooking(planB, 0)],
      }),
    ]);

    expect(outcomes.map((outcome) => outcome.status === "fulfilled"
      ? { status: outcome.status }
      : {
          status: outcome.status,
          code: (outcome.reason as { code?: unknown }).code,
          message: (outcome.reason as { message?: unknown }).message,
        }).sort((left, right) => left.status.localeCompare(right.status)))
      .toEqual([
        { status: "fulfilled" },
        {
          status: "rejected",
          code: "INVENTORY_CAPACITY_CONFLICT",
          message: "Requested inventory capacity is unavailable.",
        },
      ]);
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.filter((outcome): outcome is PromiseRejectedResult => (
      outcome.status === "rejected"
    ));
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({
      code: "INVENTORY_CAPACITY_CONFLICT",
    });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
  });

  test("retries the complete operation without duplicate state or audit", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-retry");
    const input = createInput(plan, ["occurrence-1", "occurrence-2", "occurrence-3"]);
    let probes = 0;
    const service = serviceFactory()({
      dataSource: fixture.dataSource,
      retryOptions: {
        baseDelayMilliseconds: 0,
        delay: async () => undefined,
        random: () => 0,
      },
      async transactionProbe({ attempt }) {
        probes += 1;
        if (attempt === 1) {
          throw Object.assign(new Error("serialization failure"), {
            code: "40001",
          });
        }
      },
    });

    await expect(service.create(fixture.activeContext, input)).resolves
      .toMatchObject({ category: "CREATED" });
    expect(probes).toBe(2);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .count()).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .count()).resolves.toBe(3);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .count()).resolves.toBe(3);
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .count()).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseOutboxRecord")
      .countBy({ eventId: input.auditEntryId })).resolves.toBe(1);
    await expect(service.create(fixture.activeContext, input)).resolves
      .toMatchObject({ category: "CREATED" });
    await expect(fixture.dataSource.getRepository("ReserbaseOutboxRecord")
      .countBy({ eventId: input.auditEntryId })).resolves.toBe(1);
  });

  test("rolls back a series outbox fragment with the surrounding transaction", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-outbox-rollback", 1);
    const input = createInput(plan, ["occurrence-1"]);
    const service = serviceFactory()({
      dataSource: fixture.dataSource,
      async transactionProbe() { throw new Error("series rollback probe"); },
    });
    await expect(service.create(fixture.activeContext, input)).rejects.toThrow("series rollback probe");
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries").count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry").count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord").count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseOutboxRecord").countBy({ eventId: input.auditEntryId })).resolves.toBe(0);
  });

  test("replaces one occurrence booking and inventory without rewriting neighbors", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-occurrence-replacement");
    const input = createInput(plan, ["occurrence-1", "occurrence-2", "occurrence-3"]);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(fixture.activeContext, input);
    const recurrenceId = plan.occurrences[1]!.recurrenceId;

    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-replace-occurrence",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "replace-occurrence",
      occurrenceAuditEntryId: "audit-replace-override",
      overrideId: "override-replacement",
      recurrenceId,
      replacement: replacementBooking(
        plan,
        1,
        "series-occurrence-replacement-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-occurrence-replacement-booking-2",
      })).resolves.toMatchObject({
        occurrenceId: "occurrence-2",
        recurrenceId,
        status: "CANCELLED",
      });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-occurrence-replacement-booking-new",
      })).resolves.toMatchObject({
        bookingSeriesId: plan.bookingSeriesId,
        occurrenceId: "occurrence-4",
        recurrenceId,
        status: "CONFIRMED",
      });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ occurrenceId: "occurrence-1", reservedQuantity: 1 }),
          expect.objectContaining({ occurrenceId: "occurrence-2", reservedQuantity: 0 }),
          expect.objectContaining({ occurrenceId: "occurrence-3", reservedQuantity: 1 }),
          expect.objectContaining({ occurrenceId: "occurrence-4", reservedQuantity: 1 }),
        ]),
      );
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-occurrence-replacement-booking-new",
      })).resolves.toMatchObject({
        allocationStartAt: new Date("2026-08-10T10:00:00.000Z"),
        allocationEndAt: new Date("2026-08-10T11:00:00.000Z"),
      });
  });

  test("replaces against the same finite occurrence without self-conflict", async () => {
    const fixture = await createFixture();
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-1",
    }, { capacity: 1 });
    await fixture.dataSource.getRepository("ReserbaseResource").update({
      organizationId: "organization-a",
      resourceId: "classroom",
    }, { capacityState: "UNLIMITED", capacityValue: null });
    const plan = createPlan("series-same-occurrence", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1"]),
    );

    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-same-occurrence",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "same-occurrence",
      occurrenceAuditEntryId: "audit-same-occurrence-override",
      overrideId: "override-same-occurrence",
      recurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-same-occurrence-booking-new",
        "occurrence-1",
        "2026-07-20T10:00:00.000Z",
      ),
    })).resolves.toMatchObject({ category: "VALUE" });

    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-1",
      })).resolves.toMatchObject({ reservedQuantity: 1 });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(2);
  });

  test("replaces on the same capacity-one resource without self-conflict", async () => {
    const fixture = await createFixture();
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-1",
    }, { capacityState: "UNLIMITED", capacity: null, reservedQuantity: null });
    await fixture.dataSource.getRepository("ReserbaseResource").update({
      organizationId: "organization-a",
      resourceId: "classroom",
    }, { capacityValue: 1 });
    const plan = createPlan("series-same-resource", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1"]),
    );

    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-same-resource",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "same-resource",
      occurrenceAuditEntryId: "audit-same-resource-override",
      overrideId: "override-same-resource",
      recurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-same-resource-booking-new",
        "occurrence-1",
        "2026-07-20T10:00:00.000Z",
      ),
    })).resolves.toMatchObject({ category: "VALUE" });

    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(2);
  });

  test("preserves a series member carrying a payment intent", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-paid-member", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const input = createInput(plan, ["occurrence-1"]);
    await service.create(fixture.activeContext, input);
    const scope = core.createOrganizationOperationScope(fixture.activeContext);
    await typeormAdapter.createTypeOrmPaymentRepository(fixture.dataSource).createPayment(scope, {
      paymentIntentId: "series-payment",
      bookingId: input.bookings[0]!.bookingId,
      amountMinor: 2_500,
      currency: "USD",
      paymentRequirementId: "payment",
      refundPolicy: "FULL_ONLY",
    });

    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-paid-replacement",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "paid-replacement",
      occurrenceAuditEntryId: "audit-paid-replacement-override",
      overrideId: "override-paid-replacement",
      recurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-paid-member-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    })).rejects.toMatchObject({ code: "PAYMENT_STATE_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").find())
      .resolves.toMatchObject([{ bookingId: input.bookings[0]!.bookingId }]);
  });

  test("derives protected replacement state and ignores injected fields", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-protected-replacement", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const input = createInput(plan, ["occurrence-1"]);
    await service.create(fixture.activeContext, {
      ...input,
      bookings: [{
        ...input.bookings[0]!,
        partySize: 2,
        participantIds: ["customer", "participant"],
        priceSnapshot: { amountMinor: 2_500, currency: "USD" },
        externalIdentifiers: { order: "order-1" },
        metadata: { intake: "preserved" },
      }],
    });
    const replacement = {
      ...replacementBooking(
        plan,
        0,
        "series-protected-replacement-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
      organizationId: "organization-b",
      createdByPrincipalId: "outsider",
      participantIds: ["outsider"],
      partySize: 1,
      serviceOfferingId: "offering-forged",
      scopeNodeId: "other-location",
      bookingSeriesId: "series-forged",
      recurrenceId: "recurrence-forged",
      policySnapshot: core.createBookingLifecyclePolicySnapshot({
        ...policy(),
        cancellationCutoffMinutes: 999,
      }),
      priceSnapshot: { amountMinor: 0, currency: "USD" },
      unmetRequirements: ["forged"],
      holdExpiresInstant: "2026-07-16T01:05:00.000Z",
      externalIdentifiers: { order: "forged" },
      metadata: { intake: "changed" },
      createdInstant: "2026-07-01T00:00:00.000Z",
    } as unknown as SeriesReplacement;

    const edited = await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-protected-replacement",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "protected-replacement",
      occurrenceAuditEntryId: "audit-protected-replacement-override",
      overrideId: "override-protected-replacement",
      recurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement,
    });
    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-protected-replacement",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "protected-replacement",
      occurrenceAuditEntryId: "audit-protected-replacement-override",
      overrideId: "override-protected-replacement",
      recurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-protected-replacement-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    })).resolves.toEqual(edited);

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-protected-replacement-booking-new",
      })).resolves.toMatchObject({
        createdByPrincipalId: "customer",
        serviceOfferingId: "offering-fixed",
        scopeNodeId: "location",
        bookingSeriesId: plan.bookingSeriesId,
        recurrenceId: plan.occurrences[0]!.recurrenceId,
        partySize: 2,
        participantIds: JSON.stringify(["customer", "participant"]),
        policySnapshot: JSON.stringify(policy()),
        priceSnapshot: JSON.stringify({ amountMinor: 2_500, currency: "USD" }),
        unmetRequirements: JSON.stringify([]),
        holdExpiresAt: null,
        externalIdentifiers: JSON.stringify({ order: "order-1" }),
        metadata: JSON.stringify({ intake: "preserved" }),
        createdAt: new Date("2026-07-16T01:00:00.000Z"),
      });
  });

  test("preserves satisfied lifecycle requirements in replacement history", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-satisfied-requirement", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const input = createInput(plan, ["occurrence-1"]);
    const lifecyclePolicy = core.createBookingLifecyclePolicySnapshot({
      ...policy(),
      approvalRequirementId: "approval",
      approvalRule: "MANAGER",
    });
    await service.create(fixture.activeContext, {
      ...input,
      bookings: [{
        ...input.bookings[0]!,
        policySnapshot: lifecyclePolicy,
        unmetRequirements: ["approval"],
      }],
    });
    await fixture.dataSource.getRepository("ReserbaseBooking").update({
      organizationId: "organization-a",
      bookingId: "series-satisfied-requirement-booking-1",
    }, {
      status: "CONFIRMED",
      unmetRequirements: JSON.stringify([]),
      updatedAt: new Date("2026-07-16T00:30:00.000Z"),
    });

    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-satisfied-requirement",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "satisfied-requirement",
      occurrenceAuditEntryId: "audit-satisfied-requirement-override",
      overrideId: "override-satisfied-requirement",
      recurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-satisfied-requirement-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-satisfied-requirement-booking-new",
      })).resolves.toMatchObject({
        status: "CONFIRMED",
        policySnapshot: JSON.stringify(lifecyclePolicy),
        unmetRequirements: JSON.stringify([]),
      });
  });

  test("uses rescheduling cutoff and never cancellation cutoff for replacement", async () => {
    const fixture = await createFixture();
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const allowedPlan = createPlan("series-cancellation-cutoff", 1);
    const allowed = createInput(allowedPlan, ["occurrence-1"]);
    await service.create(fixture.activeContext, {
      ...allowed,
      bookings: [{
        ...allowed.bookings[0]!,
        policySnapshot: core.createBookingLifecyclePolicySnapshot({
          ...policy(),
          cancellationCutoffMinutes: 100_000,
          reschedulingCutoffMinutes: 0,
        }),
      }],
    });
    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-cancellation-cutoff",
      bookingSeriesId: allowedPlan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "cancellation-cutoff",
      occurrenceAuditEntryId: "audit-cancellation-cutoff-override",
      overrideId: "override-cancellation-cutoff",
      recurrenceId: allowedPlan.occurrences[0]!.recurrenceId,
      replacement: replacementBooking(
        allowedPlan,
        0,
        "series-cancellation-cutoff-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    })).resolves.toMatchObject({ category: "VALUE" });

    const rejectedPlan = createPlan(
      "series-rescheduling-cutoff",
      1,
      "2026-07-27",
    );
    const rejected = createInput(rejectedPlan, ["occurrence-2"]);
    await service.create(fixture.activeContext, {
      ...rejected,
      bookings: [{
        ...rejected.bookings[0]!,
        policySnapshot: core.createBookingLifecyclePolicySnapshot({
          ...policy(),
          cancellationCutoffMinutes: null,
          reschedulingCutoffMinutes: 100_000,
        }),
      }],
    });
    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-rescheduling-cutoff",
      bookingSeriesId: rejectedPlan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "rescheduling-cutoff",
      occurrenceAuditEntryId: "audit-rescheduling-cutoff-override",
      overrideId: "override-rescheduling-cutoff",
      recurrenceId: rejectedPlan.occurrences[0]!.recurrenceId,
      replacement: replacementBooking(
        rejectedPlan,
        0,
        "series-rescheduling-cutoff-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    })).rejects.toThrow(/reschedulingCutoffMinutes/);
  });

  test("rejects a replacement that begins before the operation instant", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-replacement-past", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1"]),
    );

    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-replacement-past",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-21T00:00:00.000Z",
      idempotencyKey: "replacement-past",
      occurrenceAuditEntryId: "audit-replacement-past-override",
      overrideId: "override-replacement-past",
      recurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-replacement-past-booking-new",
        "occurrence-1",
        "2026-07-20T10:00:00.000Z",
      ),
    })).rejects.toThrow(/must not precede the reschedule instant/);
  });

  test("excludes one occurrence and releases its inventory", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-occurrence-exclusion");
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1", "occurrence-2", "occurrence-3"]),
    );
    const recurrenceId = plan.occurrences[1]!.recurrenceId;

    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-exclude-occurrence",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "exclude-occurrence",
      occurrenceAuditEntryId: "audit-exclude-override",
      overrideId: "override-exclusion",
      recurrenceId,
      replacement: null,
    });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-occurrence-exclusion-booking-2",
      })).resolves.toMatchObject({ status: "CANCELLED" });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-2",
      })).resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingOccurrenceOverride",
    ).findOneByOrFail({
      organizationId: "organization-a",
      overrideId: "override-exclusion",
    })).resolves.toMatchObject({ kind: "EXCLUSION", recurrenceId });
  });

  test("rolls back an occurrence replacement when target inventory conflicts", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-occurrence-rollback");
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1", "occurrence-2", "occurrence-3"]),
    );
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-4",
    }, { reservedQuantity: 2 });
    const recurrenceId = plan.occurrences[1]!.recurrenceId;

    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-replace-conflict",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "replace-conflict",
      occurrenceAuditEntryId: "audit-replace-conflict-override",
      overrideId: "override-conflict",
      recurrenceId,
      replacement: replacementBooking(
        plan,
        1,
        "series-occurrence-rollback-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-occurrence-rollback-booking-2",
      })).resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(3);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ occurrenceId: "occurrence-2", reservedQuantity: 1 }),
          expect.objectContaining({ occurrenceId: "occurrence-4", reservedQuantity: 2 }),
        ]),
      );
    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingOccurrenceOverride",
    ).countBy({ organizationId: "organization-a" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
  });

  test("rolls back replacement when another booking owns target capacity", async () => {
    const fixture = await createFixture();
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-1",
    }, { capacityState: "UNLIMITED", capacity: null, reservedQuantity: null });
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-4",
    }, { capacityState: "UNLIMITED", capacity: null, reservedQuantity: null });
    await fixture.dataSource.getRepository("ReserbaseResource").update({
      organizationId: "organization-a",
      resourceId: "classroom",
    }, { capacityValue: 1 });
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const originalPlan = createPlan("series-external-resource-conflict", 1);
    await service.create(
      fixture.activeContext,
      createInput(originalPlan, ["occurrence-1"]),
    );
    const blockerPlan = createPlan(
      "series-external-resource-blocker",
      1,
      "2026-08-10",
    );
    await service.create(
      fixture.activeContext,
      createInput(blockerPlan, ["occurrence-4"]),
    );

    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-external-resource-conflict",
      bookingSeriesId: originalPlan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "external-resource-conflict",
      occurrenceAuditEntryId: "audit-external-resource-conflict-override",
      overrideId: "override-external-resource-conflict",
      recurrenceId: originalPlan.occurrences[0]!.recurrenceId,
      replacement: replacementBooking(
        originalPlan,
        0,
        "series-external-resource-conflict-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            bookingId: "series-external-resource-conflict-booking-1",
            status: "CONFIRMED",
          }),
          expect.objectContaining({
            bookingId: "series-external-resource-blocker-booking-1",
            status: "CONFIRMED",
          }),
        ]),
      );
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(2);
    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingOccurrenceOverride",
    ).countBy({ organizationId: "organization-a" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(2);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(2);
  });

  test("replays an occurrence edit and rejects conflicting key reuse without mutation", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-edit-replay", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1"]),
    );
    const recurrenceId = plan.occurrences[0]!.recurrenceId;
    const edit = {
      auditEntryId: "audit-edit-replay",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "edit-replay",
      occurrenceAuditEntryId: "audit-edit-replay-override",
      overrideId: "override-edit-replay",
      recurrenceId,
      replacement: null,
    } as const;

    const edited = await service.editOccurrence(fixture.activeContext, edit);
    await expect(service.editOccurrence(fixture.activeContext, edit)).resolves
      .toEqual(edited);
    await expect(service.editOccurrence(fixture.activeContext, {
      ...edit,
      replacement: replacementBooking(
        plan,
        0,
        "series-edit-replay-booking-new",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-edit-replay-booking-1",
      })).resolves.toMatchObject({ status: "CANCELLED" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingOccurrenceOverride",
    ).countBy({ organizationId: "organization-a" })).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-1",
      })).resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(3);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(2);
  });

  test("replaces the current projection across repeated edits of one recurrence", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-edit-current", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1"]),
    );
    const recurrenceId = plan.occurrences[0]!.recurrenceId;

    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-edit-current-first",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "edit-current-first",
      occurrenceAuditEntryId: "audit-edit-current-first-override",
      overrideId: "override-edit-current-first",
      recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-edit-current-booking-first",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    });
    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-edit-current-second",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T02:00:00.000Z",
      idempotencyKey: "edit-current-second",
      occurrenceAuditEntryId: "audit-edit-current-second-override",
      overrideId: "override-edit-current-second",
      recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-edit-current-booking-second",
        "occurrence-5",
        "2026-08-17T10:00:00.000Z",
      ),
    });
    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-edit-current-third",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T03:00:00.000Z",
      idempotencyKey: "edit-current-third",
      occurrenceAuditEntryId: "audit-edit-current-third-override",
      overrideId: "override-edit-current-third",
      recurrenceId,
      replacement: null,
    });

    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingOccurrenceOverride",
    ).findBy({
      organizationId: "organization-a",
      bookingSeriesId: plan.bookingSeriesId,
    })).resolves.toEqual([
      expect.objectContaining({
        kind: "EXCLUSION",
        overrideId: "override-edit-current-third",
        recurrenceId,
      }),
    ]);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").find({
      where: {
        organizationId: "organization-a",
        bookingSeriesId: plan.bookingSeriesId,
      },
      order: { bookingId: "ASC" },
    })).resolves.toEqual([
      expect.objectContaining({
        bookingId: "series-edit-current-booking-1",
        status: "CANCELLED",
      }),
      expect.objectContaining({
        bookingId: "series-edit-current-booking-first",
        status: "CANCELLED",
      }),
      expect.objectContaining({
        bookingId: "series-edit-current-booking-second",
        status: "CANCELLED",
      }),
    ]);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ occurrenceId: "occurrence-1", reservedQuantity: 0 }),
          expect.objectContaining({ occurrenceId: "occurrence-4", reservedQuantity: 0 }),
          expect.objectContaining({ occurrenceId: "occurrence-5", reservedQuantity: 0 }),
        ]),
      );
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .findOneByOrFail({
        organizationId: "organization-a",
        auditEntryId: "audit-edit-current-third-override",
      })).resolves.toMatchObject({
        targetId: "override-edit-current-third",
        targetType: "booking_occurrence_override",
      });
  });

  test("rolls back a conflicting second edit of one recurrence", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-edit-current-rollback", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1"]),
    );
    const recurrenceId = plan.occurrences[0]!.recurrenceId;
    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-current-rollback-first",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "current-rollback-first",
      occurrenceAuditEntryId: "audit-current-rollback-first-override",
      overrideId: "override-current-rollback-first",
      recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-edit-current-rollback-first",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    });
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-5",
    }, { reservedQuantity: 2 });

    await expect(service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-current-rollback-second",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T02:00:00.000Z",
      idempotencyKey: "current-rollback-second",
      occurrenceAuditEntryId: "audit-current-rollback-second-override",
      overrideId: "override-current-rollback-second",
      recurrenceId,
      replacement: replacementBooking(
        plan,
        0,
        "series-edit-current-rollback-second",
        "occurrence-5",
        "2026-08-17T10:00:00.000Z",
      ),
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });

    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingOccurrenceOverride",
    ).findOneByOrFail({
      organizationId: "organization-a",
      bookingSeriesId: plan.bookingSeriesId,
    })).resolves.toMatchObject({
      kind: "REPLACEMENT",
      overrideId: "override-current-rollback-first",
      recurrenceId,
    });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-edit-current-rollback-first",
      })).resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ occurrenceId: "occurrence-4", reservedQuantity: 1 }),
          expect.objectContaining({ occurrenceId: "occurrence-5", reservedQuantity: 2 }),
        ]),
      );
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(3);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(2);
  });

  test("replaces every active member in one whole-series edit", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-whole-replacement", 2);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1", "occurrence-2"]),
    );
    const replacements = [
      replacementBooking(
        plan,
        0,
        "series-whole-replacement-booking-new-1",
        "occurrence-7",
        "2026-08-31T10:00:00.000Z",
        45,
      ),
      replacementBooking(
        plan,
        1,
        "series-whole-replacement-booking-new-2",
        "occurrence-8",
        "2026-09-07T10:00:00.000Z",
        45,
      ),
    ];

    await service.editWhole(fixture.activeContext, {
      auditEntryId: "audit-whole-replacement",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      durationMinutes: 45,
      idempotencyKey: "whole-replacement",
      replacements,
    });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            bookingId: "series-whole-replacement-booking-1",
            status: "CANCELLED",
          }),
          expect.objectContaining({
            bookingId: "series-whole-replacement-booking-2",
            status: "CANCELLED",
          }),
          expect.objectContaining({
            bookingId: "series-whole-replacement-booking-new-1",
            occurrenceId: "occurrence-7",
            recurrenceId: plan.occurrences[0]!.recurrenceId,
            status: "CONFIRMED",
          }),
          expect.objectContaining({
            bookingId: "series-whole-replacement-booking-new-2",
            occurrenceId: "occurrence-8",
            recurrenceId: plan.occurrences[1]!.recurrenceId,
            status: "CONFIRMED",
          }),
        ]),
      );
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ occurrenceId: "occurrence-1", reservedQuantity: 0 }),
          expect.objectContaining({ occurrenceId: "occurrence-2", reservedQuantity: 0 }),
          expect.objectContaining({ occurrenceId: "occurrence-7", reservedQuantity: 1 }),
          expect.objectContaining({ occurrenceId: "occurrence-8", reservedQuantity: 1 }),
        ]),
      );
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingSeriesId: plan.bookingSeriesId,
      })).resolves.toMatchObject({ durationMinutes: 45 });
  });

  test("changes whole-series duration on the same capacity-one resources", async () => {
    const fixture = await createFixture();
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-1",
    }, { capacity: 1 });
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-2",
    }, { capacity: 1 });
    await fixture.dataSource.getRepository("ReserbaseResource").update({
      organizationId: "organization-a",
      resourceId: "classroom",
    }, { capacityValue: 1 });
    await fixture.dataSource.getRepository("ReserbaseOccurrence").insert([
      {
        organizationId: "organization-a",
        occurrenceId: "occurrence-short-1",
        serviceOfferingId: "offering-fixed",
        scopeNodeId: "location",
        startAt: new Date("2026-07-20T10:00:00.000Z"),
        endAt: new Date("2026-07-20T10:45:00.000Z"),
        timeZone: "UTC",
        state: "PUBLISHED",
        capacityState: "FINITE",
        capacity: 1,
        reservedQuantity: 0,
      },
      {
        organizationId: "organization-a",
        occurrenceId: "occurrence-short-2",
        serviceOfferingId: "offering-fixed",
        scopeNodeId: "location",
        startAt: new Date("2026-07-27T10:00:00.000Z"),
        endAt: new Date("2026-07-27T10:45:00.000Z"),
        timeZone: "UTC",
        state: "PUBLISHED",
        capacityState: "FINITE",
        capacity: 1,
        reservedQuantity: 0,
      },
    ]);
    const plan = createPlan("series-whole-same-resource", 2);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1", "occurrence-2"]),
    );

    await expect(service.editWhole(fixture.activeContext, {
      auditEntryId: "audit-whole-same-resource",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      durationMinutes: 45,
      idempotencyKey: "whole-same-resource",
      replacements: [
        replacementBooking(
          plan,
          0,
          "series-whole-same-resource-booking-new-1",
          "occurrence-short-1",
          "2026-07-20T10:00:00.000Z",
          45,
        ),
        replacementBooking(
          plan,
          1,
          "series-whole-same-resource-booking-new-2",
          "occurrence-short-2",
          "2026-07-27T10:00:00.000Z",
          45,
        ),
      ],
    })).resolves.toMatchObject({ category: "VALUE" });

    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(4);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ occurrenceId: "occurrence-1", reservedQuantity: 0 }),
          expect.objectContaining({ occurrenceId: "occurrence-2", reservedQuantity: 0 }),
          expect.objectContaining({
            occurrenceId: "occurrence-short-1",
            reservedQuantity: 1,
          }),
          expect.objectContaining({
            occurrenceId: "occurrence-short-2",
            reservedQuantity: 1,
          }),
        ]),
      );
  });

  test("keeps replacement pairs when current booking identifiers sort differently", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-reversed-current-ids", 2);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const input = createInput(plan, ["occurrence-1", "occurrence-2"]);
    await service.create(fixture.activeContext, {
      ...input,
      bookings: [
        { ...input.bookings[0]!, bookingId: "z-current-booking" },
        { ...input.bookings[1]!, bookingId: "a-current-booking" },
      ],
    });

    await service.editWhole(fixture.activeContext, {
      auditEntryId: "audit-reversed-current-ids",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      durationMinutes: 45,
      idempotencyKey: "reversed-current-ids",
      replacements: [
        replacementBooking(
          plan,
          0,
          "replacement-for-first-recurrence",
          "occurrence-7",
          "2026-08-31T10:00:00.000Z",
          45,
        ),
        replacementBooking(
          plan,
          1,
          "replacement-for-second-recurrence",
          "occurrence-8",
          "2026-09-07T10:00:00.000Z",
          45,
        ),
      ],
    });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "replacement-for-first-recurrence",
      })).resolves.toMatchObject({
        recurrenceId: plan.occurrences[0]!.recurrenceId,
      });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "replacement-for-second-recurrence",
      })).resolves.toMatchObject({
        recurrenceId: plan.occurrences[1]!.recurrenceId,
      });
  });

  test("rolls back a whole-series edit when any replacement conflicts", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-whole-rollback", 2);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1", "occurrence-2"]),
    );
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-8",
    }, { reservedQuantity: 2 });

    await expect(service.editWhole(fixture.activeContext, {
      auditEntryId: "audit-whole-conflict",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      durationMinutes: 45,
      idempotencyKey: "whole-conflict",
      replacements: [
        replacementBooking(
          plan,
          0,
          "series-whole-rollback-booking-new-1",
          "occurrence-7",
          "2026-08-31T10:00:00.000Z",
          45,
        ),
        replacementBooking(
          plan,
          1,
          "series-whole-rollback-booking-new-2",
          "occurrence-8",
          "2026-09-07T10:00:00.000Z",
          45,
        ),
      ],
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });

    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            bookingId: "series-whole-rollback-booking-1",
            status: "CONFIRMED",
          }),
          expect.objectContaining({
            bookingId: "series-whole-rollback-booking-2",
            status: "CONFIRMED",
          }),
        ]),
      );
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(2);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findBy({ organizationId: "organization-a" })).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ occurrenceId: "occurrence-1", reservedQuantity: 1 }),
          expect.objectContaining({ occurrenceId: "occurrence-2", reservedQuantity: 1 }),
          expect.objectContaining({ occurrenceId: "occurrence-7", reservedQuantity: 0 }),
          expect.objectContaining({ occurrenceId: "occurrence-8", reservedQuantity: 2 }),
        ]),
      );
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingSeriesId: plan.bookingSeriesId,
      })).resolves.toMatchObject({ durationMinutes: 60 });
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(1);
  });

  test("splits at the first recurrence with finite metadata on both segments", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-forward-first");
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1", "occurrence-2", "occurrence-3"]),
    );
    const firstRecurrenceId = plan.occurrences[0]!.recurrenceId;

    await service.editForward(fixture.activeContext, {
      auditEntryId: "audit-forward-first",
      bookingSeriesId: plan.bookingSeriesId,
      idempotencyKey: "forward-first",
      newBookingSeriesId: "series-forward-first-new",
      occurrenceAuditEntryId: "audit-forward-first-override",
      overrideId: "override-forward-first",
      recurrenceId: firstRecurrenceId,
    });

    const original = await fixture.dataSource.getRepository(
      "ReserbaseBookingSeries",
    ).findOneByOrFail({
      organizationId: "organization-a",
      bookingSeriesId: plan.bookingSeriesId,
    });
    const forward = await fixture.dataSource.getRepository(
      "ReserbaseBookingSeries",
    ).findOneByOrFail({
      organizationId: "organization-a",
      bookingSeriesId: "series-forward-first-new",
    });
    expect(original).toMatchObject({
      firstLocalDate: "2026-07-20",
      firstRecurrenceId,
      lastRecurrenceId: firstRecurrenceId,
    });
    expect(JSON.parse(original.recurrenceRule as string)).toMatchObject({
      boundary: { kind: "COUNT", count: 1 },
    });
    expect(JSON.parse(original.exclusions as string)).toEqual([
      firstRecurrenceId,
    ]);
    expect(forward).toMatchObject({
      firstLocalDate: "2026-07-20",
      firstRecurrenceId,
      lastRecurrenceId: plan.occurrences[2]!.recurrenceId,
    });
    expect(JSON.parse(forward.recurrenceRule as string)).toMatchObject({
      boundary: { kind: "COUNT", count: 3 },
    });
    expect(JSON.parse(forward.exclusions as string)).toEqual([]);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingSeriesId: plan.bookingSeriesId,
      status: "CONFIRMED",
    })).resolves.toBe(0);
    const moved = await fixture.dataSource.getRepository("ReserbaseBooking")
      .find({
        where: {
          organizationId: "organization-a",
          bookingSeriesId: "series-forward-first-new",
          status: "CONFIRMED",
        },
        order: { recurrenceId: "ASC" },
      });
    expect(moved.map(({ recurrenceId }) => recurrenceId)).toEqual(
      plan.occurrences.map(({ recurrenceId }) => recurrenceId),
    );
  });

  test("partitions exclusions and recurrence positions across a forward split", async () => {
    const fixture = await createFixture();
    const { exclusions, plan } = createPlanWithExclusions(
      "series-forward-exclusions",
    );
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1", "occurrence-3", "occurrence-5"]),
    );
    const selectedRecurrenceId = plan.occurrences[1]!.recurrenceId;

    await service.editForward(fixture.activeContext, {
      auditEntryId: "audit-forward-exclusions",
      bookingSeriesId: plan.bookingSeriesId,
      idempotencyKey: "forward-exclusions",
      newBookingSeriesId: "series-forward-exclusions-new",
      occurrenceAuditEntryId: "audit-forward-exclusions-override",
      overrideId: "override-forward-exclusions",
      recurrenceId: selectedRecurrenceId,
    });

    const original = await fixture.dataSource.getRepository(
      "ReserbaseBookingSeries",
    ).findOneByOrFail({ bookingSeriesId: plan.bookingSeriesId });
    const forward = await fixture.dataSource.getRepository(
      "ReserbaseBookingSeries",
    ).findOneByOrFail({ bookingSeriesId: "series-forward-exclusions-new" });
    expect(JSON.parse(original.recurrenceRule as string)).toMatchObject({
      boundary: { kind: "COUNT", count: 3 },
    });
    expect(JSON.parse(original.exclusions as string)).toEqual([
      exclusions[0],
      selectedRecurrenceId,
    ]);
    expect(JSON.parse(forward.recurrenceRule as string)).toMatchObject({
      boundary: { kind: "COUNT", count: 3 },
    });
    expect(JSON.parse(forward.exclusions as string)).toEqual([exclusions[1]]);
    expect(forward).toMatchObject({
      firstLocalDate: "2026-08-03",
      firstRecurrenceId: selectedRecurrenceId,
      lastRecurrenceId: plan.occurrences[2]!.recurrenceId,
    });
  });

  test("round-trips multi-week split metadata with stored projections", async () => {
    const fixture = await createFixture();
    const { plan } = createMultiWeekPlan("series-forward-multi-week");
    const occurrenceIds = await insertPlanOccurrences(
      fixture,
      plan,
      "multi-week-occurrence",
    );
    await fixture.dataSource.getRepository("ReserbaseOccurrence").insert({
      organizationId: "organization-a",
      occurrenceId: "multi-week-replacement",
      serviceOfferingId: "offering-fixed",
      scopeNodeId: "location",
      startAt: new Date("2026-09-14T10:00:00.000Z"),
      endAt: new Date("2026-09-14T11:00:00.000Z"),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 2,
      reservedQuantity: 0,
    });
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const create = createInput(plan, occurrenceIds);
    await typeormAdapter.runTypeOrmBookingSeriesTransaction(
      fixture.dataSource,
      async (manager) => {
        const options = await typeormAdapter.prepareTypeOrmBookingSeriesCreate(
          fixture.dataSource,
          manager,
          "organization-a",
          create.bookings,
        );
        return typeormAdapter.createTypeOrmBookingSeriesRepository(
          fixture.dataSource,
          manager,
          options,
        ).create(fixture.activeContext, {
          series: plan as core.BookingSeriesPlan,
          bookings: create.bookings,
        });
      },
    );
    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-multi-week-replacement",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "multi-week-replacement",
      occurrenceAuditEntryId: "audit-multi-week-replacement-override",
      overrideId: "override-multi-week-replacement",
      recurrenceId: plan.occurrences[1]!.recurrenceId,
      replacement: replacementBooking(
        plan,
        1,
        "series-forward-multi-week-replacement",
        "multi-week-replacement",
        "2026-09-14T10:00:00.000Z",
      ),
    });
    const bookingServiceFactory = (server as unknown as Record<string, unknown>)
      .createBookingService as (input: Readonly<{
        dataSource: DataSource;
      }>) => Readonly<{
        cancel(context: core.TrustedOrganizationContext, input: Readonly<{
          auditEntryId: string;
          bookingId: string;
          cancelledInstant: string;
          idempotencyKey: string;
          reason: string | null;
        }>): Promise<core.StoredIdempotencyOutcome>;
      }>;
    await bookingServiceFactory({ dataSource: fixture.dataSource }).cancel(
      fixture.activeContext,
      {
        auditEntryId: "audit-multi-week-cancellation",
        bookingId: "series-forward-multi-week-booking-3",
        cancelledInstant: "2026-07-16T01:30:00.000Z",
        idempotencyKey: "multi-week-cancellation",
        reason: "Cancelled before the forward split.",
      },
    );
    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-multi-week-exclusion",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T02:00:00.000Z",
      idempotencyKey: "multi-week-exclusion",
      occurrenceAuditEntryId: "audit-multi-week-exclusion-override",
      overrideId: "override-multi-week-exclusion",
      recurrenceId: plan.occurrences[4]!.recurrenceId,
      replacement: null,
    });
    await service.editForward(fixture.activeContext, {
      auditEntryId: "audit-multi-week-forward",
      bookingSeriesId: plan.bookingSeriesId,
      idempotencyKey: "multi-week-forward",
      newBookingSeriesId: "series-forward-multi-week-new",
      occurrenceAuditEntryId: "audit-multi-week-forward-override",
      overrideId: "override-multi-week-forward",
      recurrenceId: plan.occurrences[3]!.recurrenceId,
    });

    const records = await fixture.dataSource.getRepository(
      "ReserbaseBookingSeries",
    ).find({
      where: { organizationId: "organization-a" },
      order: { bookingSeriesId: "ASC" },
    });
    const roundTrip = (record: (typeof records)[number]) => (
      core.createWeeklyBookingSeriesPlan({
        organizationId: record.organizationId,
        bookingSeriesId: record.bookingSeriesId,
        serviceOfferingId: record.serviceOfferingId,
        scopeNodeId: record.scopeNodeId,
        createdByPrincipalId: record.createdByPrincipalId,
        firstLocalDate: record.firstLocalDate,
        localStartTime: record.localStartTime,
        durationMinutes: record.durationMinutes,
        timeZone: record.timeZone,
        rule: JSON.parse(record.recurrenceRule as string),
        limits: JSON.parse(record.limitsSnapshot as string),
        exclusionRecurrenceIds: JSON.parse(record.exclusions as string),
      })
    );
    const original = roundTrip(records.find(({ bookingSeriesId }) => (
      bookingSeriesId === plan.bookingSeriesId
    ))!);
    const forward = roundTrip(records.find(({ bookingSeriesId }) => (
      bookingSeriesId === "series-forward-multi-week-new"
    ))!);
    expect(original.occurrences.map(({ recurrenceId }) => recurrenceId))
      .toEqual(plan.occurrences.slice(0, 3).map(({ recurrenceId }) => recurrenceId));
    expect(forward.firstLocalDate).toBe("2026-08-03");
    expect(forward.occurrences.map(({ recurrenceId }) => recurrenceId))
      .toEqual(plan.occurrences.slice(3).map(({ recurrenceId }) => recurrenceId));
    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingOccurrenceOverride",
    ).find({
      where: { organizationId: "organization-a" },
      order: { overrideId: "ASC" },
    })).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({
        bookingSeriesId: plan.bookingSeriesId,
        overrideId: "override-multi-week-replacement",
      }),
      expect.objectContaining({
        bookingSeriesId: "series-forward-multi-week-new",
        overrideId: "override-multi-week-exclusion",
      }),
      expect.objectContaining({
        bookingSeriesId: plan.bookingSeriesId,
        overrideId: "override-multi-week-forward",
      }),
    ]));
  });

  test("enforces participant, administrator, and scoped manager edit authority", async () => {
    const fixture = await createFixture();
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    const participantPlan = createPlan(
      "series-participant-edit",
      1,
      "2026-07-20",
    );
    await service.create(
      fixture.activeContext,
      createInput(participantPlan, ["occurrence-1"]),
    );
    await expect(service.editOccurrence(context("participant"), {
      auditEntryId: "audit-participant-edit",
      bookingSeriesId: participantPlan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "participant-edit",
      occurrenceAuditEntryId: "audit-participant-override",
      overrideId: "override-participant",
      recurrenceId: participantPlan.occurrences[0]!.recurrenceId,
      replacement: null,
    })).resolves.toMatchObject({ category: "VALUE" });

    const managerPlan = createPlan(
      "series-manager-edit",
      1,
      "2026-07-27",
    );
    await service.create(
      fixture.activeContext,
      createInput(managerPlan, ["occurrence-2"]),
    );
    await expect(service.editOccurrence(context("manager"), {
      auditEntryId: "audit-manager-edit",
      bookingSeriesId: managerPlan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "manager-edit",
      occurrenceAuditEntryId: "audit-manager-override",
      overrideId: "override-manager",
      recurrenceId: managerPlan.occurrences[0]!.recurrenceId,
      replacement: null,
    })).resolves.toMatchObject({ category: "VALUE" });

    const administratorPlan = createPlan(
      "series-administrator-edit",
      1,
      "2026-08-10",
    );
    await service.create(
      fixture.activeContext,
      createInput(administratorPlan, ["occurrence-4"]),
    );
    await expect(service.editOccurrence(context("organization-admin"), {
      auditEntryId: "audit-administrator-edit",
      bookingSeriesId: administratorPlan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "administrator-edit",
      occurrenceAuditEntryId: "audit-administrator-override",
      overrideId: "override-administrator",
      recurrenceId: administratorPlan.occurrences[0]!.recurrenceId,
      replacement: null,
    })).resolves.toMatchObject({ category: "VALUE" });

    const distantManagerPlan = createPlan(
      "series-distant-manager-edit",
      1,
      "2026-08-17",
    );
    await service.create(
      fixture.activeContext,
      createInput(distantManagerPlan, ["occurrence-5"]),
    );
    await expect(service.editOccurrence(context("distant-manager"), {
      auditEntryId: "audit-distant-manager-edit",
      bookingSeriesId: distantManagerPlan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "distant-manager-edit",
      occurrenceAuditEntryId: "audit-distant-manager-override",
      overrideId: "override-distant-manager",
      recurrenceId: distantManagerPlan.occurrences[0]!.recurrenceId,
      replacement: null,
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-distant-manager-edit-booking-1",
      })).resolves.toMatchObject({ status: "CONFIRMED" });

    const protectedPlan = createPlan(
      "series-protected-edit",
      1,
      "2026-08-03",
    );
    await service.create(
      fixture.activeContext,
      createInput(protectedPlan, ["occurrence-3"]),
    );
    const protectedInput = {
      auditEntryId: "audit-protected-edit",
      bookingSeriesId: protectedPlan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "protected-edit",
      occurrenceAuditEntryId: "audit-protected-override",
      overrideId: "override-protected",
      recurrenceId: protectedPlan.occurrences[0]!.recurrenceId,
      replacement: null,
    } as const;
    await expect(service.editOccurrence(
      context("outsider"),
      protectedInput,
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(service.editOccurrence(
      context("outsider", "organization-b"),
      { ...protectedInput, idempotencyKey: "protected-cross-tenant" },
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-protected-edit-booking-1",
      })).resolves.toMatchObject({ status: "CONFIRMED" });
  });

  test("restricts replacement resource changes to scoped management", async () => {
    const fixture = await createFixture();
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(
      fixture.dataSource,
    );
    await tenancy.resources.insert(fixture.activeContext, {
      resourceId: "other-classroom",
      primaryScopeNodeId: "location",
      additionalScopeNodeIds: [],
      displayName: "Other classroom",
      capacity: { state: "VALUE", value: 4 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
    await typeormAdapter.createTypeOrmScheduleRepository(fixture.dataSource)
      .replace(
        fixture.activeContext,
        core.createScheduleOwnerReference({
          kind: "RESOURCE",
          ownerId: "other-classroom",
        }),
        schedule(),
      );
    const plan = createPlan("series-resource-authority", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1"]),
    );
    const replacement = replacementBooking(
      plan,
      0,
      "series-resource-authority-booking-new",
      "occurrence-4",
      "2026-08-10T10:00:00.000Z",
    );
    const changedTarget = {
      ...replacement,
      allocations: core.createInventoryAllocationInputs(
        replacement.allocations.map((allocation) => ({
          ...allocation,
          targetId: "other-classroom",
        })),
      ),
    };
    const edit = {
      auditEntryId: "audit-resource-authority",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "resource-authority",
      occurrenceAuditEntryId: "audit-resource-authority-override",
      overrideId: "override-resource-authority",
      recurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement: changedTarget,
    } as const;

    await expect(service.editOccurrence(fixture.activeContext, edit)).rejects
      .toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
    await expect(service.editOccurrence(context("participant"), {
      ...edit,
      idempotencyKey: "resource-authority-participant",
    })).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
    await expect(service.editOccurrence(context("manager"), {
      ...edit,
      idempotencyKey: "resource-authority-manager",
    })).resolves.toMatchObject({ category: "VALUE" });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "series-resource-authority-booking-new",
      })).resolves.toMatchObject({ targetId: "other-classroom" });
  });

  test("authorizes exhausted whole-series edits from historical scope", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-exhausted-authority", 1);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(
      fixture.activeContext,
      createInput(plan, ["occurrence-1"]),
    );
    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-exhaust-series",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "exhaust-series",
      occurrenceAuditEntryId: "audit-exhaust-series-override",
      overrideId: "override-exhaust-series",
      recurrenceId: plan.occurrences[0]!.recurrenceId,
      replacement: null,
    });
    const wholeInput = {
      auditEntryId: "audit-exhausted-outsider",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T02:00:00.000Z",
      durationMinutes: 45,
      idempotencyKey: "exhausted-outsider",
      replacements: [],
    } as const;

    await expect(service.editWhole(
      context("outsider"),
      wholeInput,
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(service.editWhole(context("distant-manager"), {
      ...wholeInput,
      auditEntryId: "audit-exhausted-distant-manager",
      idempotencyKey: "exhausted-distant-manager",
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(service.editWhole(context("organization-admin"), {
      ...wholeInput,
      auditEntryId: "audit-exhausted-administrator",
      idempotencyKey: "exhausted-administrator",
    })).resolves.toMatchObject({ category: "VALUE" });
    await expect(service.editWhole(fixture.activeContext, {
      ...wholeInput,
      auditEntryId: "audit-exhausted-creator",
      durationMinutes: 30,
      idempotencyKey: "exhausted-creator",
    })).resolves.toMatchObject({ category: "VALUE" });
  });

  test("persists occurrence, forward, and whole-series edits with audit records", async () => {
    const fixture = await createFixture();
    const plan = createPlan("series-edits");
    const input = createInput(plan, ["occurrence-1", "occurrence-2", "occurrence-3"]);
    const service = serviceFactory()({ dataSource: fixture.dataSource });
    await service.create(fixture.activeContext, input);

    const second = plan.occurrences[1]!.recurrenceId;
    await service.editOccurrence(fixture.activeContext, {
      auditEntryId: "audit-edit-occurrence",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T01:00:00.000Z",
      idempotencyKey: "edit-occurrence",
      occurrenceAuditEntryId: "audit-override-occurrence",
      overrideId: "override-occurrence",
      recurrenceId: second,
      replacement: replacementBooking(
        plan,
        1,
        "series-edits-booking-replacement",
        "occurrence-4",
        "2026-08-10T10:00:00.000Z",
      ),
    });
    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingOccurrenceOverride",
    ).findOneByOrFail({ overrideId: "override-occurrence" })).resolves
      .toMatchObject({
        bookingSeriesId: plan.bookingSeriesId,
        kind: "REPLACEMENT",
        recurrenceId: second,
      });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ bookingSeriesId: plan.bookingSeriesId })).resolves.toBe(4);

    await service.editForward(fixture.activeContext, {
      auditEntryId: "audit-edit-forward",
      bookingSeriesId: plan.bookingSeriesId,
      idempotencyKey: "edit-forward",
      newBookingSeriesId: "series-edits-forward",
      occurrenceAuditEntryId: "audit-override-forward",
      overrideId: "override-forward",
      recurrenceId: second,
    });
    const moved = await fixture.dataSource.getRepository("ReserbaseBooking")
      .find({ where: { bookingSeriesId: "series-edits-forward" } });
    expect(moved.map(({ recurrenceId }) => recurrenceId).sort()).toEqual(
      plan.occurrences.slice(1).map(({ recurrenceId }) => recurrenceId).sort(),
    );

    await service.editWhole(fixture.activeContext, {
      auditEntryId: "audit-edit-whole",
      bookingSeriesId: "series-edits-forward",
      changedInstant: "2026-07-16T02:00:00.000Z",
      durationMinutes: 45,
      idempotencyKey: "edit-whole",
      replacements: [
        replacementBooking(
            plan,
            1,
            "series-edits-forward-booking-new-1",
            "occurrence-7",
            "2026-08-31T10:00:00.000Z",
            45,
          ),
        replacementBooking(
            plan,
            2,
            "series-edits-forward-booking-new-2",
            "occurrence-8",
            "2026-09-07T10:00:00.000Z",
            45,
          ),
      ],
    });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingSeries")
      .findOneByOrFail({ bookingSeriesId: "series-edits-forward" })).resolves
      .toMatchObject({ durationMinutes: 45 });
    const stable = await fixture.dataSource.getRepository("ReserbaseBooking")
      .find({
        where: {
          bookingSeriesId: "series-edits-forward",
          status: "CONFIRMED",
        },
      });
    expect(stable.map(({ recurrenceId }) => recurrenceId).sort()).toEqual(
      plan.occurrences.slice(1).map(({ recurrenceId }) => recurrenceId).sort(),
    );

    const audits = await fixture.dataSource.getRepository("ReserbaseAuditEntry")
      .find({ order: { auditEntryId: "ASC" } });
    expect(audits.map(({ action }) => action)).toEqual(expect.arrayContaining([
      "booking_series.created",
      "booking_series.occurrence.edited",
      "booking_series.occurrence.override.recorded",
      "booking_series.forward.edited",
      "booking_series.forward.override.recorded",
      "booking_series.whole.edited",
    ]));
    expect(audits).toHaveLength(6);
    const outbox = await fixture.dataSource.getRepository("ReserbaseOutboxRecord")
      .find({ order: { eventType: "ASC" } });
    const releases = outbox.filter(({ jobId }) => jobId === server.WAITLIST_PROMOTION_JOB_ID);
    expect(releases.map(({ payload }) => JSON.parse(payload).target.occurrenceId).sort())
      .toEqual(["occurrence-2", "occurrence-3", "occurrence-4"]);
    const seriesEvents = outbox.filter(({ jobId }) => jobId !== server.WAITLIST_PROMOTION_JOB_ID);
    expect(seriesEvents.map(({ eventType, aggregateId }) => ({ eventType, aggregateId })))
      .toEqual([
        { eventType: "booking_series.created", aggregateId: plan.bookingSeriesId },
        { eventType: "booking_series.forward.edited", aggregateId: "series-edits-forward" },
        { eventType: "booking_series.occurrence.edited", aggregateId: plan.bookingSeriesId },
        { eventType: "booking_series.whole.edited", aggregateId: "series-edits-forward" },
      ]);
    for (const row of seriesEvents) {
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual([
        "bookingCount",
        "bookingIdsDigest",
        "recurrenceCount",
        "recurrenceIdsDigest",
        "resultingBookingSeriesId",
      ]);
      expect(payload.bookingIdsDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(payload.recurrenceIdsDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(row.payload.length).toBeLessThan(1_024);
    }
  });
});

test("persists the finite CalDAV series in the booking transaction and leaves it unchanged on rollback", async () => {
  const { createDavRouter } = await import("@reserbase/caldav");
  const { dataSource, activeContext } = await createFixture();
  const plan = createPlan("series-ical-projection");
  let interrupt = false;
  const service = server.createBookingSeriesService({
    dataSource,
    calendarBasePath: "/reserbase/dav",
    async transactionProbe() {
      if (interrupt) throw new Error("stop before commit");
    },
  });
  await service.create(activeContext, createInput(
    plan, ["occurrence-1", "occurrence-2", "occurrence-3"],
  ) as never);
  const store = typeormAdapter.createTypeOrmCalendarRepository(dataSource);
  const calendar = { principalId: "customer", organizationId: "organization-a" };
  const firstProjection = (await store.list(calendar))[0]!;
  expect(firstProjection.sequence).toBe(0);
  expect(firstProjection.content).toContain("RRULE:FREQ=WEEKLY");
  expect(firstProjection.content.match(/BEGIN:VEVENT/g)).toHaveLength(1);
  const mutation = {
    auditEntryId: "calendar-exclude-audit",
    bookingSeriesId: plan.bookingSeriesId,
    changedInstant: (await typeormAdapter.readDatabaseTime(dataSource.manager)).toISOString(),
    idempotencyKey: "calendar-exclude-key",
    occurrenceAuditEntryId: "calendar-override-audit",
    overrideId: "calendar-override",
    recurrenceId: plan.occurrences[1]!.recurrenceId,
    replacement: null,
  };
  interrupt = true;
  await expect(service.editOccurrence(activeContext, mutation)).rejects.toThrow("stop before commit");
  expect((await store.list(calendar))[0]).toEqual(firstProjection);
  interrupt = false;
  await service.editOccurrence(activeContext, mutation);

  const current = (await store.list(calendar))[0]!;
  expect(current).toMatchObject({ uid: firstProjection.uid, href: firstProjection.href, sequence: 1 });
  expect(current.etag).not.toBe(firstProjection.etag);
  expect(current.content).toContain("EXDATE:");
  expect((await store.changes(calendar)).changes).toEqual([
    expect.objectContaining({ deleted: false, href: current.href, etag: current.etag, sequence: 2 }),
  ]);

  const router = createDavRouter({
    basePath: "/reserbase/dav",
    store,
    async authenticate() {
      return { ...calendar, credentialId: "credential", scopes: ["calendar:read", "calendar:write"] };
    },
    async rateLimit() { return true; },
    isReadOnlyHref: (href) => href === current.href,
    bookings: {
      async create() { throw new Error("unexpected create"); },
      async reschedule() { throw new Error("unexpected reschedule"); },
      async cancel() { throw new Error("unexpected cancellation"); },
    },
  });
  const url = `https://academy.example${current.href}`;
  const response = await router.handle(new Request(url));
  expect(response?.status).toBe(200);
  expect(await response?.text()).toBe(current.content);
  const rejected = await router.handle(new Request(url, {
    method: "DELETE", headers: { "if-match": current.etag },
  }));
  expect(rejected?.status).toBe(403);
  expect((await store.list(calendar))[0]).toEqual(current);
});

test("typed finite series creation reclaims expired holds for all members", async () => {
  const { dataSource, activeContext } = await createFixture();
  const single = server.createBookingService({ dataSource });
  const series = serviceFactory()({ dataSource });
  const plan = createPlan("typed-series-expiry", 2);
  const command = createInput(plan, ["occurrence-1", "occurrence-2"]);
  const members = command.bookings.map((member) => ({ ...member, partySize: 2, allocations: [] }));
  for (const [index, member] of members.entries()) {
    await single.create(activeContext, {
      auditEntryId: `audit-typed-series-hold-${index}`,
      idempotencyKey: `typed-series-hold-${index}`,
      booking: {
        ...member, bookingId: `typed-series-hold-${index}`, bookingSeriesId: null,
        recurrenceId: null, holdExpiresInstant: "2026-07-16T00:01:00.000Z",
      },
    });
  }
  useFixedDatabaseTime(dataSource, "2026-07-16T00:01:00.000Z");
  const result = await series.create(activeContext, { ...command, bookings: members });
  expect(result.category).toBe("CREATED");
  await expect(series.create(activeContext, { ...command, bookings: members })).resolves.toEqual(result);
  await expect(dataSource.getRepository("ReserbaseAuditEntry")
    .countBy({ action: "booking.hold.expired" })).resolves.toBe(2);
});

test.each(["occurrence", "whole"] as const)(
  "rejects a held %s series replacement at the database deadline",
  async (kind) => {
    const { activeContext, dataSource } = await createFixture();
    const service = serviceFactory()({ dataSource });
    const plan = createPlan(`held-${kind}-series`, 1);
    const command = createInput(plan, ["occurrence-1"]);
    const holdExpiresInstant = core.requireUtcInstant("2026-07-16T00:01:00.000Z");
    await service.create(activeContext, {
      ...command,
      bookings: command.bookings.map((member) => ({ ...member, holdExpiresInstant })),
    });
    useFixedDatabaseTime(dataSource, holdExpiresInstant);

    const replacement = replacementBooking(
      plan, 0, "expired-series-replacement", "occurrence-4", "2026-08-10T10:00:00.000Z",
    );
    const edit = {
      auditEntryId: "expired-series-edit-audit", bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T00:00:30.000Z", idempotencyKey: "expired-series-edit",
    };
    const occurrence = dataSource.getRepository("ReserbaseOccurrence");
    const counters = () => occurrence.find({
      select: { occurrenceId: true, reservedQuantity: true },
      where: { occurrenceId: In(["occurrence-1", "occurrence-4"]) },
      order: { occurrenceId: "ASC" },
    });
    const snapshot = await counters();
    const audit = dataSource.getRepository("ReserbaseAuditEntry");
    const outbox = dataSource.getRepository("ReserbaseOutboxRecord");
    const counts = [await audit.count(), await outbox.count()];

    await expect(kind === "occurrence"
      ? service.editOccurrence(activeContext, {
          ...edit, occurrenceAuditEntryId: "expired-series-override-audit", overrideId: "expired-series-override",
          recurrenceId: plan.occurrences[0]!.recurrenceId, replacement,
        })
      : service.editWhole(activeContext, { ...edit, durationMinutes: 60, replacements: [replacement] }),
    ).rejects.toThrow("Booking hold has expired.");
    const bookingRows = dataSource.getRepository("ReserbaseBooking");
    await expect(bookingRows.findBy({ bookingSeriesId: plan.bookingSeriesId })).resolves.toEqual([
      expect.objectContaining({ bookingId: command.bookings[0]!.bookingId, status: "HOLD" }),
    ]);
    await expect(counters()).resolves.toEqual(snapshot);
    expect([await audit.count(), await outbox.count()]).toEqual(counts);
    await expect(dataSource.getRepository("ReserbaseBookingOccurrenceOverride").count()).resolves.toBe(0);
  },
);

test.each(["occurrence", "whole"] as const)(
  "typed %s series edit reclaims destination inventory",
  async (kind) => {
    const { dataSource, activeContext } = await createFixture();
    const single = server.createBookingService({ dataSource });
    const series = serviceFactory()({ dataSource });
    const plan = createPlan(`typed-${kind}-expiry`, 1);
    const command = createInput(plan, ["occurrence-1"]);
    await series.create(activeContext, command);
    const destination = createPlan(`typed-${kind}-hold-plan`, 1, "2026-08-10");
    await single.create(activeContext, {
      auditEntryId: "audit-destination-hold",
      idempotencyKey: "destination-hold-key",
      booking: {
        ...booking(destination, 0, "occurrence-4"),
        bookingId: "destination-hold",
        bookingSeriesId: null,
        recurrenceId: null,
        partySize: 2,
        allocations: [],
        holdExpiresInstant: "2026-07-16T00:01:00.000Z",
      },
    });
    useFixedDatabaseTime(dataSource, "2026-07-16T00:01:00.000Z");

    const replacement = replacementBooking(
      plan, 0, "destination-replacement", "occurrence-4", "2026-08-10T10:00:00.000Z",
    );
    const edit = {
      auditEntryId: "audit-typed-series-move",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T00:02:00.000Z",
      idempotencyKey: "typed-series-move",
    };
    const move = () => kind === "occurrence"
      ? series.editOccurrence(activeContext, {
          ...edit,
          occurrenceAuditEntryId: "audit-typed-series-override",
          overrideId: "typed-series-override",
          recurrenceId: plan.occurrences[0]!.recurrenceId,
          replacement,
        })
      : series.editWhole(activeContext, { ...edit, durationMinutes: 60, replacements: [replacement] });
    const result = await move();
    expect(result.category).toBe("VALUE");
    await expect(move()).resolves.toEqual(result);
    await expect(dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "destination-hold" }))
      .resolves.toMatchObject({ status: "EXPIRED" });
    await expect(dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-4" }))
      .resolves.toMatchObject({ reservedQuantity: 1 });
  },
);

test("finite series expiry and every member reservation commit or roll back together", async () => {
  const { dataSource, activeContext } = await createFixture();
  const single = server.createBookingService({ dataSource });
  const series = server.createBookingSeriesService({
    dataSource, expiredHoldActorPrincipalId: "manager",
  });
  const plan = createPlan("series-expiry-fixture", 2);
  async function reserve(id: string, index: number, expiring: boolean) {
    const occurrenceId = `occurrence-${index + 1}`;
    await single.create(activeContext, {
      auditEntryId: `audit-${id}`,
      booking: {
        ...booking(plan, index, occurrenceId),
        bookingId: id,
        bookingSeriesId: null,
        recurrenceId: null,
        partySize: 2,
        allocations: [],
        holdExpiresInstant: expiring ? "2026-07-16T00:01:00.000Z" : null,
      },
      idempotencyKey: `seed-${id}`,
    });
  }
  await reserve("series-target-expiring-hold", 0, true);
  await reserve("series-target-live-booking", 1, false);
  useFixedDatabaseTime(dataSource, "2026-07-16T00:01:00.000Z");

  function createSeries(idempotencyKey: string) {
    return series.createPublic(activeContext, {
      serviceOfferingId: "offering-fixed",
      firstLocalDate: "2026-07-20",
      localStartTime: "10:00",
      durationMinutes: 60,
      timeZone: "UTC",
      recurrence: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1],
        boundary: { kind: "COUNT", count: 2 },
      },
      exclusionRecurrenceIds: [],
      occurrenceIds: ["occurrence-1", "occurrence-2"],
      partySize: 2,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey,
    });
  }
  const bookings = dataSource.getRepository("ReserbaseBooking");
  const audit = dataSource.getRepository("ReserbaseAuditEntry");
  const occurrences = dataSource.getRepository("ReserbaseOccurrence");
  const tenant = { organizationId: "organization-a" };
  await expect(createSeries("blocked-series-expiry")).rejects.toMatchObject({
    code: "INVENTORY_CAPACITY_CONFLICT",
  });
  await expect(bookings.findOneByOrFail({ ...tenant, bookingId: "series-target-expiring-hold" }))
    .resolves.toMatchObject({ status: "HOLD" });
  await expect(audit.countBy({ ...tenant, action: "booking.hold.expired" })).resolves.toBe(0);
  await expect(dataSource.getRepository("ReserbaseBookingSeries").countBy(tenant)).resolves.toBe(0);

  await single.cancelPublic(activeContext, {
    bookingId: "series-target-live-booking",
    reason: null,
    idempotencyKey: "unblock-series-expiry",
  });
  await expect(createSeries("accepted-series-expiry")).resolves.toMatchObject({
    category: "CREATED",
  });
  await expect(bookings.findOneByOrFail({ ...tenant, bookingId: "series-target-expiring-hold" }))
    .resolves.toMatchObject({ status: "EXPIRED" });
  await expect(audit.findOneByOrFail({ ...tenant, action: "booking.hold.expired" }))
    .resolves.toMatchObject({ actorPrincipalId: "manager", requestId: activeContext.requestId });
  for (const occurrenceId of ["occurrence-1", "occurrence-2"]) {
    await expect(occurrences.findOneByOrFail({ ...tenant, occurrenceId }))
      .resolves.toMatchObject({ reservedQuantity: 2 });
  }
});

test("ordinary member cancellation excludes its recurrence and makes replay a calendar no-op", async () => {
  const { dataSource, activeContext } = await createFixture();
  const calendarBasePath = "/reserbase/dav";
  const series = server.createBookingSeriesService({ dataSource, calendarBasePath });
  const bookings = server.createBookingService({ dataSource, calendarBasePath });
  const plan = createPlan("series-ordinary-cancellation", 2);
  const input = createInput(plan, ["occurrence-1", "occurrence-2"]) as never;
  const created = await series.create(activeContext, input);
  const { bookingIds } = created.payload as { bookingIds: string[] };
  const store = typeormAdapter.createTypeOrmCalendarRepository(dataSource);
  const calendar = { principalId: "customer", organizationId: "organization-a" };
  const original = (await store.list(calendar))[0]!;
  const command = { bookingId: bookingIds[0], reason: null, idempotencyKey: "ordinary-series-cancel" };

  const cancelled = await bookings.cancelPublic(activeContext, command);
  const changed = (await store.list(calendar))[0]!;
  expect(changed.uid).toBe(original.uid);
  expect(changed.etag).not.toBe(original.etag);
  expect(changed.sequence).toBe(1);
  expect(changed.content).toContain("RRULE:FREQ=WEEKLY");
  expect(changed.content).toContain("EXDATE:20260720T100000Z");
  await expect(bookings.cancelPublic(activeContext, command)).resolves.toEqual(cancelled);
  expect(await store.list(calendar)).toEqual([changed]);

  await bookings.cancelPublic(activeContext, {
    bookingId: bookingIds[1], reason: null, idempotencyKey: "ordinary-series-final-cancel",
  });
  expect(await store.list(calendar)).toEqual([]);
  expect(await store.changes(calendar)).toMatchObject({
    changes: [{ deleted: true, href: original.href, sequence: 3 }],
    token: "urn:reserbase:sync:3",
  });
});

test("prepares each new recurring booking transactionally and skips preparation on replay", async () => {
  const { dataSource, activeContext } = await createFixture();
  let fail = true;
  let calls = 0;
  let writes = 0;
  await dataSource.query("CREATE TABLE fixture_booking_facts (booking_id varchar(64) PRIMARY KEY)");
  const preparePublicCreation: server.PublicBookingCreationPreparation = async ({
    manager, offering, extensionData,
  }) => {
    expect(manager.queryRunner?.isTransactionActive).toBe(true);
    expect(offering.serviceOfferingId).toBe("offering-fixed");
    const reference = extensionData?.fixture;
    if (typeof reference !== "string") {
      throw new core.StableError("BOOKING_FACTS_REQUIRED", "Booking facts are required.");
    }
    calls++;
    return {
      externalIdentifiers: { reference },
      async persist(bookingId) {
        const row = await manager.getRepository("ReserbaseBooking").findOneByOrFail({ bookingId });
        expect(JSON.parse(row.externalIdentifiers)).toEqual({ reference });
        await manager.query("INSERT INTO fixture_booking_facts VALUES (?)", [bookingId]);
        writes++;
        if (fail && writes === 2) throw new Error("host persistence failed");
      },
    };
  };
  const service = server.createBookingSeriesService({ dataSource, preparePublicCreation });
  const rawSingle = server.createBookingService({ dataSource, preparePublicCreation });
  const rawPlan = createPlan("series-requires-host-facts", 2);
  await expect(service.create(activeContext, createInput(
    rawPlan, ["occurrence-1", "occurrence-2"],
  ) as never)).rejects.toMatchObject({ code: "BOOKING_FACTS_REQUIRED" });
  await expect(rawSingle.create(activeContext, {
    auditEntryId: "single-requires-host-facts",
    booking: {
      ...booking(rawPlan, 0, "occurrence-1"),
      bookingSeriesId: null,
      recurrenceId: null,
    },
    idempotencyKey: "single-requires-host-facts",
  })).rejects.toMatchObject({ code: "BOOKING_FACTS_REQUIRED" });
  const command = {
    serviceOfferingId: "offering-fixed",
    firstLocalDate: "2026-07-20",
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    recurrence: {
      frequency: "WEEKLY" as const,
      intervalWeeks: 1,
      byWeekday: [1],
      boundary: { kind: "COUNT" as const, count: 2 },
    },
    exclusionRecurrenceIds: [],
    occurrenceIds: ["occurrence-1", "occurrence-2"],
    partySize: 1,
    participantIds: [],
    resourceSelections: [],
    idempotencyKey: "transactional-series-preparation",
  };
  await expect(service.createPublic(activeContext, command)).rejects.toMatchObject({
    code: "BOOKING_FACTS_REQUIRED",
  });
  const prepared = { ...command, extensionData: { fixture: "host-reference" } };
  await expect(service.createPublic(activeContext, prepared)).rejects.toThrow("host persistence failed");
  for (const entity of ["ReserbaseBookingSeries", "ReserbaseBooking", "ReserbaseIdempotencyRecord"]) {
    await expect(dataSource.getRepository(entity).count()).resolves.toBe(0);
  }
  expect(await dataSource.query("SELECT * FROM fixture_booking_facts")).toEqual([]);
  fail = false;
  const result = await service.createPublic(activeContext, prepared);
  expect(result.category).toBe("CREATED");
  await expect(service.createPublic(activeContext, prepared)).resolves.toEqual(result);
  expect(calls).toBe(4);
  await expect(service.createPublic(activeContext, {
    ...prepared, extensionData: { fixture: "changed-reference" },
  })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

  const payload = result.payload as Readonly<{ bookingSeriesId: string; recurrenceIds: readonly string[] }>;
  const replacement = {
    bookingSeriesId: payload.bookingSeriesId,
    selectedRecurrenceId: payload.recurrenceIds[0]!,
    replacement: { kind: "FIXED_OCCURRENCE" as const, occurrenceId: "occurrence-1" },
    resourceSelections: [],
    idempotencyKey: "transactional-replacement-preparation",
  };
  await expect(service.editOccurrencePublic(activeContext, replacement)).rejects.toMatchObject({
    code: "BOOKING_FACTS_REQUIRED",
  });
  await expect(service.editOccurrencePublic(activeContext, {
    ...replacement, extensionData: { fixture: "replacement-reference" },
  })).resolves.toMatchObject({ category: "VALUE" });
  expect(await dataSource.query("SELECT * FROM fixture_booking_facts")).toHaveLength(3);

  const whole = {
    bookingSeriesId: payload.bookingSeriesId,
    durationMinutes: 60,
    resourceSelections: [],
    idempotencyKey: "transactional-whole-preparation",
  };
  await expect(service.editWholePublic(activeContext, whole)).rejects.toMatchObject({
    code: "BOOKING_FACTS_REQUIRED",
  });
  await expect(service.editWholePublic(activeContext, {
    ...whole, extensionData: { fixture: "whole-reference" },
  })).resolves.toMatchObject({ category: "VALUE" });
  expect(await dataSource.query("SELECT * FROM fixture_booking_facts")).toHaveLength(5);
});

test.each([
  ["series", "exclusion"],
  ["ordinary", "exclusion"],
  ["series", "move"],
] as const)(
  "promotes an eligible %s waitlist entry after a committed series %s",
  async (queue, change) => {
    const variant = process.env.RESERBASE_STAGE5_WAITLIST_VARIANT;
    const { dataSource, activeContext } = await createFixture(
      variant === "postgres" || variant === "mysql-database" || variant === "mysql-prefix"
        ? variant
        : undefined,
    );
    if (variant !== undefined) expect(dataSource.options.type).toBe(variant === "postgres" ? "postgres" : "mysql");
    const plan = createPlan("series-waitlist-release", 1);
    const service = serviceFactory()({ dataSource });
    await service.create(activeContext, createInput(plan, ["occurrence-1"]));
    const recurrenceId = plan.occurrences[0]!.recurrenceId;
    const waitlist = typeormAdapter.createTypeOrmWaitlistRepository(dataSource);
    const customer = context("participant");
    const target = core.createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: plan.serviceOfferingId,
      scopeNodeId: plan.scopeNodeId,
      occurrenceId: "occurrence-1",
      capacityState: "FINITE",
      bookingSeriesId: queue === "series" ? plan.bookingSeriesId : null,
      recurrenceId: queue === "series" ? recurrenceId : null,
    });
    const entry = core.createWaitlistEntry({
      organizationId: activeContext.organizationId,
      waitlistEntryId: "series-release-entry",
      createdByPrincipalId: "participant",
      target,
      quantity: 1,
      promotionPolicy: "FIFO_HOLD",
      state: "WAITING",
      eligibility: { status: "ELIGIBLE" },
      offerExpiresAt: null,
      promotionClaim: null,
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
    });
    await waitlist.insert(customer, entry);
    const laterCustomer = context("outsider");
    const laterTarget = core.createFixedOccurrenceWaitlistTarget({
      ...target,
      bookingSeriesId: queue === "series" ? null : plan.bookingSeriesId,
      recurrenceId: queue === "series" ? null : recurrenceId,
    });
    await waitlist.insert(laterCustomer, core.createWaitlistEntry({
      ...entry,
      waitlistEntryId: "later-series-release-entry",
      createdByPrincipalId: "outsider",
      target: laterTarget,
      createdAt: "2026-07-16T01:00:00.000Z",
      updatedAt: "2026-07-16T01:00:00.000Z",
    }));
    const edit = {
      auditEntryId: "audit-series-release",
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T00:00:00.000Z",
      idempotencyKey: "exclude-series-release",
      occurrenceAuditEntryId: "audit-series-release-override",
      overrideId: "series-release-override",
      recurrenceId,
      replacement: change === "move"
        ? replacementBooking(
          plan, 0, "series-release-replacement", "occurrence-2", "2026-07-27T10:00:00.000Z",
        )
        : null,
    };
    const outbox = dataSource.getRepository("ReserbaseOutboxRecord");
    const jobId = server.WAITLIST_PROMOTION_JOB_ID;
    const rollback = serviceFactory()({
      dataSource,
      transactionProbe() {
        throw new Error("Series release rollback");
      },
    });
    await expect(rollback.editOccurrence(activeContext, edit))
      .rejects.toThrow("Series release rollback");
    await expect(outbox.countBy({ jobId })).resolves.toBe(0);

    const result = await service.editOccurrence(activeContext, edit);
    await expect(service.editOccurrence(activeContext, edit)).resolves.toEqual(result);
    await expect(outbox.countBy({ jobId })).resolves.toBe(1);
    if (queue === "series") {
      const claim = { target, availableQuantity: 1, claimId: "unrelated-series-claim" };
      await expect(waitlist.claimNext(context("manager"), core.createWaitlistPromotionClaimInput(claim)))
        .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
      await expect(waitlist.claimById(context("manager"), core.createWaitlistPromotionClaimByIdInput({
        ...claim,
        waitlistEntryId: entry.waitlistEntryId,
      }))).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    }

    const runner = server.createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
      registry: server.createJobRegistry([server.createWaitlistPromotionJob({
        actorPrincipalId: "manager",
        dataSource,
      })]),
    });
    const run = () => runner.runOnce({
      batchSize: 1,
      attemptLimit: 1,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 10,
      leaseOwner: "series-release-worker",
      jobId,
    });
    await expect(run()).resolves.toMatchObject({ succeeded: 1 });
    await expect(waitlist.findById(customer, "series-release-entry"))
      .resolves.toMatchObject({ state: "OFFERED" });
    await expect(waitlist.findById(laterCustomer, "later-series-release-entry"))
      .resolves.toMatchObject({ state: "WAITING" });
    await expect(run()).resolves.toMatchObject({ succeeded: 0 });
  },
  120_000,
);

test("promotes the fixed occurrence waitlist after ordinary cancellation of a series member", async () => {
  const { dataSource, activeContext } = await createFixture();
  const plan = createPlan("series-member-waitlist", 2);
  const created = await serviceFactory()({ dataSource })
    .create(activeContext, createInput(plan, ["occurrence-1", "occurrence-2"]));
  const { bookingIds } = created.payload as { bookingIds: string[] };
  const customer = context("participant");
  const waitlist = typeormAdapter.createTypeOrmWaitlistRepository(dataSource);
  await waitlist.insert(customer, core.createWaitlistEntry({
    organizationId: customer.organizationId,
    waitlistEntryId: "ordinary-member-waitlist",
    createdByPrincipalId: "participant",
    target: core.createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: plan.serviceOfferingId,
      scopeNodeId: plan.scopeNodeId,
      occurrenceId: "occurrence-1",
      bookingSeriesId: null,
      recurrenceId: null,
      capacityState: "FINITE",
    }),
    quantity: 1,
    promotionPolicy: "FIFO_HOLD",
    state: "WAITING",
    eligibility: { status: "ELIGIBLE" },
    offerExpiresAt: null,
    promotionClaim: null,
    createdAt: "2026-07-14T00:00:00.000Z",
    updatedAt: "2026-07-14T00:00:00.000Z",
  }));
  await server.createBookingService({ dataSource }).cancelPublic(activeContext, {
    bookingId: bookingIds[0]!,
    reason: null,
    idempotencyKey: "ordinary-cancel-waitlist",
  });
  const runner = server.createJobRunner({
    outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
    registry: server.createJobRegistry([server.createWaitlistPromotionJob({ actorPrincipalId: "manager", dataSource })]),
  });
  await expect(runner.runOnce({
    batchSize: 1,
    attemptLimit: 1,
    deadlineMilliseconds: 5_000,
    leaseDurationSeconds: 10,
    leaseOwner: "ordinary-series-release-worker",
    jobId: server.WAITLIST_PROMOTION_JOB_ID,
  })).resolves.toMatchObject({ succeeded: 1 });
  await expect(waitlist.findById(customer, "ordinary-member-waitlist"))
    .resolves.toMatchObject({ state: "OFFERED" });
});

test("does not publish promotions when a whole-series edit swaps occupied occurrences", async () => {
  const { dataSource, activeContext } = await createFixture();
  const plan = createPlan("series-swap-release", 2);
  const service = serviceFactory()({ dataSource });
  await service.create(activeContext, createInput(plan, ["occurrence-1", "occurrence-2"]));
  await service.editWhole(activeContext, {
    auditEntryId: "audit-series-swap-release",
    bookingSeriesId: plan.bookingSeriesId,
    changedInstant: "2026-07-16T00:00:00.000Z",
    durationMinutes: 60,
    idempotencyKey: "series-swap-release",
    replacements: [
      replacementBooking(
        plan, 0, "swap-first", "occurrence-2", plan.occurrences[1]!.startInstant,
      ),
      replacementBooking(
        plan, 1, "swap-second", "occurrence-1", plan.occurrences[0]!.startInstant,
      ),
    ],
  });
  await expect(dataSource.getRepository("ReserbaseOutboxRecord")
    .countBy({ jobId: server.WAITLIST_PROMOTION_JOB_ID })).resolves.toBe(0);
});

test("promotes a party using seats freed by multiple recurrences at one occurrence", async () => {
  const { dataSource, activeContext } = await createFixture();
  const plan = createPlan("series-combined-release", 2);
  const service = serviceFactory()({ dataSource });
  await service.create(activeContext, createInput(plan, ["occurrence-1", "occurrence-2"]));
  await service.editOccurrence(activeContext, {
    auditEntryId: "audit-series-combined-move",
    bookingSeriesId: plan.bookingSeriesId,
    changedInstant: "2026-07-16T00:00:00.000Z",
    idempotencyKey: "series-combined-move",
    occurrenceAuditEntryId: "audit-series-combined-move-override",
    overrideId: "series-combined-move",
    recurrenceId: plan.occurrences[0]!.recurrenceId,
    replacement: replacementBooking(plan, 0, "combined-at-second", "occurrence-2", plan.occurrences[1]!.startInstant),
  });
  const waitlist = typeormAdapter.createTypeOrmWaitlistRepository(dataSource);
  const customer = context("participant");
  await waitlist.insert(customer, core.createWaitlistEntry({
    organizationId: activeContext.organizationId,
    waitlistEntryId: "combined-release-party",
    createdByPrincipalId: "participant",
    target: core.createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: plan.serviceOfferingId,
      scopeNodeId: plan.scopeNodeId,
      occurrenceId: "occurrence-2",
      capacityState: "FINITE",
      bookingSeriesId: null,
      recurrenceId: null,
    }),
    quantity: 2,
    promotionPolicy: "FIFO_HOLD",
    state: "WAITING",
    eligibility: { status: "ELIGIBLE" },
    offerExpiresAt: null,
    promotionClaim: null,
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  }));
  await service.editWhole(activeContext, {
    auditEntryId: "audit-combined-release",
    bookingSeriesId: plan.bookingSeriesId,
    changedInstant: "2026-07-16T00:00:00.000Z",
    durationMinutes: 60,
    idempotencyKey: "combined-release",
    replacements: [
      replacementBooking(plan, 0, "combined-first", "occurrence-3", "2026-08-03T10:00:00.000Z"),
      replacementBooking(plan, 1, "combined-second", "occurrence-4", "2026-08-10T10:00:00.000Z"),
    ],
  });
  const jobId = server.WAITLIST_PROMOTION_JOB_ID;
  await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({ jobId })).resolves.toBe(2);
  const runner = server.createJobRunner({
    outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
    registry: server.createJobRegistry([server.createWaitlistPromotionJob({ actorPrincipalId: "manager", dataSource })]),
  });
  await expect(runner.runOnce({
    batchSize: 2,
    attemptLimit: 1,
    deadlineMilliseconds: 5_000,
    leaseDurationSeconds: 10,
    leaseOwner: "combined-release-worker",
    jobId,
  })).resolves.toMatchObject({ succeeded: 2 });
  await expect(waitlist.findById(customer, "combined-release-party"))
    .resolves.toMatchObject({ state: "OFFERED" });
});

test("promotes an existing recurrence queue after splitting and excluding its member", async () => {
  const { dataSource, activeContext } = await createFixture();
  const plan = createPlan("series-waitlist-split", 2);
  const service = serviceFactory()({ dataSource });
  await service.create(activeContext, createInput(plan, ["occurrence-1", "occurrence-2"]));
  const recurrenceId = plan.occurrences[1]!.recurrenceId;
  const waitlist = typeormAdapter.createTypeOrmWaitlistRepository(dataSource);
  const customer = context("participant");
  await waitlist.insert(customer, core.createWaitlistEntry({
    organizationId: activeContext.organizationId,
    waitlistEntryId: "split-release-entry",
    createdByPrincipalId: "participant",
    target: core.createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: plan.serviceOfferingId,
      scopeNodeId: plan.scopeNodeId,
      occurrenceId: "occurrence-2",
      capacityState: "FINITE",
      bookingSeriesId: plan.bookingSeriesId,
      recurrenceId,
    }),
    quantity: 1,
    promotionPolicy: "FIFO_HOLD",
    state: "WAITING",
    eligibility: { status: "ELIGIBLE" },
    offerExpiresAt: null,
    promotionClaim: null,
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  }));
  const newBookingSeriesId = "series-waitlist-split-forward";
  await service.editForward(activeContext, {
    auditEntryId: "audit-series-waitlist-split",
    bookingSeriesId: plan.bookingSeriesId,
    newBookingSeriesId,
    idempotencyKey: "series-waitlist-split",
    occurrenceAuditEntryId: "audit-series-waitlist-split-override",
    overrideId: "series-waitlist-split",
    recurrenceId,
  });
  await service.editOccurrence(activeContext, {
    auditEntryId: "audit-series-waitlist-split-exclusion",
    bookingSeriesId: newBookingSeriesId,
    changedInstant: "2026-07-16T00:00:00.000Z",
    idempotencyKey: "series-waitlist-split-exclusion",
    occurrenceAuditEntryId: "audit-series-waitlist-split-exclusion-override",
    overrideId: "series-waitlist-split-exclusion",
    recurrenceId,
    replacement: null,
  });
  const jobId = server.WAITLIST_PROMOTION_JOB_ID;
  const runner = server.createJobRunner({
    outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
    registry: server.createJobRegistry([server.createWaitlistPromotionJob({ actorPrincipalId: "manager", dataSource })]),
  });
  await expect(runner.runOnce({
    batchSize: 1,
    attemptLimit: 1,
    deadlineMilliseconds: 5_000,
    leaseDurationSeconds: 10,
    leaseOwner: "split-release-worker",
    jobId,
  })).resolves.toMatchObject({ succeeded: 1 });
  await expect(waitlist.findById(customer, "split-release-entry")).resolves.toMatchObject({
    state: "OFFERED",
    target: { bookingSeriesId: newBookingSeriesId, recurrenceId },
  });
});

test("promotes a historical queue when one occurrence releases more than 64 recurrence interests", async () => {
  const fixture = await createFixture();
  const { dataSource, activeContext } = fixture;
  const plan = createPlan("series-large-group-release", 65);
  const service = serviceFactory()({ dataSource });
  const originalIds = await insertPlanOccurrences(fixture, plan, "large-group-original");
  const occurrences = dataSource.getRepository("ReserbaseOccurrence");
  await occurrences.update({ occurrenceId: In(originalIds) }, {
    capacityState: "UNLIMITED",
    capacity: null,
    reservedQuantity: null,
  });
  await occurrences.update({ occurrenceId: "occurrence-1" }, { capacity: 65 });
  await typeormAdapter.createTypeOrmScheduleRepository(dataSource).replace(
    activeContext,
    core.createScheduleOwnerReference({ kind: "OFFERING", ownerId: plan.serviceOfferingId }),
    schedule(1_051_200),
  );
  const input = createInput(plan, originalIds);
  await service.create(activeContext, {
    ...input,
    bookings: input.bookings.map((member) => ({ ...member, allocations: [] })),
  });
  const edit = {
    bookingSeriesId: plan.bookingSeriesId,
    changedInstant: "2026-07-16T00:00:00.000Z",
    durationMinutes: 60,
  };
  await service.editWhole(activeContext, {
    ...edit,
    auditEntryId: "audit-large-group-consolidate",
    idempotencyKey: "large-group-consolidate",
    replacements: plan.occurrences.map((_, index) => ({
      ...replacementBooking(plan, index, `large-group-consolidate-${index}`, "occurrence-1", plan.occurrences[0]!.startInstant),
      allocations: [],
    })),
  });

  const customer = context("participant");
  const waitlist = typeormAdapter.createTypeOrmWaitlistRepository(dataSource);
  await waitlist.insert(customer, core.createWaitlistEntry({
    organizationId: activeContext.organizationId,
    waitlistEntryId: "large-group-last-interest",
    createdByPrincipalId: "participant",
    target: core.createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: plan.serviceOfferingId,
      scopeNodeId: plan.scopeNodeId,
      occurrenceId: "occurrence-1",
      capacityState: "FINITE",
      bookingSeriesId: plan.bookingSeriesId,
      recurrenceId: plan.occurrences[64]!.recurrenceId,
    }),
    quantity: 1,
    promotionPolicy: "FIFO_HOLD",
    state: "WAITING",
    eligibility: { status: "ELIGIBLE" },
    offerExpiresAt: null,
    promotionClaim: null,
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  }));
  const releaseEdit = {
    ...edit,
    auditEntryId: "audit-large-group-release",
    idempotencyKey: "large-group-release",
    replacements: plan.occurrences.map((member, index) => ({
      ...replacementBooking(plan, index, `large-group-release-${index}`, originalIds[index]!, member.startInstant),
      allocations: [],
    })),
  };
  const result = await service.editWhole(activeContext, releaseEdit);
  await expect(service.editWhole(activeContext, releaseEdit)).resolves.toEqual(result);
  await expect(service.editWhole(activeContext, {
    ...releaseEdit,
    replacements: [
      ...releaseEdit.replacements.slice(0, 64),
      { ...releaseEdit.replacements[64]!, bookingId: "large-group-changed-replay" },
    ],
  })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const jobId = server.WAITLIST_PROMOTION_JOB_ID;
  const records = await dataSource.getRepository("ReserbaseOutboxRecord").findBy({ jobId });
  expect(records).toHaveLength(1);
  expect(JSON.parse(records[0]!.payload)).toMatchObject({ releasedQuantity: 65 });
  expect(Buffer.byteLength(records[0]!.payload)).toBeLessThan(1_024);
  const runner = server.createJobRunner({
    outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
    registry: server.createJobRegistry([server.createWaitlistPromotionJob({ actorPrincipalId: "manager", dataSource })]),
  });
  await expect(runner.runOnce({
    batchSize: 1,
    attemptLimit: 1,
    deadlineMilliseconds: 5_000,
    leaseDurationSeconds: 10,
    leaseOwner: "large-group-release-worker",
    jobId,
  })).resolves.toMatchObject({ succeeded: 1 });
  await expect(waitlist.findById(customer, "large-group-last-interest"))
    .resolves.toMatchObject({ state: "OFFERED" });
});

test("series release includes earlier matching history and excludes other series and physical times", async () => {
  const { dataSource, activeContext } = await createFixture();
  const plan = createPlan("series-physical-fifo", 2);
  const otherSeries = createPlan("unrelated-physical-fifo", 1);
  const service = serviceFactory()({ dataSource });
  await service.create(activeContext, createInput(plan, ["occurrence-1", "occurrence-2"]));
  await service.create(activeContext, createInput(otherSeries, ["occurrence-1"]));
  const customer = context("participant");
  const waitlist = typeormAdapter.createTypeOrmWaitlistRepository(dataSource);
  const join = (waitlistEntryId: string, series: SeriesPlan, occurrenceId: string, createdAt: string) => (
    waitlist.insert(customer, core.createWaitlistEntry({
      organizationId: activeContext.organizationId,
      waitlistEntryId,
      createdByPrincipalId: "participant",
      target: core.createFixedOccurrenceWaitlistTarget({
        kind: "FIXED_OCCURRENCE",
        serviceOfferingId: series.serviceOfferingId,
        scopeNodeId: series.scopeNodeId,
        occurrenceId,
        capacityState: "FINITE",
        bookingSeriesId: series.bookingSeriesId,
        recurrenceId: series.occurrences[0]!.recurrenceId,
      }),
      quantity: 1,
      promotionPolicy: "FIFO_HOLD",
      state: "WAITING",
      eligibility: { status: "ELIGIBLE" },
      offerExpiresAt: null,
      promotionClaim: null,
      createdAt,
      updatedAt: createdAt,
    }))
  );
  const move = (index: number, newOccurrenceNumber: 1 | 3 | 4, startInstant: string) => {
    const moveId = `physical-fifo-move-${index}-${newOccurrenceNumber}`;
    return service.editOccurrence(activeContext, {
      auditEntryId: `audit-${moveId}`,
      bookingSeriesId: plan.bookingSeriesId,
      changedInstant: "2026-07-16T00:00:00.000Z",
      idempotencyKey: moveId,
      occurrenceAuditEntryId: `audit-override-${moveId}`,
      overrideId: moveId,
      recurrenceId: plan.occurrences[index]!.recurrenceId,
      replacement: replacementBooking(plan, index, moveId, `occurrence-${newOccurrenceNumber}`, startInstant),
    });
  };
  await join("other-series-older-entry", otherSeries, "occurrence-1", "2026-07-15T00:00:00.000Z");
  await join("matching-history-entry", plan, "occurrence-1", "2026-07-15T00:03:00.000Z");
  await move(0, 3, "2026-08-03T10:00:00.000Z");
  await join("other-time-older-entry", plan, "occurrence-3", "2026-07-15T00:01:00.000Z");
  await move(1, 1, plan.occurrences[0]!.startInstant);
  const jobId = server.WAITLIST_PROMOTION_JOB_ID;
  const runner = server.createJobRunner({
    outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
    registry: server.createJobRegistry([server.createWaitlistPromotionJob({ actorPrincipalId: "manager", dataSource })]),
  });
  const run = () => runner.runOnce({
    batchSize: 2,
    attemptLimit: 1,
    deadlineMilliseconds: 5_000,
    leaseDurationSeconds: 10,
    leaseOwner: "physical-fifo-release-worker",
    jobId,
  });
  await expect(run()).resolves.toMatchObject({ succeeded: 2 });
  await expect(waitlist.findById(customer, "matching-history-entry"))
    .resolves.toMatchObject({ state: "WAITING" });
  await move(1, 4, "2026-08-10T10:00:00.000Z");
  await expect(run()).resolves.toMatchObject({ succeeded: 1 });
  await expect(waitlist.findById(customer, "matching-history-entry"))
    .resolves.toMatchObject({ state: "OFFERED" });
  for (const id of ["other-series-older-entry", "other-time-older-entry"]) {
    await expect(waitlist.findById(customer, id)).resolves.toMatchObject({ state: "WAITING" });
  }
});
