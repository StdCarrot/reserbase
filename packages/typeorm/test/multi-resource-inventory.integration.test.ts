import * as core from "@reserbase/core";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test, vi } from "vitest";

import * as typeormAdapter from "../src/index.js";
import { namespaceTableName } from "../src/namespace.js";

type AssignmentPolicy = "ASSIGN_AT_HOLD"
  | "ASSIGN_AT_APPROVAL"
  | "MANUAL_ASSIGNMENT";

type Requirement = Readonly<{
  organizationId: string;
  resourceRequirementId: string;
  serviceOfferingId: string;
  targetKind: "RESOURCE" | "RESOURCE_POOL";
  targetId: string;
  resourceCount: number;
  capacityUnitsPerResource: number;
  customerSelectionAllowed: boolean;
  deferredPoolCapacity: number | null;
  eligibleResourceIds: readonly string[];
}>;

type OfferingPolicy = Readonly<{
  organizationId: string;
  serviceOfferingId: string;
  assignmentPolicy: AssignmentPolicy;
}>;

type ResourceRequirementRepository = Readonly<{
  findByOffering(
    context: core.TrustedOrganizationContext,
    serviceOfferingId: string,
  ): Promise<Readonly<{
    assignmentPolicy: OfferingPolicy;
    requirements: readonly Requirement[];
  }> | null>;
  replace(
    context: core.TrustedOrganizationContext,
    assignmentPolicy: OfferingPolicy,
    requirements: readonly Requirement[],
  ): Promise<Readonly<{
    assignmentPolicy: OfferingPolicy;
    requirements: readonly Requirement[];
  }>>;
}>;

const coreApi = core as unknown as Record<string, unknown>;
const typeormApi = typeormAdapter as unknown as Record<string, unknown>;
const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
  openDataSources.clear();
});

function requireFunction<T extends (...arguments_: never[]) => unknown>(
  value: unknown,
  name: string,
): T {
  if (typeof value !== "function") {
    throw new TypeError(`${name} export is missing.`);
  }
  return value as T;
}

function createRequirement(
  serviceOfferingId: string,
  resourceRequirementId: string,
  targetKind: "RESOURCE" | "RESOURCE_POOL",
  targetId: string,
  overrides: Partial<Requirement> = {},
): Requirement {
  const factory = requireFunction<(
    input: Requirement,
  ) => Requirement>(
    coreApi.createResourceRequirement,
    "createResourceRequirement",
  );
  return factory({
    organizationId: "organization-a",
    resourceRequirementId,
    serviceOfferingId,
    targetKind,
    targetId,
    resourceCount: 1,
    capacityUnitsPerResource: 1,
    customerSelectionAllowed: false,
    deferredPoolCapacity: targetKind === "RESOURCE_POOL" ? 1 : null,
    eligibleResourceIds: targetKind === "RESOURCE_POOL"
      ? ["technician-a", "technician-b"]
      : [],
    ...overrides,
  });
}

function createPolicy(
  serviceOfferingId: string,
  assignmentPolicy: AssignmentPolicy = "ASSIGN_AT_HOLD",
): OfferingPolicy {
  const factory = requireFunction<(
    input: OfferingPolicy,
  ) => OfferingPolicy>(
    coreApi.createOfferingAssignmentPolicy,
    "createOfferingAssignmentPolicy",
  );
  return factory({
    organizationId: "organization-a",
    serviceOfferingId,
    assignmentPolicy,
  });
}

function context(organizationId: string): core.TrustedOrganizationContext {
  return core.requireOrganizationContext(Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId: "principal-shared",
    }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `request-${organizationId}`,
  }));
}

function schedule(timeZone = "UTC") {
  return core.createSchedule({
    timeZone,
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "00:00", endTime: "23:59" }],
    }],
    exceptions: [],
    startIncrementMinutes: 1,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

function scheduleWith(
  overrides: Partial<Parameters<typeof core.createSchedule>[0]>,
) {
  const base = schedule();
  return core.createSchedule({ ...base, ...overrides });
}

type Allocation = Readonly<{
  bookingAllocationId: string;
  resourceRequirementId: string;
  targetKind: "RESOURCE" | "RESOURCE_POOL";
  targetId: string;
  quantity: number;
  allocationStartInstant: string;
  allocationEndInstant: string;
  timeZone: string;
}>;

function allocation(
  bookingId: string,
  resourceRequirementId: string,
  targetKind: "RESOURCE" | "RESOURCE_POOL",
  targetId: string,
): Allocation {
  return {
    bookingAllocationId: `${bookingId}-${resourceRequirementId}`,
    resourceRequirementId,
    targetKind,
    targetId,
    quantity: 1,
    allocationStartInstant: "2026-07-20T10:00:00.000Z",
    allocationEndInstant: "2026-07-20T11:00:00.000Z",
    timeZone: "UTC",
  };
}

function onDemandInput(
  bookingId: string,
  allocations: readonly ReturnType<typeof allocation>[],
  status: "HOLD" | "PENDING" | "CONFIRMED" = "CONFIRMED",
  unmetRequirements: readonly string[] = [],
) {
  return core.createOnDemandReservationInput({
    bookingId,
    serviceOfferingId: "offering-on-demand",
    scopeNodeId: "location",
    startInstant: "2026-07-20T10:00:00.000Z",
    endInstant: "2026-07-20T11:00:00.000Z",
    timeZone: "UTC",
    partySize: 1,
    participantIds: [`participant-${bookingId}`],
    status,
    policySnapshot: { assignment: "ASSIGN_AT_HOLD" },
    priceSnapshot: { amountMinor: 10_000, currency: "USD" },
    unmetRequirements,
    holdExpiresInstant: null,
    externalIdentifiers: {},
    metadata: {},
    allocations,
  });
}

function rangedOnDemandInput(
  bookingId: string,
  resourceRequirementId: string,
  targetId: string,
  startInstant: string,
  endInstant: string,
  timeZone = "UTC",
) {
  const template = {
    ...allocation(
      bookingId,
      resourceRequirementId,
      "RESOURCE",
      targetId,
    ),
    allocationStartInstant: startInstant,
    allocationEndInstant: endInstant,
    timeZone,
  };
  return core.createOnDemandReservationInput({
    ...onDemandInput(bookingId, [template]),
    startInstant,
    endInstant,
    timeZone,
    allocations: [template],
  });
}

function occurrenceInput(
  bookingId: string,
  allocations: readonly ReturnType<typeof allocation>[],
) {
  const factory = requireFunction<(
    input: Record<string, unknown>,
  ) => core.OccurrenceReservationInput>(
    coreApi.createOccurrenceReservationInput,
    "createOccurrenceReservationInput",
  );
  return factory({
    bookingId,
    occurrenceId: "occurrence-one",
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    startInstant: "2026-07-20T10:00:00.000Z",
    endInstant: "2026-07-20T11:00:00.000Z",
    timeZone: "UTC",
    quantity: 1,
    participantIds: [`participant-${bookingId}`],
    policySnapshot: { assignment: "ASSIGN_AT_HOLD" },
    priceSnapshot: { amountMinor: 10_000, currency: "USD" },
    unmetRequirements: [],
    externalIdentifiers: {},
    metadata: {},
    allocations,
  });
}

function createRequirementRepository(
  dataSource: DataSource,
): ResourceRequirementRepository {
  const factory = requireFunction<(
    dataSource: DataSource,
  ) => ResourceRequirementRepository>(
    typeormApi.createTypeOrmResourceRequirementRepository,
    "createTypeOrmResourceRequirementRepository",
  );
  return factory(dataSource);
}

async function insertBlockingAllocation(
  dataSource: DataSource,
  bookingId: string,
  resourceId: string,
) {
  const now = new Date("2026-07-16T00:00:00.000Z");
  await dataSource.getRepository("ReserbaseBooking").insert({
    organizationId: "organization-a",
    bookingId,
    serviceOfferingId: "offering-on-demand",
    scopeNodeId: "location",
    createdByPrincipalId: "principal-shared",
    occurrenceId: null,
    bookingSeriesId: null,
    recurrenceId: null,
    startAt: new Date("2026-07-20T10:00:00.000Z"),
    endAt: new Date("2026-07-20T11:00:00.000Z"),
    timeZone: "UTC",
    partySize: 1,
    participantIds: "[]",
    status: "CONFIRMED",
    policySnapshot: "{}",
    priceSnapshot: "{}",
    unmetRequirements: "[]",
    holdExpiresAt: null,
    cancelledAt: null,
    cancelledByPrincipalId: null,
    cancellationReason: null,
    completedAt: null,
    completedByPrincipalId: null,
    externalIdentifiers: "{}",
    metadata: "{}",
    createdAt: now,
    updatedAt: now,
  });
  await dataSource.getRepository("ReserbaseBookingAllocation").insert({
    organizationId: "organization-a",
    bookingAllocationId: `${bookingId}-allocation`,
    bookingId,
    resourceRequirementId: null,
    targetKind: "RESOURCE",
    targetId: resourceId,
    quantity: 1,
    allocationStartAt: new Date("2026-07-20T10:00:00.000Z"),
    allocationEndAt: new Date("2026-07-20T11:00:00.000Z"),
    timeZone: "UTC",
  });
}

async function createFixture(databaseTimeMode: "FIXED" | "LIVE" = "FIXED") {
  const namespace = typeormAdapter.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "multi_resource_",
  });
  const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(
    namespace,
  );
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: false,
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();

  const contextA = context("organization-a");
  const contextB = context("organization-b");
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  for (const [activeContext, suffix] of [
    [contextA, "a"],
    [contextB, "b"],
  ] as const) {
    await tenancy.systemOrganizations.insert({
      organizationId: activeContext.organizationId,
      displayName: `Organization ${suffix.toUpperCase()}`,
      state: "ACTIVE",
    });
  }
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "principal-shared",
    kind: "principal",
  });
  for (const [activeContext, suffix] of [
    [contextA, "a"],
    [contextB, "b"],
  ] as const) {
    await tenancy.scopeHierarchy.createScope(activeContext, {
      scopeNodeId: "location",
      kind: "LOCATION",
      displayName: "Location",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await tenancy.services.insert(activeContext, {
      serviceId: `service-${suffix}`,
      displayName: "Service",
      state: "ACTIVE",
    });
    for (const [serviceOfferingId, inventoryMode] of [
      ["offering-on-demand", "ON_DEMAND"],
      ["offering-fixed", "FIXED_OCCURRENCE"],
    ] as const) {
      await tenancy.serviceOfferings.insert(activeContext, {
        serviceOfferingId,
        serviceId: `service-${suffix}`,
        scopeNodeId: "location",
        displayName: serviceOfferingId,
        inventoryMode,
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: null,
        state: "ACTIVE",
      });
    }
  }
  for (const resourceId of [
    "bay",
    "classroom",
    "instructor",
    "technician-a",
    "technician-b",
  ]) {
    await tenancy.resources.insert(contextA, {
      resourceId,
      primaryScopeNodeId: "location",
      additionalScopeNodeIds: [],
      displayName: resourceId,
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
  }
  await tenancy.resourcePools.insert(contextA, {
    resourcePoolId: "technicians",
    displayName: "Technicians",
    resourceIds: ["technician-b", "technician-a"],
    state: "ACTIVE",
  });
  const schedules = typeormAdapter.createTypeOrmScheduleRepository(dataSource);
  for (const resourceId of [
    "bay",
    "classroom",
    "instructor",
    "technician-a",
    "technician-b",
  ]) {
    await schedules.replace(
      contextA,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
      schedule(),
    );
  }
  await schedules.replace(
    contextA,
    core.createScheduleOwnerReference({
      kind: "OFFERING",
      ownerId: "offering-fixed",
    }),
    schedule(),
  );
  await dataSource.getRepository("ReserbaseOccurrence").insert({
    organizationId: "organization-a",
    occurrenceId: "occurrence-one",
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    startAt: new Date("2026-07-20T10:00:00.000Z"),
    endAt: new Date("2026-07-20T11:00:00.000Z"),
    timeZone: "UTC",
    state: "PUBLISHED",
    capacityState: "FINITE",
    capacity: 2,
    reservedQuantity: 0,
  });
  const liveDatabaseTime = databaseTimeMode === "LIVE"
    ? observeLiveDatabaseTime(dataSource)
    : undefined;
  const databaseTimeReads = liveDatabaseTime?.canonicalReads
    ?? useFixedDatabaseTime(dataSource, "2026-07-16T00:00:00.000Z");
  return {
    configuration,
    contextA,
    contextB,
    dataSource,
    databaseTimeReads,
    liveDatabaseTimeAliasReads: liveDatabaseTime?.aliasReads ?? (() => 0),
    requirements: createRequirementRepository(dataSource),
  };
}

async function readOnDemandAvailabilityFixture(
  contextA: core.TrustedOrganizationContext,
  dataSource: DataSource,
  cleanupBufferMinutes = 0,
) {
  const schedules = typeormAdapter.createTypeOrmScheduleRepository(dataSource);
  await schedules.replace(
    contextA,
    core.createScheduleOwnerReference({
      kind: "OFFERING",
      ownerId: "offering-on-demand",
    }),
    scheduleWith({
      startIncrementMinutes: 60,
      cleanupBufferMinutes,
      rules: [{
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        intervals: [{ startTime: "10:00", endTime: "12:00" }],
      }],
    }),
  );
  const repository = typeormAdapter.createTypeOrmPublicScheduleAvailabilityRepository(dataSource);
  return async (endLocalDate = "2026-07-20") => (await repository.readAvailability(
    core.createOrganizationOperationScope(contextA),
    {
      serviceOfferingId: "offering-on-demand",
      startLocalDate: "2026-07-20",
      endLocalDate,
      durationMinutes: 60,
      displayTimeZone: "Asia/Seoul",
    },
  )).map(({ startInstant }) => startInstant);
}

test("on-demand availability omits an occupied start until capacity is released", async () => {
  const { contextA, dataSource, requirements } = await createFixture();
  await requirements.replace(contextA, createPolicy("offering-on-demand"), [
    createRequirement("offering-on-demand", "bay-rule", "RESOURCE", "bay"),
  ]);
  const read = await readOnDemandAvailabilityFixture(contextA, dataSource);

  const first = "2026-07-20T10:00:00.000Z";
  const second = "2026-07-20T11:00:00.000Z";
  expect(await read()).toEqual([first, second]);
  await insertBlockingAllocation(dataSource, "occupied", "bay");
  expect(await read()).toEqual([second]);
  const bookings = dataSource.getRepository("ReserbaseBooking");
  const occupied = { organizationId: "organization-a", bookingId: "occupied" };
  await bookings.update(occupied, { status: "CANCELLED" });
  expect(await read()).toEqual([first, second]);
  await bookings.update(occupied, {
    status: "HOLD",
    holdExpiresAt: new Date("2026-07-16T00:00:01.000Z"),
  });
  expect(await read()).toEqual([second]);
  await bookings.update(occupied, {
    holdExpiresAt: new Date("2026-07-16T00:00:00.000Z"),
  });
  expect(await read()).toEqual([first, second]);
});

test("on-demand availability preserves an eligible pool alternative until it fills", async () => {
  const { contextA, dataSource, requirements } = await createFixture();
  await requirements.replace(contextA, createPolicy("offering-on-demand"), [
    createRequirement("offering-on-demand", "tech-rule", "RESOURCE_POOL", "technicians"),
  ]);
  const read = await readOnDemandAvailabilityFixture(contextA, dataSource);
  const first = "2026-07-20T10:00:00.000Z";
  const second = "2026-07-20T11:00:00.000Z";
  await insertBlockingAllocation(dataSource, "first-tech", "technician-a");
  expect(await read()).toEqual([first, second]);
  await insertBlockingAllocation(dataSource, "second-tech", "technician-b");
  expect(await read()).toEqual([second]);
});

test("on-demand availability checks resource setup buffers against adjacent bookings", async () => {
  const { contextA, dataSource, requirements } = await createFixture();
  await requirements.replace(contextA, createPolicy("offering-on-demand"), [
    createRequirement("offering-on-demand", "bay-rule", "RESOURCE", "bay"),
  ]);
  const schedules = typeormAdapter.createTypeOrmScheduleRepository(dataSource);
  await schedules.replace(
    contextA,
    core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
    scheduleWith({ startIncrementMinutes: 60, setupBufferMinutes: 15 }),
  );
  const read = await readOnDemandAvailabilityFixture(contextA, dataSource);
  expect(await read()).toHaveLength(2);
  await insertBlockingAllocation(dataSource, "occupied", "bay");
  expect(await read()).toEqual([]);
});

test("on-demand availability observes capacity reserved for deferred assignment", async () => {
  const { contextA, dataSource, requirements } = await createFixture();
  const offeringId = "offering-on-demand";
  await requirements.replace(contextA, createPolicy(offeringId, "ASSIGN_AT_APPROVAL"), [
    createRequirement(offeringId, "tech-rule", "RESOURCE_POOL", "technicians"),
  ]);
  const read = await readOnDemandAvailabilityFixture(contextA, dataSource, 20);
  const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(dataSource);
  expect(await read()).toHaveLength(2);
  await inventory.reserve(contextA, onDemandInput(
    "approval",
    [allocation("approval", "tech-rule", "RESOURCE_POOL", "technicians")],
    "PENDING",
  ));
  await expect(dataSource.getRepository("ReserbaseBookingAllocation").findOneByOrFail({
    organizationId: "organization-a", bookingId: "approval",
  })).resolves.toMatchObject({ allocationEndAt: new Date("2026-07-20T11:20:00.000Z") });
  expect(await read()).toEqual([]);
});

test("on-demand availability uses bounded database reads across candidate times", async () => {
  const { contextA, dataSource, requirements } = await createFixture();
  await requirements.replace(contextA, createPolicy("offering-on-demand"), [
    createRequirement("offering-on-demand", "bay-rule", "RESOURCE", "bay"),
  ]);
  await typeormAdapter.createTypeOrmScheduleRepository(dataSource).replace(
    contextA,
    core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
    scheduleWith({ startIncrementMinutes: 60 }),
  );
  const read = await readOnDemandAvailabilityFixture(contextA, dataSource);
  const queries = vi.spyOn(dataSource.logger, "logQuery");
  try {
    expect(await read()).toHaveLength(2);
    const dailyQueryCount = queries.mock.calls.length;
    expect(dailyQueryCount).toBeGreaterThan(0);
    queries.mockClear();
    expect(await read("2026-07-26")).toHaveLength(14);
    expect(queries.mock.calls.length).toBe(dailyQueryCount);
    expect(queries.mock.calls.some(([query]) => /\bINSERT\b|FOR UPDATE/i.test(query))).toBe(false);
  } finally {
    queries.mockRestore();
  }
});

function failFirstEligibilityRead(dataSource: DataSource) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  let configuredReads = 0;
  let failed = false;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    let inInventoryTransaction = false;
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      const query = arguments_[0];
      if (
        typeof query === "string"
        && query.trimStart().toUpperCase().startsWith("BEGIN IMMEDIATE")
      ) {
        inInventoryTransaction = true;
      }
      if (
        typeof query === "string"
        && query.includes("resource_requirement_eligibility")
        && query.trimStart().startsWith("SELECT")
        && inInventoryTransaction
      ) {
        configuredReads += 1;
        if (!failed) {
          failed = true;
          throw Object.assign(new Error("transient configured read"), {
            code: "SQLITE_BUSY",
          });
        }
      }
      const result = await originalQuery(...arguments_);
      if (
        typeof query === "string"
        && ["COMMIT", "ROLLBACK"].includes(query.trim().toUpperCase())
      ) {
        inInventoryTransaction = false;
      }
      return result;
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return () => configuredReads;
}

function observeInventoryQueries(dataSource: DataSource) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  const guardTargets: string[] = [];
  let transactionBegins = 0;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      const query = arguments_[0];
      if (typeof query === "string") {
        if (query.trimStart().toUpperCase().startsWith("BEGIN IMMEDIATE")) {
          transactionBegins += 1;
        }
        if (
          query.includes("inventory_guard")
          && query.trimStart().toUpperCase().startsWith("INSERT")
        ) {
          const parameters = arguments_[1] ?? [];
          const target = parameters.find((value: unknown) => (
            typeof value === "string"
            && ["bay", "technician-a", "technician-b"].includes(value)
          ));
          if (typeof target === "string") {
            guardTargets.push(target);
          }
        }
      }
      return originalQuery(...arguments_);
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return Object.freeze({
    guardTargets,
    transactionBegins: () => transactionBegins,
  });
}

function observeLockedConfigurationRows(dataSource: DataSource) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  const tables = new Map([
    [dataSource.getMetadata("ReserbaseServiceOffering").tablePath, "offering"],
    [dataSource.getMetadata("ReserbaseResourceRequirementEligibility").tablePath, "eligibility"],
    [dataSource.getMetadata("ReserbaseResourcePool").tablePath, "pool"],
    [dataSource.getMetadata("ReserbaseResource").tablePath, "resource"],
    [dataSource.getMetadata("ReserbaseResourceScopeAssignment").tablePath, "scope"],
    [dataSource.getMetadata("ReserbaseResourcePoolMembership").tablePath, "membership"],
    [dataSource.getMetadata("ReserbaseScheduleRule").tablePath, "schedule"],
    [dataSource.getMetadata("ReserbaseScheduleException").tablePath, "exception"],
  ] as const);
  const rows = new Map<string, Array<Record<string, unknown>>>();
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    let inInventoryTransaction = false;
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      const query = arguments_[0];
      if (
        typeof query === "string"
        && query.trimStart().toUpperCase().startsWith("BEGIN IMMEDIATE")
      ) {
        inInventoryTransaction = true;
      }
      const result = await originalQuery(...arguments_);
      if (
        typeof query === "string"
        && inInventoryTransaction
        && query.trimStart().toUpperCase().startsWith("SELECT")
      ) {
        for (const [table, label] of tables) {
          if (!query.includes(table)) {
            continue;
          }
          const records = Array.isArray(result)
            ? result
            : typeof result === "object"
                && result !== null
                && "records" in result
                && Array.isArray(result.records)
              ? result.records
              : [];
          const collected = rows.get(label) ?? [];
          collected.push(...records as Array<Record<string, unknown>>);
          rows.set(label, collected);
        }
      }
      if (
        typeof query === "string"
        && ["COMMIT", "ROLLBACK"].includes(query.trim().toUpperCase())
      ) {
        inInventoryTransaction = false;
      }
      return result;
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return rows;
}

function changeCandidateTimezonesBeforeFirstTransaction(dataSource: DataSource) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  let changed = false;
  let transactionBegins = 0;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      const query = arguments_[0];
      if (
        typeof query === "string"
        && query.trimStart().toUpperCase().startsWith("BEGIN IMMEDIATE")
      ) {
        transactionBegins += 1;
        if (!changed) {
          changed = true;
          const table = dataSource.getMetadata("ReserbaseScheduleRule").tablePath;
          await originalQuery(
            `UPDATE "${table}" SET "time_zone" = 'Asia/Seoul' `
              + `WHERE "organization_id" = 'organization-a' `
              + `AND "owner_kind" = 'RESOURCE' `
              + `AND "owner_id" IN ('technician-a', 'technician-b')`,
          );
        }
      }
      return originalQuery(...arguments_);
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return () => transactionBegins;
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
      const query = arguments_[0];
      if (
        query
          === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time"
      ) {
        reads += 1;
        return [{ current_time: instant }];
      }
      return originalQuery(...arguments_);
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return () => reads;
}

function observeLiveDatabaseTime(dataSource: DataSource) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  const instrumentedQueryRunners = new WeakSet<object>();
  let aliasReads = 0;
  let canonicalReads = 0;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    if (instrumentedQueryRunners.has(queryRunner)) {
      return queryRunner;
    }
    instrumentedQueryRunners.add(queryRunner);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      if (
        arguments_[0]
          === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time"
      ) {
        canonicalReads += 1;
      }
      if (
        arguments_[0]
          === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS database_time"
      ) {
        aliasReads += 1;
      }
      return originalQuery(...arguments_);
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return Object.freeze({
    aliasReads: () => aliasReads,
    canonicalReads: () => canonicalReads,
  });
}

async function guardBoundVisibleStart(dataSource: DataSource) {
  const rows = await dataSource.query(
    "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS database_time",
  ) as Array<{ database_time: unknown }>;
  const databaseTime = new Date(String(rows[0]?.database_time));
  if (Number.isNaN(databaseTime.getTime())) {
    throw new TypeError("SQLite database time is invalid.");
  }

  return new Date(Date.UTC(
    databaseTime.getUTCFullYear(),
    databaseTime.getUTCMonth(),
    databaseTime.getUTCDate() + 2,
    0,
    30,
  ));
}

function replaceEligibilityBeforeFirstTransaction(dataSource: DataSource) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  let changed = false;
  let transactionBegins = 0;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      const query = arguments_[0];
      if (
        typeof query === "string"
        && query.trimStart().toUpperCase().startsWith("BEGIN IMMEDIATE")
      ) {
        transactionBegins += 1;
        if (!changed) {
          changed = true;
          const table = dataSource.getMetadata(
            "ReserbaseResourceRequirementEligibility",
          ).tablePath;
          await originalQuery(
            `UPDATE "${table}" SET "resource_id" = 'technician-b' `
              + `WHERE "organization_id" = 'organization-a' `
              + `AND "resource_requirement_id" = 'snapshot-technician' `
              + `AND "resource_id" = 'technician-a'`,
          );
        }
      }
      return originalQuery(...arguments_);
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return () => transactionBegins;
}

function injectScheduleAfterLockedCatalogRead(dataSource: DataSource) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  const scheduleMetadata = dataSource.getMetadata("ReserbaseScheduleRule");
  const scheduleTable = scheduleMetadata.tablePath;
  const guardTable = dataSource.getMetadata("ReserbaseInventoryGuard").tablePath;
  const instrumentedQueryRunners = new WeakSet<object>();
  let inInventoryTransaction = false;
  let injected = false;
  let transactionScheduleSelects = 0;
  let technicianBGuardInserts = 0;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    if (instrumentedQueryRunners.has(queryRunner)) {
      return queryRunner;
    }
    instrumentedQueryRunners.add(queryRunner);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      const query = arguments_[0];
      if (
        typeof query === "string"
        && query.trimStart().toUpperCase().startsWith("BEGIN IMMEDIATE")
      ) {
        inInventoryTransaction = true;
      }
      if (
        typeof query === "string"
        && inInventoryTransaction
        && query.includes(guardTable)
        && query.trimStart().toUpperCase().startsWith("INSERT")
        && (arguments_[1] ?? []).includes("technician-b")
      ) {
        technicianBGuardInserts += 1;
      }
      const result = await originalQuery(...arguments_);
      if (
        typeof query === "string"
        && inInventoryTransaction
        && query.includes(scheduleTable)
        && query.trimStart().toUpperCase().startsWith("SELECT")
      ) {
        transactionScheduleSelects += 1;
        if (!injected) {
          injected = true;
          const quote = (identifier: string) => (
            `"${identifier.replaceAll('"', '""')}"`
          );
          const columns = scheduleMetadata.columns.map(({ databaseName }) => (
            databaseName
          ));
          const selectedColumns = columns.map((column) => (
            column === "owner_id" ? "'technician-b'" : quote(column)
          ));
          await originalQuery(
            `INSERT INTO ${quote(scheduleTable)} `
              + `(${columns.map(quote).join(", ")}) `
              + `SELECT ${selectedColumns.join(", ")} `
              + `FROM ${quote(scheduleTable)} `
              + `WHERE "organization_id" = 'organization-a' `
              + `AND "owner_kind" = 'RESOURCE' `
              + `AND "owner_id" = 'technician-a'`,
          );
        }
      }
      if (
        typeof query === "string"
        && ["COMMIT", "ROLLBACK"].includes(query.trim().toUpperCase())
      ) {
        inInventoryTransaction = false;
      }
      return result;
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return Object.freeze({
    technicianBGuardInserts: () => technicianBGuardInserts,
    transactionScheduleSelects: () => transactionScheduleSelects,
  });
}

describe("atomic multi-resource inventory", () => {
  test("exports migration 7 entities and repository and exactly reverses its tables", async () => {
    expect(typeof coreApi.createResourceRequirement).toBe("function");
    expect(typeof coreApi.createOfferingAssignmentPolicy).toBe("function");
    expect(typeof typeormApi.createTypeOrmResourceRequirementRepository)
      .toBe("function");

    const namespace = typeormAdapter.createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "requirement_migration_",
    });
    const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(
      namespace,
    );
    expect(configuration.migrations.at(6)?.name).toMatch(/0000000000007$/);
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...configuration.migrations.slice(0, 7)],
      synchronize: false,
    });
    openDataSources.add(dataSource);
    await dataSource.initialize();
    await dataSource.runMigrations();
    const requirementTable = namespaceTableName(namespace, "resource_requirement");
    const policyTable = namespaceTableName(namespace, "offering_assignment_policy");
    const eligibilityTable = namespaceTableName(
      namespace,
      "resource_requirement_eligibility",
    );
    await expect(dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?)",
      [requirementTable, policyTable, eligibilityTable],
    )).resolves.toHaveLength(3);
    await dataSource.undoLastMigration();
    await expect(dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?)",
      [requirementTable, policyTable, eligibilityTable],
    )).resolves.toHaveLength(0);
  });

  test("round-trips one tenant-scoped offering policy and its requirements", async () => {
    const fixture = await createFixture();
    const policy = createPolicy("offering-on-demand");
    const requirements = [
      createRequirement(
        "offering-on-demand",
        "technician",
        "RESOURCE_POOL",
        "technicians",
        { customerSelectionAllowed: true },
      ),
      createRequirement("offering-on-demand", "bay", "RESOURCE", "bay"),
    ];

    await expect(fixture.requirements.replace(
      fixture.contextA,
      policy,
      requirements,
    )).resolves.toEqual({
      assignmentPolicy: policy,
      requirements: [requirements[1], requirements[0]],
    });
    await expect(fixture.requirements.findByOffering(
      fixture.contextA,
      "offering-on-demand",
    )).resolves.toEqual({
      assignmentPolicy: policy,
      requirements: [requirements[1], requirements[0]],
    });
    await expect(fixture.requirements.findByOffering(
      fixture.contextB,
      "offering-on-demand",
    )).resolves.toBeNull();
    await expect(fixture.requirements.replace(
      fixture.contextB,
      policy,
      requirements,
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.requirements.replace(
      fixture.contextA,
      policy,
      [createRequirement(
        "offering-on-demand",
        "invalid-pool-member",
        "RESOURCE_POOL",
        "technicians",
        { eligibleResourceIds: ["bay"] },
      )],
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  });

  test("keeps historical allocations when an offering replaces same and changed requirements", async () => {
    const fixture = await createFixture();
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );
    const policy = createPolicy("offering-on-demand");
    const original = createRequirement(
      "offering-on-demand",
      "historical-bay",
      "RESOURCE",
      "bay",
    );
    await fixture.requirements.replace(fixture.contextA, policy, [original]);

    await inventory.reserve(fixture.contextA, onDemandInput(
      "historical-original",
      [allocation(
        "historical-original",
        "historical-bay",
        "RESOURCE",
        "bay",
      )],
    ));
    const sameIdentifierRevision = createRequirement(
      "offering-on-demand",
      "historical-bay",
      "RESOURCE",
      "technician-a",
    );
    await fixture.requirements.replace(
      fixture.contextA,
      policy,
      [sameIdentifierRevision],
    );
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "historical-original",
      })).resolves.toMatchObject({
        resourceRequirementId: "historical-bay",
        targetKind: "RESOURCE",
        targetId: "bay",
        quantity: 1,
        allocationStartAt: new Date("2026-07-20T10:00:00.000Z"),
        allocationEndAt: new Date("2026-07-20T11:00:00.000Z"),
        timeZone: "UTC",
      });
    await expect(fixture.dataSource
      .getRepository("ReserbaseResourceRequirement").findOneByOrFail({
        organizationId: "organization-a",
        resourceRequirementId: "historical-bay",
      })).resolves.toMatchObject({
        state: "ACTIVE",
        targetResourceId: "technician-a",
      });

    await inventory.reserve(fixture.contextA, onDemandInput(
      "historical-same-id",
      [allocation(
        "historical-same-id",
        "historical-bay",
        "RESOURCE",
        "technician-a",
      )],
    ));
    const replacement = createRequirement(
      "offering-on-demand",
      "replacement-bay",
      "RESOURCE",
      "instructor",
    );
    await fixture.requirements.replace(fixture.contextA, policy, [replacement]);
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "historical-same-id",
      })).resolves.toMatchObject({
        resourceRequirementId: "historical-bay",
        targetId: "technician-a",
        quantity: 1,
      });
    await expect(fixture.dataSource
      .getRepository("ReserbaseResourceRequirement").findOneByOrFail({
        organizationId: "organization-a",
        resourceRequirementId: "historical-bay",
      })).resolves.toMatchObject({ state: "RETIRED" });

    await inventory.reserve(fixture.contextA, onDemandInput(
      "replacement-current",
      [allocation(
        "replacement-current",
        "replacement-bay",
        "RESOURCE",
        "instructor",
      )],
    ));
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "replacement-current",
      })).resolves.toMatchObject({
        resourceRequirementId: "replacement-bay",
        targetId: "instructor",
        quantity: 1,
      });
  }, 30_000);

  test("never assigns a pool member omitted from explicit requirement eligibility", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "technician",
        "RESOURCE_POOL",
        "technicians",
        { eligibleResourceIds: ["technician-a"] },
      )],
    );
    await insertBlockingAllocation(
      fixture.dataSource,
      "eligible-blocker",
      "technician-a",
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "ineligible-member",
      [allocation(
        "ineligible-member",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "ineligible-member",
    })).resolves.toBe(0);
  });

  test("skips an occupied first eligible resource and assigns the next free one", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    );
    await insertBlockingAllocation(
      fixture.dataSource,
      "first-eligible-blocker",
      "technician-a",
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "next-free",
      [allocation(
        "next-free",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    ))).resolves.toMatchObject({ allocationIds: ["next-free-technician"] });
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "next-free",
    })).resolves.toMatchObject({ targetId: "technician-b" });
  });

  test("permutes persisted resources across allocation-specific availability", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "slot-technician",
        "RESOURCE_POOL",
        "technicians",
        {
          resourceCount: 2,
          deferredPoolCapacity: 2,
          eligibleResourceIds: ["technician-a", "technician-b"],
        },
      )],
    );
    const slotSchedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    for (const resourceId of ["technician-a", "technician-b"]) {
      await slotSchedules.replace(
        fixture.contextA,
        core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
        scheduleWith({
          duration: {
            kind: "RANGE",
            minimumMinutes: 30,
            maximumMinutes: 60,
            incrementMinutes: 30,
          },
        }),
      );
    }
    await insertBlockingAllocation(
      fixture.dataSource,
      "slot-blocker",
      "technician-a",
    );
    await fixture.dataSource.getRepository("ReserbaseBookingAllocation").update({
      organizationId: "organization-a",
      bookingAllocationId: "slot-blocker-allocation",
    }, {
      allocationEndAt: new Date("2026-07-20T10:30:00.000Z"),
    });
    await insertBlockingAllocation(
      fixture.dataSource,
      "slot-blocker-b",
      "technician-b",
    );
    await fixture.dataSource.getRepository("ReserbaseBookingAllocation").update({
      organizationId: "organization-a",
      bookingAllocationId: "slot-blocker-b-allocation",
    }, {
      allocationStartAt: new Date("2026-07-20T10:30:00.000Z"),
    });
    const first = {
      ...allocation(
        "slot-booking",
        "slot-technician",
        "RESOURCE_POOL",
        "technicians",
      ),
      bookingAllocationId: "slot-allocation-a",
      allocationEndInstant: "2026-07-20T10:30:00.000Z",
    };
    const second = {
      ...first,
      bookingAllocationId: "slot-allocation-b",
      allocationStartInstant: "2026-07-20T10:30:00.000Z",
      allocationEndInstant: "2026-07-20T11:00:00.000Z",
    };
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await inventory.reserve(
      fixture.contextA,
      onDemandInput("slot-booking", [second, first]),
    );
    const rows = await fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").find({
        where: {
          organizationId: "organization-a",
          bookingId: "slot-booking",
        },
        order: { bookingAllocationId: "ASC" },
      });
    expect(rows.map(({ bookingAllocationId, targetId }) => ({
      bookingAllocationId,
      targetId,
    }))).toEqual([
      { bookingAllocationId: "slot-allocation-a", targetId: "technician-b" },
      { bookingAllocationId: "slot-allocation-b", targetId: "technician-a" },
    ]);
  });

  test("skips a schedule-less first eligible resource", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    );
    await fixture.dataSource.getRepository("ReserbaseScheduleRule").delete({
      organizationId: "organization-a",
      ownerKind: "RESOURCE",
      ownerId: "technician-a",
    });
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "next-scheduled",
      [allocation(
        "next-scheduled",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    ))).resolves.toMatchObject({
      allocationIds: ["next-scheduled-technician"],
    });
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "next-scheduled",
    })).resolves.toMatchObject({ targetId: "technician-b" });
  });

  test("skips an automatically eligible resource closed by a schedule exception", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({
        kind: "RESOURCE",
        ownerId: "technician-a",
      }),
      scheduleWith({
        exceptions: [{ localDate: "2026-07-20", intervals: [] }],
      }),
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await inventory.reserve(fixture.contextA, onDemandInput(
      "exception-next-open",
      [allocation(
        "exception-next-open",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    ));
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "exception-next-open",
    })).resolves.toMatchObject({ targetId: "technician-b" });
  });

  test.each([
    [30, false],
    [60, true],
    [90, false],
  ] as const)(
    "applies a stored fixed 60-minute resource duration to a %i-minute visible booking",
    async (durationMinutes, accepted) => {
      const fixture = await createFixture();
      await fixture.requirements.replace(
        fixture.contextA,
        createPolicy("offering-on-demand"),
        [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
      );
      const schedules = typeormAdapter.createTypeOrmScheduleRepository(
        fixture.dataSource,
      );
      await schedules.replace(
        fixture.contextA,
        core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
        scheduleWith({ duration: { kind: "FIXED", minutes: 60 } }),
      );
      const endInstant = new Date(
        new Date("2026-07-20T10:00:00.000Z").getTime()
          + durationMinutes * 60_000,
      ).toISOString();
      const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
        fixture.dataSource,
      );
      const reservation = inventory.reserve(
        fixture.contextA,
        rangedOnDemandInput(
          `fixed-${durationMinutes}`,
          "bay",
          "bay",
          "2026-07-20T10:00:00.000Z",
          endInstant,
        ),
      );

      if (accepted) {
        await expect(reservation).resolves.toMatchObject({
          bookingId: `fixed-${durationMinutes}`,
        });
      } else {
        await expect(reservation).rejects.toMatchObject({
          code: "INVENTORY_CAPACITY_CONFLICT",
        });
      }
    },
  );

  test.each([
    [30, true],
    [45, false],
    [60, true],
    [90, true],
    [120, false],
  ] as const)(
    "applies stored range duration bounds and increment to %i visible minutes",
    async (durationMinutes, accepted) => {
      const fixture = await createFixture();
      await fixture.requirements.replace(
        fixture.contextA,
        createPolicy("offering-on-demand"),
        [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
      );
      const schedules = typeormAdapter.createTypeOrmScheduleRepository(
        fixture.dataSource,
      );
      await schedules.replace(
        fixture.contextA,
        core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
        scheduleWith({
          duration: {
            kind: "RANGE",
            minimumMinutes: 30,
            maximumMinutes: 90,
            incrementMinutes: 30,
          },
        }),
      );
      const endInstant = new Date(
        new Date("2026-07-20T10:00:00.000Z").getTime()
          + durationMinutes * 60_000,
      ).toISOString();
      const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
        fixture.dataSource,
      );
      const reservation = inventory.reserve(
        fixture.contextA,
        rangedOnDemandInput(
          `range-${durationMinutes}`,
          "bay",
          "bay",
          "2026-07-20T10:00:00.000Z",
          endInstant,
        ),
      );

      if (accepted) {
        await expect(reservation).resolves.toMatchObject({
          bookingId: `range-${durationMinutes}`,
        });
      } else {
        await expect(reservation).rejects.toMatchObject({
          code: "INVENTORY_CAPACITY_CONFLICT",
        });
      }
    },
  );

  test.each([
    ["2026-07-20T09:15:00.000Z", false],
    ["2026-07-20T09:30:00.000Z", true],
  ] as const)(
    "applies the stored start increment to visible start %s",
    async (startInstant, accepted) => {
      const fixture = await createFixture();
      await fixture.requirements.replace(
        fixture.contextA,
        createPolicy("offering-on-demand"),
        [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
      );
      const schedules = typeormAdapter.createTypeOrmScheduleRepository(
        fixture.dataSource,
      );
      await schedules.replace(
        fixture.contextA,
        core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
        scheduleWith({
          rules: [{
            weekdays: [1],
            intervals: [{ startTime: "09:00", endTime: "13:00" }],
          }],
          startIncrementMinutes: 30,
          duration: { kind: "FIXED", minutes: 60 },
        }),
      );
      const endInstant = new Date(
        new Date(startInstant).getTime() + 60 * 60_000,
      ).toISOString();
      const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
        fixture.dataSource,
      );
      const reservation = inventory.reserve(
        fixture.contextA,
        rangedOnDemandInput(
          `increment-${accepted}`,
          "bay",
          "bay",
          startInstant,
          endInstant,
        ),
      );

      if (accepted) {
        await expect(reservation).resolves.toMatchObject({
          bookingId: `increment-${accepted}`,
        });
        expect(fixture.databaseTimeReads()).toBeGreaterThan(0);
      } else {
        await expect(reservation).rejects.toMatchObject({
          code: "INVENTORY_CAPACITY_CONFLICT",
        });
      }
    },
  );

  test("derives buffer-expanded allocations and enforces overlap with half-open boundaries", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
      scheduleWith({
        duration: { kind: "FIXED", minutes: 60 },
        setupBufferMinutes: 10,
        cleanupBufferMinutes: 15,
      }),
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({ kind: "OFFERING", ownerId: "offering-on-demand" }),
      scheduleWith({ setupBufferMinutes: 5, cleanupBufferMinutes: 20 }),
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await inventory.reserve(fixture.contextA, rangedOnDemandInput(
      "buffer-first",
      "bay",
      "bay",
      "2026-07-20T10:00:00.000Z",
      "2026-07-20T11:00:00.000Z",
    ));
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "buffer-first",
      })).resolves.toMatchObject({
        allocationStartAt: new Date("2026-07-20T09:50:00.000Z"),
        allocationEndAt: new Date("2026-07-20T11:20:00.000Z"),
      });
    await expect(inventory.reserve(fixture.contextA, rangedOnDemandInput(
      "buffer-overlap",
      "bay",
      "bay",
      "2026-07-20T11:29:00.000Z",
      "2026-07-20T12:29:00.000Z",
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(inventory.reserve(fixture.contextA, rangedOnDemandInput(
      "buffer-boundary",
      "bay",
      "bay",
      "2026-07-20T11:30:00.000Z",
      "2026-07-20T12:30:00.000Z",
    ))).resolves.toMatchObject({ bookingId: "buffer-boundary" });

    await inventory.reserve(fixture.contextA, rangedOnDemandInput(
      "offering-cleanup-crosses-midnight",
      "bay",
      "bay",
      "2026-07-21T22:43:00.000Z",
      "2026-07-21T23:43:00.000Z",
    ));
    const guards = await fixture.dataSource.getRepository("ReserbaseInventoryGuard").find({
      where: { organizationId: "organization-a", targetKind: "RESOURCE", targetId: "bay" },
      order: { localDate: "ASC" },
    });
    expect(guards.map(({ localDate }) => localDate)).toEqual(["2026-07-20", "2026-07-21", "2026-07-22"]);
  });

  test("applies resource lead and horizon inclusive boundaries", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
      scheduleWith({
        duration: { kind: "FIXED", minutes: 60 },
        leadTimeMinutes: 60,
        bookingHorizonMinutes: 120,
      }),
    );
    const boundaryDatabaseTimeReads = useFixedDatabaseTime(
      fixture.dataSource,
      "2026-07-20T10:00:00.000Z",
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );
    const cases = [
      ["lead-inclusive", "2026-07-20T11:00:00.000Z", true],
      ["horizon-inclusive", "2026-07-20T12:00:00.000Z", true],
      ["before-lead", "2026-07-20T10:59:59.999Z", false],
      ["after-horizon", "2026-07-20T12:00:00.001Z", false],
    ] as const;
    for (const [bookingId, startInstant, accepted] of cases) {
      const endInstant = new Date(
        new Date(startInstant).getTime() + 60 * 60_000,
      ).toISOString();
      const reservation = inventory.reserve(
        fixture.contextA,
        rangedOnDemandInput(
          bookingId,
          "bay",
          "bay",
          startInstant,
          endInstant,
        ),
      );
      if (accepted) {
        await expect(reservation).resolves.toMatchObject({ bookingId });
      } else {
        await expect(reservation).rejects.toMatchObject({
          code: "INVENTORY_CAPACITY_CONFLICT",
        });
      }
    }
    // The two viable candidates each check capacity during planning and before persistence.
    expect(boundaryDatabaseTimeReads()).toBe(12);
  });

  test("keeps duplicate DST local starts as distinct offset-qualified allocations", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
      scheduleWith({
        timeZone: "America/New_York",
        rules: [{
          weekdays: [7],
          intervals: [{ startTime: "01:00", endTime: "02:30" }],
        }],
        startIncrementMinutes: 30,
        duration: { kind: "FIXED", minutes: 60 },
      }),
    );
    const dstDatabaseTimeReads = useFixedDatabaseTime(
      fixture.dataSource,
      "2026-10-01T00:00:00.000Z",
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );
    const ranges = [
      ["dst-earlier", "2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"],
      ["dst-later", "2026-11-01T06:30:00.000Z", "2026-11-01T07:30:00.000Z"],
    ] as const;

    for (const [bookingId, startInstant, endInstant] of ranges) {
      await expect(inventory.reserve(
        fixture.contextA,
        rangedOnDemandInput(
          bookingId,
          "bay",
          "bay",
          startInstant,
          endInstant,
          "America/New_York",
        ),
      )).resolves.toMatchObject({ bookingId });
    }
    expect(dstDatabaseTimeReads()).toBe(8);
    const stored = await fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").find({
        where: { organizationId: "organization-a", targetId: "bay" },
        order: { allocationStartAt: "ASC" },
      });
    expect(stored.map((row) => [
      row.allocationStartAt.toISOString(),
      row.allocationEndAt.toISOString(),
      row.timeZone,
    ])).toEqual([
      [
        "2026-11-01T05:30:00.000Z",
        "2026-11-01T06:30:00.000Z",
        "America/New_York",
      ],
      [
        "2026-11-01T06:30:00.000Z",
        "2026-11-01T07:30:00.000Z",
        "America/New_York",
      ],
    ]);
  });

  test("rejects automatic assignment when regular rules close every candidate", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    for (const resourceId of ["technician-a", "technician-b"]) {
      await schedules.replace(
        fixture.contextA,
        core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
        scheduleWith({
          rules: [{
            weekdays: [2],
            intervals: [{ startTime: "00:00", endTime: "23:59" }],
          }],
        }),
      );
    }
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "all-rules-closed",
      [allocation(
        "all-rules-closed",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
  });

  test("never substitutes a selected resource closed by its schedule", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "technician",
        "RESOURCE_POOL",
        "technicians",
        { customerSelectionAllowed: true },
      )],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({
        kind: "RESOURCE",
        ownerId: "technician-a",
      }),
      scheduleWith({
        exceptions: [{ localDate: "2026-07-20", intervals: [] }],
      }),
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "selected-schedule-closed",
      [allocation(
        "selected-schedule-closed",
        "technician",
        "RESOURCE",
        "technician-a",
      )],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "selected-schedule-closed",
    })).resolves.toBe(0);
  });

  test("rejects an exact resource closed by its regular schedule", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "bay",
        "RESOURCE",
        "bay",
      )],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
      scheduleWith({
        rules: [{
          weekdays: [2],
          intervals: [{ startTime: "00:00", endTime: "23:59" }],
        }],
      }),
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "exact-schedule-closed",
      [allocation("exact-schedule-closed", "bay", "RESOURCE", "bay")],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
  });

  test("reports stable validation for malformed stored schedule rules", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
    );
    await fixture.dataSource.getRepository("ReserbaseScheduleRule").update({
      organizationId: "organization-a",
      ownerKind: "RESOURCE",
      ownerId: "bay",
    }, { rules: "{" });
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "malformed-schedule-rules",
      [allocation("malformed-schedule-rules", "bay", "RESOURCE", "bay")],
    ))).rejects.toThrow("Stored schedule rules must contain valid JSON.");
  });

  test("reports stable validation for malformed stored schedule exceptions", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "bay" }),
      scheduleWith({
        exceptions: [{
          localDate: "2026-07-20",
          intervals: [{ startTime: "00:00", endTime: "23:59" }],
        }],
      }),
    );
    await fixture.dataSource.getRepository("ReserbaseScheduleException").update({
      organizationId: "organization-a",
      ownerKind: "RESOURCE",
      ownerId: "bay",
      localDate: "2026-07-20",
    }, { intervals: "{" });
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "malformed-schedule-exception",
      [allocation("malformed-schedule-exception", "bay", "RESOURCE", "bay")],
    ))).rejects.toThrow(
      "Stored schedule exception intervals must contain valid JSON.",
    );
  });

  test("finds a complete persisted combination instead of keeping a greedy choice", async () => {
    const fixture = await createFixture();
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(
      fixture.dataSource,
    );
    await tenancy.resourcePools.insert(fixture.contextA, {
      resourcePoolId: "shared-only",
      displayName: "Shared only",
      resourceIds: ["technician-a"],
      state: "ACTIVE",
    });
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [
        createRequirement(
          "offering-on-demand",
          "first",
          "RESOURCE_POOL",
          "technicians",
        ),
        createRequirement(
          "offering-on-demand",
          "second",
          "RESOURCE_POOL",
          "shared-only",
          { eligibleResourceIds: ["technician-a"] },
        ),
      ],
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await inventory.reserve(fixture.contextA, onDemandInput("complete-combo", [
      allocation("complete-combo", "first", "RESOURCE_POOL", "technicians"),
      allocation("complete-combo", "second", "RESOURCE_POOL", "shared-only"),
    ]));
    const allocations = await fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").find({
        where: {
          organizationId: "organization-a",
          bookingId: "complete-combo",
        },
        order: { resourceRequirementId: "ASC" },
      });
    expect(allocations.map(({ resourceRequirementId, targetId }) => ({
      resourceRequirementId,
      targetId,
    }))).toEqual([
      { resourceRequirementId: "first", targetId: "technician-b" },
      { resourceRequirementId: "second", targetId: "technician-a" },
    ]);
  });

  test("backtracks with committed capacity and overlapping tentative slots", async () => {
    const fixture = await createFixture();
    await fixture.dataSource.getRepository("ReserbaseResource").update({
      organizationId: "organization-a",
      resourceId: "technician-a",
    }, {
      capacityValue: 2,
    });
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [
        createRequirement(
          "offering-on-demand",
          "capacity-first",
          "RESOURCE_POOL",
          "technicians",
        ),
        createRequirement(
          "offering-on-demand",
          "capacity-second",
          "RESOURCE",
          "technician-a",
        ),
      ],
    );
    await insertBlockingAllocation(
      fixture.dataSource,
      "capacity-blocker",
      "technician-a",
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await inventory.reserve(fixture.contextA, onDemandInput(
      "committed-backtrack",
      [
        allocation(
          "committed-backtrack",
          "capacity-first",
          "RESOURCE_POOL",
          "technicians",
        ),
        allocation(
          "committed-backtrack",
          "capacity-second",
          "RESOURCE",
          "technician-a",
        ),
      ],
    ));
    const rows = await fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").find({
        where: {
          organizationId: "organization-a",
          bookingId: "committed-backtrack",
        },
        order: { resourceRequirementId: "ASC" },
      });
    expect(rows.map(({ resourceRequirementId, targetId }) => ({
      resourceRequirementId,
      targetId,
    }))).toEqual([
      { resourceRequirementId: "capacity-first", targetId: "technician-b" },
      { resourceRequirementId: "capacity-second", targetId: "technician-a" },
    ]);
  });

  test("shares one finite resource across disjoint tentative slots", async () => {
    const fixture = await createFixture();
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(
      fixture.dataSource,
    );
    await tenancy.resourcePools.insert(fixture.contextA, {
      resourcePoolId: "disjoint-a-only",
      displayName: "Disjoint A only",
      resourceIds: ["technician-a"],
      state: "ACTIVE",
    });
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [
        createRequirement(
          "offering-on-demand",
          "disjoint-first",
          "RESOURCE_POOL",
          "disjoint-a-only",
          { eligibleResourceIds: ["technician-a"] },
        ),
        createRequirement(
          "offering-on-demand",
          "disjoint-second",
          "RESOURCE_POOL",
          "disjoint-a-only",
          { eligibleResourceIds: ["technician-a"] },
        ),
      ],
    );
    const slotSchedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await slotSchedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({
        kind: "RESOURCE",
        ownerId: "technician-a",
      }),
      scheduleWith({
        duration: {
          kind: "RANGE",
          minimumMinutes: 30,
          maximumMinutes: 60,
          incrementMinutes: 30,
        },
      }),
    );
    const first = {
      ...allocation(
        "disjoint-booking",
        "disjoint-first",
        "RESOURCE_POOL",
        "disjoint-a-only",
      ),
      allocationEndInstant: "2026-07-20T10:30:00.000Z",
    };
    const second = {
      ...allocation(
        "disjoint-booking",
        "disjoint-second",
        "RESOURCE_POOL",
        "disjoint-a-only",
      ),
      allocationStartInstant: "2026-07-20T10:30:00.000Z",
    };
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await inventory.reserve(
      fixture.contextA,
      onDemandInput("disjoint-booking", [second, first]),
    );
    const rows = await fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").findBy({
        organizationId: "organization-a",
        bookingId: "disjoint-booking",
      });
    expect(rows).toHaveLength(2);
    expect(rows.map(({ targetId }) => targetId)).toEqual([
      "technician-a",
      "technician-a",
    ]);
  });

  test("produces identical concrete allocations for reversed template input", async () => {
    const targets: Array<readonly string[]> = [];
    const guardSequences: Array<readonly string[]> = [];
    for (const reverse of [false, true]) {
      const fixture = await createFixture();
      await fixture.requirements.replace(
        fixture.contextA,
        createPolicy("offering-on-demand"),
        [
          createRequirement(
            "offering-on-demand",
            "technician",
            "RESOURCE_POOL",
            "technicians",
          ),
          createRequirement("offering-on-demand", "bay", "RESOURCE", "bay"),
        ],
      );
      const templates = [
        allocation(`canonical-${reverse}`, "technician", "RESOURCE_POOL", "technicians"),
        allocation(`canonical-${reverse}`, "bay", "RESOURCE", "bay"),
      ];
      if (reverse) {
        templates.reverse();
      }
      const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
        fixture.dataSource,
      );
      const observed = observeInventoryQueries(fixture.dataSource);
      await inventory.reserve(
        fixture.contextA,
        onDemandInput(`canonical-${reverse}`, templates),
      );
      const rows = await fixture.dataSource
        .getRepository("ReserbaseBookingAllocation").find({
          where: {
            organizationId: "organization-a",
            bookingId: `canonical-${reverse}`,
          },
          order: { resourceRequirementId: "ASC" },
        });
      targets.push(rows.map(({ targetId }) => targetId));
      guardSequences.push([...observed.guardTargets]);
    }
    expect(targets[1]).toEqual(targets[0]);
    expect(guardSequences[0].length).toBeGreaterThan(0);
    expect(guardSequences[1]).toEqual(guardSequences[0]);
  });

  test("selects only offering-relevant configuration rows inside inventory transaction", async () => {
    const fixture = await createFixture();
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(
      fixture.dataSource,
    );
    await tenancy.resourcePools.insert(fixture.contextA, {
      resourcePoolId: "unrelated-pool",
      displayName: "Unrelated pool",
      resourceIds: ["classroom"],
      state: "ACTIVE",
    });
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-fixed"),
      [createRequirement(
        "offering-fixed",
        "unrelated-requirement",
        "RESOURCE_POOL",
        "unrelated-pool",
        { eligibleResourceIds: ["classroom"] },
      )],
    );
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [
        createRequirement("offering-on-demand", "bay", "RESOURCE", "bay"),
        createRequirement(
          "offering-on-demand",
          "technician",
          "RESOURCE_POOL",
          "technicians",
        ),
      ],
    );
    await fixture.dataSource.getRepository(
      "ReserbaseResourceScopeAssignment",
    ).insert([
      {
        organizationId: "organization-a",
        resourceId: "technician-a",
        scopeNodeId: "location",
      },
      {
        organizationId: "organization-a",
        resourceId: "instructor",
        scopeNodeId: "location",
      },
    ]);
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    for (const resourceId of ["technician-a", "instructor"]) {
      await schedules.replace(
        fixture.contextA,
        core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
        scheduleWith({
          exceptions: [{
            localDate: "2026-07-21",
            intervals: [{ startTime: "00:00", endTime: "23:59" }],
          }],
        }),
      );
    }
    const selectedRows = observeLockedConfigurationRows(fixture.dataSource);
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await inventory.reserve(fixture.contextA, onDemandInput("narrow-catalog", [
      allocation("narrow-catalog", "bay", "RESOURCE", "bay"),
      allocation(
        "narrow-catalog",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      ),
    ]));
    const values = (label: string, column: string) => [
      ...new Set((selectedRows.get(label) ?? []).map((row) => {
        const key = Object.keys(row).find((candidate) => (
          candidate === column || candidate.endsWith(`_${column}`)
        ));
        return key === undefined ? undefined : row[key];
      })),
    ].filter((value): value is string => typeof value === "string").sort();
    expect(values("offering", "service_offering_id"))
      .toEqual(["offering-on-demand"]);
    expect(values("eligibility", "resource_requirement_id"))
      .toEqual(["technician"]);
    expect(values("pool", "resource_pool_id")).toEqual(["technicians"]);
    expect(values("resource", "resource_id"))
      .toEqual(["bay", "technician-a", "technician-b"]);
    expect(values("scope", "resource_id")).toEqual(["technician-a"]);
    expect(values("membership", "resource_id"))
      .toEqual(["technician-a", "technician-b"]);
    expect(values("schedule", "owner_id"))
      .toEqual(["bay", "technician-a", "technician-b"]);
    expect(values("exception", "owner_id")).toEqual(["technician-a"]);
  });

  test("retries the entire configured transaction after a transient read failure", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
    );
    const databaseTimeReads = useFixedDatabaseTime(
      fixture.dataSource,
      "2026-07-16T00:00:00.000Z",
    );
    const configuredReads = failFirstEligibilityRead(fixture.dataSource);
    const delays: number[] = [];
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
      {
        delay: async (milliseconds) => {
          delays.push(milliseconds);
        },
        random: () => 0,
      },
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "configured-retry",
      [allocation("configured-retry", "bay", "RESOURCE", "bay")],
    ))).resolves.toMatchObject({ bookingId: "configured-retry" });
    expect(configuredReads()).toBeGreaterThanOrEqual(2);
    expect(databaseTimeReads()).toBe(5);
    expect(delays).toEqual([10]);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "configured-retry",
    })).resolves.toBe(1);
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").countBy({
        organizationId: "organization-a",
        bookingId: "configured-retry",
      })).resolves.toBe(1);
  });

  test("reports a real inventory retry and its SQLite lock boundaries", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement("offering-on-demand", "bay", "RESOURCE", "bay")],
    );
    const observations: unknown[] = [];
    const configuredReads = failFirstEligibilityRead(fixture.dataSource);
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
      { baseDelayMilliseconds: 0 },
    );
    await expect(typeormAdapter.withTypeOrmDiagnostics(fixture.dataSource, (metric) => {
      observations.push(metric);
      throw new Error("telemetry sink failure is isolated");
    }, () => inventory.reserve(fixture.contextA, onDemandInput(
      "diagnostic-retry",
      [allocation("diagnostic-retry", "bay", "RESOURCE", "bay")],
    )))).resolves.toMatchObject({ bookingId: "diagnostic-retry" });
    expect(configuredReads()).toBeGreaterThanOrEqual(2);
    expect(observations.filter((metric) => (
      (metric as { name: string }).name === "inventory.retry"
    ))).toEqual([{
      name: "inventory.retry",
      value: 1,
      unit: "count",
      attributes: { dialect: "sqlite" },
    }]);
    expect(observations).toContainEqual(expect.objectContaining({
      name: "inventory.lock_wait",
      value: expect.any(Number),
      unit: "ms",
      attributes: { dialect: "sqlite" },
    }));
  });

  test("preflights persisted automatic-candidate timezones before retry", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    for (const resourceId of ["technician-a", "technician-b"]) {
      await schedules.replace(
        fixture.contextA,
        core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
        schedule("Asia/Seoul"),
      );
    }
    const observed = observeInventoryQueries(fixture.dataSource);
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "timezone-preflight",
      [allocation(
        "timezone-preflight",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    ))).rejects.toThrow(
      "Inventory allocation timezone must match the resource schedule timezone.",
    );
    expect(observed.transactionBegins()).toBe(0);
  });

  test("rechecks automatic-candidate timezones inside the transaction", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    );
    const transactionBegins = changeCandidateTimezonesBeforeFirstTransaction(
      fixture.dataSource,
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "timezone-recheck",
      [allocation(
        "timezone-recheck",
        "technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    expect(transactionBegins()).toBeGreaterThanOrEqual(1);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "timezone-recheck",
    })).resolves.toBe(0);
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").countBy({
        organizationId: "organization-a",
        bookingId: "timezone-recheck",
      })).resolves.toBe(0);
  });

  test("rejects a changed eligibility snapshot before creating guards", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "snapshot-technician",
        "RESOURCE_POOL",
        "technicians",
        { eligibleResourceIds: ["technician-a"] },
      )],
    );
    const transactionBegins = replaceEligibilityBeforeFirstTransaction(
      fixture.dataSource,
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "snapshot-change",
      [allocation(
        "snapshot-change",
        "snapshot-technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    expect(transactionBegins()).toBeGreaterThanOrEqual(1);
    await expect(fixture.dataSource.getRepository("ReserbaseInventoryGuard")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "snapshot-change",
    })).resolves.toBe(0);
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").countBy({
        organizationId: "organization-a",
        bookingId: "snapshot-change",
      })).resolves.toBe(0);
  });

  test("does not reread a schedule inserted after the locked catalog snapshot", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "phantom-schedule-technician",
        "RESOURCE_POOL",
        "technicians",
      )],
    );
    await insertBlockingAllocation(
      fixture.dataSource,
      "phantom-schedule-blocker",
      "technician-a",
    );
    await fixture.dataSource.getRepository("ReserbaseScheduleRule").delete({
      organizationId: "organization-a",
      ownerKind: "RESOURCE",
      ownerId: "technician-b",
    });
    const observed = injectScheduleAfterLockedCatalogRead(fixture.dataSource);
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );
    let errorCode: string | null = null;

    try {
      await inventory.reserve(fixture.contextA, onDemandInput(
        "phantom-schedule-race",
        [allocation(
          "phantom-schedule-race",
          "phantom-schedule-technician",
          "RESOURCE_POOL",
          "technicians",
        )],
      ));
    } catch (error) {
      if (
        typeof error === "object"
        && error !== null
        && "code" in error
        && typeof error.code === "string"
      ) {
        errorCode = error.code;
      }
    }
    const [
      technicianBGuards,
      bookings,
      allocations,
      technicianBSchedules,
    ] = await Promise.all([
      fixture.dataSource.getRepository("ReserbaseInventoryGuard").countBy({
        organizationId: "organization-a",
        targetKind: "RESOURCE",
        targetId: "technician-b",
      }),
      fixture.dataSource.getRepository("ReserbaseBooking").countBy({
        organizationId: "organization-a",
        bookingId: "phantom-schedule-race",
      }),
      fixture.dataSource.getRepository("ReserbaseBookingAllocation").countBy({
        organizationId: "organization-a",
        bookingId: "phantom-schedule-race",
        targetId: "technician-b",
      }),
      fixture.dataSource.getRepository("ReserbaseScheduleRule").countBy({
        organizationId: "organization-a",
        ownerKind: "RESOURCE",
        ownerId: "technician-b",
      }),
    ]);
    expect({
      errorCode,
      technicianBGuards,
      bookings,
      allocations,
      technicianBSchedules,
      technicianBGuardInserts: observed.technicianBGuardInserts(),
      transactionScheduleSelects: observed.transactionScheduleSelects(),
    }).toEqual({
      errorCode: "INVENTORY_CAPACITY_CONFLICT",
      technicianBGuards: 0,
      bookings: 0,
      allocations: 0,
      technicianBSchedules: 0,
      technicianBGuardInserts: 0,
      transactionScheduleSelects: 1,
    });
  });

  test("commits every on-demand requirement or none and never substitutes a selection", async () => {
    const fixture = await createFixture();
    const technician = createRequirement(
      "offering-on-demand",
      "technician",
      "RESOURCE_POOL",
      "technicians",
      { customerSelectionAllowed: true },
    );
    const bay = createRequirement(
      "offering-on-demand",
      "bay",
      "RESOURCE",
      "bay",
    );
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [technician],
    );
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
      { delay: async () => undefined, random: () => 0 },
    );

    await insertBlockingAllocation(fixture.dataSource, "selected-blocker", "technician-b");
    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "selected-conflict",
      [allocation(
        "selected-conflict",
        "technician",
        "RESOURCE",
        "technician-b",
      )],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "selected-conflict",
    })).resolves.toBe(0);
    await fixture.dataSource.getRepository("ReserbaseBooking").delete({
      organizationId: "organization-a",
      bookingId: "selected-blocker",
    });
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [technician, bay],
    );

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "complete",
      [
        allocation("complete", "technician", "RESOURCE_POOL", "technicians"),
        allocation("complete", "bay", "RESOURCE", "bay"),
      ],
    ))).resolves.toMatchObject({
      bookingId: "complete",
      allocationIds: ["complete-bay", "complete-technician"],
    });
    const committed = await fixture.dataSource
      .getRepository("ReserbaseBookingAllocation")
      .findBy({ organizationId: "organization-a", bookingId: "complete" });
    expect(committed.map((row) => ({
      requirement: row.resourceRequirementId,
      target: row.targetId,
    }))).toEqual([
      { requirement: "bay", target: "bay" },
      { requirement: "technician", target: "technician-a" },
    ]);

    await expect(inventory.reserve(fixture.contextA, onDemandInput(
      "partial-conflict",
      [
        allocation("partial-conflict", "bay", "RESOURCE", "bay"),
        allocation(
          "partial-conflict",
          "technician",
          "RESOURCE_POOL",
          "technicians",
        ),
      ],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "partial-conflict",
    })).resolves.toBe(0);
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").countBy({
        organizationId: "organization-a",
        bookingId: "partial-conflict",
      })).resolves.toBe(0);

  });

  test("rolls back a finite occurrence counter and every allocation on resource conflict", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-fixed"),
      [
        createRequirement(
          "offering-fixed",
          "instructor",
          "RESOURCE",
          "instructor",
        ),
        createRequirement(
          "offering-fixed",
          "classroom",
          "RESOURCE",
          "classroom",
        ),
      ],
    );
    await insertBlockingAllocation(fixture.dataSource, "classroom-blocker", "classroom");
    const inventory = typeormAdapter.createTypeOrmOccurrenceInventoryRepository(
      fixture.dataSource,
      { delay: async () => undefined, random: () => 0 },
    );

    await expect(inventory.reserve(fixture.contextA, occurrenceInput(
      "occurrence-conflict",
      [
        allocation("occurrence-conflict", "instructor", "RESOURCE", "instructor"),
        allocation("occurrence-conflict", "classroom", "RESOURCE", "classroom"),
      ],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });

    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-one",
      })).resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "occurrence-conflict",
    })).resolves.toBe(0);
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").countBy({
        organizationId: "organization-a",
        bookingId: "occurrence-conflict",
    })).resolves.toBe(0);
  });

  test("preflights a fixed exact-resource timezone before retry", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-fixed"),
      [createRequirement(
        "offering-fixed",
        "instructor",
        "RESOURCE",
        "instructor",
      )],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({
        kind: "RESOURCE",
        ownerId: "instructor",
      }),
      schedule("Asia/Seoul"),
    );
    const observed = observeInventoryQueries(fixture.dataSource);
    const inventory = typeormAdapter.createTypeOrmOccurrenceInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, occurrenceInput(
      "fixed-timezone-preflight",
      [allocation(
        "fixed-timezone-preflight",
        "instructor",
        "RESOURCE",
        "instructor",
      )],
    ))).rejects.toThrow(
      "Inventory allocation timezone must match the resource schedule timezone.",
    );
    expect(observed.transactionBegins()).toBe(0);
  });

  test("preflights aggregate concrete guard bounds for automatic resources", async () => {
    const fixture = await createFixture("LIVE");
    const firstVisibleStart = await guardBoundVisibleStart(fixture.dataSource);
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(
      fixture.dataSource,
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    const resourceIds = Array.from(
      { length: 12 },
      (_, index) => `guard-resource-${String(index).padStart(2, "0")}`,
    );
    for (const resourceId of resourceIds) {
      await tenancy.resources.insert(fixture.contextA, {
        resourceId,
        primaryScopeNodeId: "location",
        additionalScopeNodeIds: [],
        displayName: resourceId,
        capacity: { state: "VALUE", value: 1 },
        ownership: { kind: "ORGANIZATION" },
        state: "ACTIVE",
      });
      await schedules.replace(
        fixture.contextA,
        core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
        scheduleWith({
          duration: { kind: "FIXED", minutes: 60 },
          setupBufferMinutes: 28 * 24 * 60,
        }),
      );
    }
    await tenancy.resourcePools.insert(fixture.contextA, {
      resourcePoolId: "guard-pool",
      displayName: "Guard pool",
      resourceIds,
      state: "ACTIVE",
    });
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-on-demand"),
      [createRequirement(
        "offering-on-demand",
        "guard-requirement",
        "RESOURCE_POOL",
        "guard-pool",
        {
          resourceCount: 12,
          deferredPoolCapacity: 12,
          eligibleResourceIds: resourceIds,
        },
      )],
    );
    const templates = resourceIds.map((_, index) => {
      const start = new Date(
        firstVisibleStart.getTime() + index * 29 * 24 * 60 * 60_000,
      );
      return {
        ...allocation(
          `guard-bound-${index}`,
          "guard-requirement",
          "RESOURCE_POOL",
          "guard-pool",
        ),
        bookingAllocationId: `guard-bound-allocation-${index}`,
        allocationStartInstant: start.toISOString(),
        allocationEndInstant: new Date(
          start.getTime() + 60 * 60_000,
        ).toISOString(),
      };
    });
    const observed = observeInventoryQueries(fixture.dataSource);
    const inventory = typeormAdapter.createTypeOrmOnDemandInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(
      fixture.contextA,
      core.createOnDemandReservationInput({
        ...onDemandInput("aggregate-guard-bound", templates),
        startInstant: templates[0]!.allocationStartInstant,
        endInstant: templates.at(-1)!.allocationEndInstant,
        allocations: templates,
      }),
    )).rejects.toThrow("Inventory request may create at most 4096 guard keys.");
    expect(fixture.liveDatabaseTimeAliasReads()).toBe(1);
    expect(fixture.databaseTimeReads()).toBeGreaterThan(0);
    expect(observed.transactionBegins()).toBe(0);
  }, 30_000);

  test("keeps occurrence visible range while resource buffers drive conflicts and boundaries", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-fixed"),
      [createRequirement(
        "offering-fixed",
        "instructor",
        "RESOURCE",
        "instructor",
      )],
    );
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      fixture.dataSource,
    );
    await schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({
        kind: "RESOURCE",
        ownerId: "instructor",
      }),
      scheduleWith({
        duration: { kind: "FIXED", minutes: 60 },
        setupBufferMinutes: 10,
        cleanupBufferMinutes: 15,
      }),
    );
    const inventory = typeormAdapter.createTypeOrmOccurrenceInventoryRepository(
      fixture.dataSource,
    );

    await inventory.reserve(fixture.contextA, occurrenceInput(
      "occurrence-buffer-first",
      [allocation(
        "occurrence-buffer-first",
        "instructor",
        "RESOURCE",
        "instructor",
      )],
    ));
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "occurrence-buffer-first",
      })).resolves.toMatchObject({
        startAt: new Date("2026-07-20T10:00:00.000Z"),
        endAt: new Date("2026-07-20T11:00:00.000Z"),
      });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "occurrence-buffer-first",
      })).resolves.toMatchObject({
        allocationStartAt: new Date("2026-07-20T09:50:00.000Z"),
        allocationEndAt: new Date("2026-07-20T11:15:00.000Z"),
      });

    await expect(inventory.reserve(fixture.contextA, occurrenceInput(
      "occurrence-buffer-overlap",
      [allocation(
        "occurrence-buffer-overlap",
        "instructor",
        "RESOURCE",
        "instructor",
      )],
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-one",
      })).resolves.toMatchObject({ reservedQuantity: 1 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "occurrence-buffer-overlap",
    })).resolves.toBe(0);

    await fixture.dataSource.getRepository("ReserbaseOccurrence").insert({
      organizationId: "organization-a",
      occurrenceId: "occurrence-buffer-boundary",
      serviceOfferingId: "offering-fixed",
      scopeNodeId: "location",
      startAt: new Date("2026-07-20T11:25:00.000Z"),
      endAt: new Date("2026-07-20T12:25:00.000Z"),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 2,
      reservedQuantity: 0,
    });
    const boundaryTemplate = {
      ...allocation(
        "occurrence-buffer-boundary",
        "instructor",
        "RESOURCE",
        "instructor",
      ),
      allocationStartInstant: "2026-07-20T11:25:00.000Z",
      allocationEndInstant: "2026-07-20T12:25:00.000Z",
    };
    const boundaryInput = core.createOccurrenceReservationInput({
      ...occurrenceInput("occurrence-buffer-boundary", [boundaryTemplate]),
      occurrenceId: "occurrence-buffer-boundary",
      startInstant: boundaryTemplate.allocationStartInstant,
      endInstant: boundaryTemplate.allocationEndInstant,
      allocations: [boundaryTemplate],
    });
    await expect(inventory.reserve(fixture.contextA, boundaryInput)).resolves
      .toMatchObject({ bookingId: "occurrence-buffer-boundary" });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "occurrence-buffer-boundary",
      })).resolves.toMatchObject({
        allocationStartAt: new Date("2026-07-20T11:15:00.000Z"),
        allocationEndAt: new Date("2026-07-20T12:40:00.000Z"),
      });
  });

  test("reserves a finite occurrence and both exact resources atomically", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-fixed"),
      [
        createRequirement(
          "offering-fixed",
          "instructor",
          "RESOURCE",
          "instructor",
        ),
        createRequirement(
          "offering-fixed",
          "classroom",
          "RESOURCE",
          "classroom",
        ),
      ],
    );
    const inventory = typeormAdapter.createTypeOrmOccurrenceInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, occurrenceInput(
      "occurrence-complete",
      [
        allocation("occurrence-complete", "instructor", "RESOURCE", "instructor"),
        allocation("occurrence-complete", "classroom", "RESOURCE", "classroom"),
      ],
    ))).resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-one",
      })).resolves.toMatchObject({ reservedQuantity: 1 });
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").countBy({
        organizationId: "organization-a",
        bookingId: "occurrence-complete",
      })).resolves.toBe(2);
  });

  test("rolls back a finite counter after a post-increment allocation failure", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-fixed"),
      [createRequirement(
        "offering-fixed",
        "instructor",
        "RESOURCE",
        "instructor",
      )],
    );
    const allocationTable = fixture.dataSource
      .getMetadata("ReserbaseBookingAllocation").tablePath;
    await fixture.dataSource.query(
      `CREATE TRIGGER "reject_post_increment_allocation" `
        + `BEFORE INSERT ON "${allocationTable}" `
        + `WHEN NEW."booking_id" = 'post-increment-failure' `
        + `BEGIN SELECT RAISE(ABORT, 'forced allocation failure'); END`,
    );
    const inventory = typeormAdapter.createTypeOrmOccurrenceInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(fixture.contextA, occurrenceInput(
      "post-increment-failure",
      [allocation(
        "post-increment-failure",
        "instructor",
        "RESOURCE",
        "instructor",
      )],
    ))).rejects.toThrow();
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-one",
      })).resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "post-increment-failure",
    })).resolves.toBe(0);
    await expect(fixture.dataSource
      .getRepository("ReserbaseBookingAllocation").countBy({
        organizationId: "organization-a",
        bookingId: "post-increment-failure",
      })).resolves.toBe(0);
  });

  test("rejects fixed-occurrence allocation ranges that do not match the occurrence", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.contextA,
      createPolicy("offering-fixed"),
      [createRequirement(
        "offering-fixed",
        "instructor",
        "RESOURCE",
        "instructor",
      )],
    );
    const shifted = {
      ...allocation(
        "occurrence-shifted",
        "instructor",
        "RESOURCE",
        "instructor",
      ),
      allocationStartInstant: "2026-07-20T10:30:00.000Z",
      allocationEndInstant: "2026-07-20T11:30:00.000Z",
    };
    const inventory = typeormAdapter.createTypeOrmOccurrenceInventoryRepository(
      fixture.dataSource,
    );

    await expect(inventory.reserve(
      fixture.contextA,
      occurrenceInput("occurrence-shifted", [shifted]),
    )).rejects.toThrow(TypeError);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-one",
      })).resolves.toMatchObject({ reservedQuantity: 0 });
  });

  test("persists deferred pool capacity and manual unmet assignment without confirming", async () => {
    const approvalFixture = await createFixture();
    const approvalRequirement = createRequirement(
      "offering-on-demand",
      "technician",
      "RESOURCE_POOL",
      "technicians",
      { deferredPoolCapacity: 5 },
    );
    await approvalFixture.requirements.replace(
      approvalFixture.contextA,
      createPolicy("offering-on-demand", "ASSIGN_AT_APPROVAL"),
      [approvalRequirement],
    );
    const approvalInventory = typeormAdapter
      .createTypeOrmOnDemandInventoryRepository(approvalFixture.dataSource);
    await expect(approvalInventory.reserve(
      approvalFixture.contextA,
      onDemandInput(
        "approval",
        [allocation("approval", "technician", "RESOURCE_POOL", "technicians")],
        "PENDING",
      ),
    )).resolves.toMatchObject({ status: "PENDING" });
    await expect(approvalFixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "approval",
      })).resolves.toMatchObject({
        status: "PENDING",
        unmetRequirements: JSON.stringify(["technician"]),
      });
    await expect(approvalFixture.dataSource
      .getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "approval",
      })).resolves.toMatchObject({
        targetKind: "RESOURCE_POOL",
        targetId: "technicians",
        quantity: 5,
      });

    const manualFixture = await createFixture();
    await manualFixture.requirements.replace(
      manualFixture.contextA,
      createPolicy("offering-on-demand", "MANUAL_ASSIGNMENT"),
      [createRequirement(
        "offering-on-demand",
        "bay",
        "RESOURCE",
        "bay",
      )],
    );
    const manualInventory = typeormAdapter
      .createTypeOrmOnDemandInventoryRepository(manualFixture.dataSource);
    await expect(manualInventory.reserve(
      manualFixture.contextA,
      onDemandInput("manual", [], "PENDING"),
    )).resolves.toEqual({
      bookingId: "manual",
      status: "PENDING",
      allocationIds: [],
    });
    await expect(manualFixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "manual",
      })).resolves.toMatchObject({
        status: "PENDING",
        unmetRequirements: JSON.stringify(["bay"]),
      });
    await expect(manualFixture.dataSource
      .getRepository("ReserbaseBookingAllocation").countBy({
        organizationId: "organization-a",
        bookingId: "manual",
      })).resolves.toBe(0);
    await expect(manualInventory.reserve(
      manualFixture.contextA,
      onDemandInput("manual-confirm", [], "CONFIRMED"),
    )).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
  });

  test("rejects empty allocations unless a complete manual configuration is pending", async () => {
    const unconfigured = await createFixture();
    const unconfiguredInventory = typeormAdapter
      .createTypeOrmOnDemandInventoryRepository(unconfigured.dataSource);
    await expect(unconfiguredInventory.reserve(
      unconfigured.contextA,
      onDemandInput("unconfigured-empty", [], "PENDING"),
    )).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });

    const configured = await createFixture();
    await configured.requirements.replace(
      configured.contextA,
      createPolicy("offering-on-demand", "ASSIGN_AT_HOLD"),
      [createRequirement(
        "offering-on-demand",
        "bay",
        "RESOURCE",
        "bay",
      )],
    );
    const configuredInventory = typeormAdapter
      .createTypeOrmOnDemandInventoryRepository(configured.dataSource);
    await expect(configuredInventory.reserve(
      configured.contextA,
      onDemandInput("configured-empty", [], "PENDING"),
    )).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });

    await expect(unconfiguredInventory.reserve(
      unconfigured.contextA,
      onDemandInput("confirmed-empty", [], "CONFIRMED"),
    )).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
  });
});
