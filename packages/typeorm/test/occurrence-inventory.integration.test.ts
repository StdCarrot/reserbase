import * as core from "@reserbase/core";
import { DataSource, type Logger } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as typeormAdapter from "../src/index.js";
import { namespaceTableName } from "../src/namespace.js";

type OccurrenceCapacityState = "FINITE" | "UNLIMITED";
type OccurrenceState = "PUBLISHED" | "CLOSED";

type AllocationValue = Readonly<{
  allocationEndInstant: string;
  allocationStartInstant: string;
  bookingAllocationId: string;
  quantity: number;
  resourceRequirementId: string | null;
  targetId: string;
  targetKind: "RESOURCE" | "RESOURCE_POOL";
  timeZone: string;
}>;

type OccurrenceValue = Readonly<{
  capacity: number | null;
  capacityState: OccurrenceCapacityState;
  endInstant: string;
  occurrenceId: string;
  organizationId: string;
  reservedQuantity: number | null;
  scopeNodeId: string;
  serviceOfferingId: string;
  startInstant: string;
  state: OccurrenceState;
  timeZone: string;
}>;

type ReservationValue = Readonly<{
  allocations?: readonly AllocationValue[];
  bookingId: string;
  endInstant: string;
  externalIdentifiers: Readonly<Record<string, unknown>>;
  metadata: Readonly<Record<string, unknown>>;
  occurrenceId: string;
  participantIds: readonly string[];
  policySnapshot: Readonly<Record<string, unknown>>;
  priceSnapshot: Readonly<Record<string, unknown>>;
  quantity: number;
  scopeNodeId: string;
  serviceOfferingId: string;
  startInstant: string;
  timeZone: string;
  unmetRequirements: readonly string[];
}>;

type ReleaseValue = Readonly<{
  bookingId: string;
  occurrenceId: string;
  terminalOutcome:
    | Readonly<{ status: "CANCELLED"; reason: string | null }>
    | Readonly<{ status: "REJECTED" | "EXPIRED" | "COMPLETED" | "NO_SHOW" }>;
}>;

type OccurrenceInventoryRepository = Readonly<{
  release(
    context: core.TrustedOrganizationContext,
    input: ReleaseValue,
  ): Promise<Readonly<{ bookingId: string; occurrenceId: string; status: string }>>;
  reserve(
    context: core.TrustedOrganizationContext,
    input: ReservationValue,
  ): Promise<Readonly<{ bookingId: string; occurrenceId: string; status: string }>>;
}>;

type RetryOptions = Readonly<{
  baseDelayMilliseconds: number;
  delay: (milliseconds: number) => Promise<void>;
  random: () => number;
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

function createOccurrence(value: OccurrenceValue): OccurrenceValue {
  const factory = requireFunction<(
    value: OccurrenceValue,
  ) => OccurrenceValue>(coreApi.createOccurrence, "createOccurrence");
  return factory(value);
}

function requireCreatedOccurrence(value: OccurrenceValue): OccurrenceValue {
  const validator = requireFunction<(
    value: OccurrenceValue,
  ) => OccurrenceValue>(
    coreApi.requireCreatedOccurrence,
    "requireCreatedOccurrence",
  );
  return validator(value);
}

function createReservation(value: ReservationValue): ReservationValue {
  const factory = requireFunction<(
    value: ReservationValue,
  ) => ReservationValue>(
    coreApi.createOccurrenceReservationInput,
    "createOccurrenceReservationInput",
  );
  return factory(value);
}

function createRelease(value: ReleaseValue): ReleaseValue {
  const factory = requireFunction<(
    value: ReleaseValue,
  ) => ReleaseValue>(
    coreApi.createOccurrenceReleaseInput,
    "createOccurrenceReleaseInput",
  );
  return factory(value);
}

function createInventoryRepository(
  dataSource: DataSource,
  retryOptions?: RetryOptions,
): OccurrenceInventoryRepository {
  const factory = requireFunction<(
    dataSource: DataSource,
    retryOptions?: RetryOptions,
  ) => OccurrenceInventoryRepository>(
    typeormApi.createTypeOrmOccurrenceInventoryRepository,
    "createTypeOrmOccurrenceInventoryRepository",
  );
  return factory(dataSource, retryOptions);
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

function occurrenceValue(
  occurrenceId: string,
  overrides: Partial<OccurrenceValue> = {},
): OccurrenceValue {
  return {
    organizationId: "organization-a",
    occurrenceId,
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    startInstant: "2026-07-20T10:00:00.000Z",
    endInstant: "2026-07-20T11:00:00.000Z",
    timeZone: "America/New_York",
    state: "PUBLISHED",
    capacityState: "FINITE",
    capacity: 3,
    reservedQuantity: 0,
    ...overrides,
  };
}

function reservationValue(
  bookingId: string,
  occurrence: OccurrenceValue,
  quantity = 1,
): ReservationValue {
  return {
    bookingId,
    occurrenceId: occurrence.occurrenceId,
    serviceOfferingId: occurrence.serviceOfferingId,
    scopeNodeId: occurrence.scopeNodeId,
    startInstant: occurrence.startInstant,
    endInstant: occurrence.endInstant,
    timeZone: occurrence.timeZone,
    quantity,
    participantIds: [`participant-${bookingId}`],
    policySnapshot: { approval: "NONE" },
    priceSnapshot: { amountMinor: 2_000, currency: "USD" },
    unmetRequirements: [],
    externalIdentifiers: { customerReference: `customer-${bookingId}` },
    metadata: { source: "occurrence-integration" },
  };
}

function releaseValue(
  bookingId: string,
  occurrenceId: string,
  terminalOutcome: ReleaseValue["terminalOutcome"] = {
    status: "CANCELLED",
    reason: "Customer request",
  },
): ReleaseValue {
  return { bookingId, occurrenceId, terminalOutcome };
}

function offeringSchedule(
  leadTimeMinutes = 0,
  bookingHorizonMinutes = 525_600,
  timeZone = "UTC",
) {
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
    leadTimeMinutes,
    bookingHorizonMinutes,
  });
}

async function insertOccurrence(
  dataSource: DataSource,
  input: OccurrenceValue,
) {
  const occurrence = createOccurrence(input);
  await dataSource.getRepository("ReserbaseOccurrence").insert({
    organizationId: occurrence.organizationId,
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
  });
  return occurrence;
}

async function occurrenceRow(dataSource: DataSource, occurrenceId: string) {
  return dataSource.getRepository("ReserbaseOccurrence").findOneByOrFail({
    organizationId: "organization-a",
    occurrenceId,
  }) as Promise<{
    capacity: number | null;
    capacityState: OccurrenceCapacityState;
    reservedQuantity: number | null;
    state: OccurrenceState;
  }>;
}

async function sqliteTableSql(dataSource: DataSource, tableName: string) {
  const rows = await dataSource.query(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    [tableName],
  ) as Array<{ sql: string }>;
  return rows[0]?.sql ?? "";
}

async function createFixture() {
  const queries: string[] = [];
  const logger: Logger = {
    logQuery(query) {
      queries.push(query);
    },
    logQueryError() {},
    logQuerySlow() {},
    logSchemaBuild() {},
    logMigration() {},
    log() {},
  };
  const namespace = typeormAdapter.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "occurrence_",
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
    logging: ["query"],
    logger,
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  const contextA = context("organization-a");
  const contextB = context("organization-b");
  for (const [activeContext, suffix] of [
    [contextA, "a"],
    [contextB, "b"],
  ] as const) {
    await tenancy.systemOrganizations.insert({
      organizationId: activeContext.organizationId,
      displayName: `Organization ${suffix.toUpperCase()}`,
      state: "ACTIVE",
    });
    await tenancy.scopeHierarchy.createScope(activeContext, {
      scopeNodeId: "location",
      kind: "LOCATION",
      displayName: "Location",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await tenancy.services.insert(activeContext, {
      serviceId: `service-${suffix}`,
      displayName: "Admission",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(activeContext, {
      serviceOfferingId: "offering-fixed",
      serviceId: `service-${suffix}`,
      scopeNodeId: "location",
      displayName: "Fixed admission",
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
  }
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "principal-shared",
    kind: "principal",
  });
  const schedules = typeormAdapter.createTypeOrmScheduleRepository(dataSource);
  for (const activeContext of [contextA, contextB]) {
    await schedules.replace(
      activeContext,
      core.createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: "offering-fixed",
      }),
      offeringSchedule(),
    );
  }
  const databaseTimeReads = useFixedDatabaseTime(
    dataSource,
    "2026-07-16T00:00:00.000Z",
  );
  return {
    configuration,
    contextA,
    contextB,
    dataSource,
    databaseTimeReads,
    inventory: createInventoryRepository(dataSource),
    namespace,
    queries,
    schedules,
    tenancy,
  };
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
        arguments_[0]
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

function injectSqliteBeginImmediateFailures(
  dataSource: DataSource,
  failureCount: number,
) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  const instrumentedQueryRunners = new WeakSet<object>();
  let beginAttempts = 0;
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
      if (arguments_[0] === "BEGIN IMMEDIATE") {
        beginAttempts += 1;
        if (beginAttempts <= failureCount) {
          throw Object.assign(new Error("database is busy"), {
            code: "SQLITE_BUSY",
          });
        }
      }
      return originalQuery(...arguments_);
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return () => beginAttempts;
}

function immediateRetryOptions(delays: number[]): RetryOptions {
  return {
    baseDelayMilliseconds: 0,
    delay: async (milliseconds) => {
      delays.push(milliseconds);
    },
    random: () => 0,
  };
}

describe("TypeORM fixed-occurrence inventory", () => {
  test("availability exposes only bookable stored occurrences across a repeated local hour", async () => {
    const { contextA, dataSource } = await createFixture();
    const firstStart = "2026-11-01T05:30:00.000Z";
    const secondStart = "2026-11-01T06:30:00.000Z";
    const firstEnd = "2026-11-01T06:30:00.000Z";
    const secondEnd = "2026-11-01T07:30:00.000Z";
    for (const [id, startInstant, endInstant, overrides] of [
      ["first", firstStart, firstEnd, { reservedQuantity: 2 }],
      ["second", secondStart, secondEnd, {
        capacityState: "UNLIMITED", capacity: null, reservedQuantity: null,
      }],
      ["closed", "2026-11-01T08:00:00.000Z", "2026-11-01T09:00:00.000Z", {
        state: "CLOSED",
      }],
      ["full", "2026-11-01T09:00:00.000Z", "2026-11-01T10:00:00.000Z", {
        reservedQuantity: 3,
      }],
      ["short", "2026-11-01T10:00:00.000Z", "2026-11-01T10:30:00.000Z", {}],
      ["previous-day", "2026-11-01T03:30:00.000Z", "2026-11-01T04:30:00.000Z", {}],
      ["foreign", "2026-11-01T11:00:00.000Z", "2026-11-01T12:00:00.000Z", {
        organizationId: "organization-b",
      }],
    ] as const) {
      await insertOccurrence(dataSource, occurrenceValue(id, {
        startInstant,
        endInstant,
        ...overrides,
      }));
    }

    const availability = typeormAdapter
      .createTypeOrmPublicScheduleAvailabilityRepository(dataSource);
    const slots = await availability.readAvailability(
      core.createOrganizationOperationScope(contextA),
      {
        serviceOfferingId: "offering-fixed",
        startLocalDate: "2026-11-01",
        endLocalDate: "2026-11-01",
        durationMinutes: 60,
        displayTimeZone: "America/Los_Angeles",
      },
    );
    expect(slots).toHaveLength(2);
    expect(slots).toEqual([
      {
        occurrenceId: "first",
        startInstant: firstStart,
        endInstant: firstEnd,
        allocationStartInstant: firstStart,
        allocationEndInstant: firstEnd,
        displayTimeZone: "America/Los_Angeles",
      },
      {
        occurrenceId: "second",
        startInstant: secondStart,
        endInstant: secondEnd,
        allocationStartInstant: secondStart,
        allocationEndInstant: secondEnd,
        displayTimeZone: "America/Los_Angeles",
      },
    ]);
  });

  test("co-timed occurrences can be selected by ID and reserved independently", async () => {
    const { contextA, dataSource, inventory } = await createFixture();
    const first = await insertOccurrence(dataSource, occurrenceValue("a", { capacity: 1 }));
    await insertOccurrence(dataSource, occurrenceValue("b", { capacity: 1 }));
    const availability = typeormAdapter
      .createTypeOrmPublicScheduleAvailabilityRepository(dataSource);
    const readAvailability = () => availability.readAvailability(
      core.createOrganizationOperationScope(contextA),
      {
        serviceOfferingId: "offering-fixed",
        startLocalDate: "2026-07-20",
        endLocalDate: "2026-07-20",
        durationMinutes: 60,
      },
    );
    const slots = await readAvailability();
    expect(slots).toMatchObject([
      { occurrenceId: "a", startInstant: first.startInstant, displayTimeZone: "UTC" },
      { occurrenceId: "b", startInstant: first.startInstant, displayTimeZone: "UTC" },
    ]);
    await inventory.reserve(contextA, createReservation(reservationValue(
      "booking-a", { ...first, occurrenceId: slots[0]!.occurrenceId! },
    )));
    expect(await readAvailability()).toMatchObject([{ occurrenceId: "b" }]);
  });

  test("availability includes occurrences exactly on the lead time and horizon boundaries", async () => {
    const { contextA, dataSource, schedules } = await createFixture();
    await schedules.replace(
      contextA,
      core.createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: "offering-fixed",
      }),
      offeringSchedule(600, 720),
    );
    for (const [id, start, end] of [
      ["before", "09:59", "10:29"],
      ["earliest", "10:00", "10:30"],
      ["latest", "12:00", "12:30"],
      ["after", "12:01", "12:31"],
    ] as const) {
      await insertOccurrence(dataSource, occurrenceValue(id, {
        startInstant: `2026-07-16T${start}:00.000Z`,
        endInstant: `2026-07-16T${end}:00.000Z`,
      }));
    }

    const availability = typeormAdapter
      .createTypeOrmPublicScheduleAvailabilityRepository(dataSource);
    const slots = await availability.readAvailability(
      core.createOrganizationOperationScope(contextA),
      {
        serviceOfferingId: "offering-fixed",
        startLocalDate: "2026-07-16",
        endLocalDate: "2026-07-16",
        durationMinutes: 30,
        displayTimeZone: "UTC",
      },
    );
    expect(slots.map(({ startInstant }) => startInstant)).toEqual([
      "2026-07-16T10:00:00.000Z",
      "2026-07-16T12:00:00.000Z",
    ]);
  });

  test("exports immutable authenticated occurrence and operation contracts", () => {
    expect(typeof coreApi.createOccurrence).toBe("function");
    expect(typeof coreApi.createOccurrenceReservationInput).toBe("function");
    expect(typeof coreApi.createOccurrenceReleaseInput).toBe("function");
    expect(typeof typeormApi.createTypeOrmOccurrenceInventoryRepository)
      .toBe("function");
    const occurrence = createOccurrence(occurrenceValue("occurrence-contract"));
    const reservation = createReservation(
      reservationValue("booking-contract", occurrence),
    );
    const release = createRelease(releaseValue(
      "booking-contract",
      occurrence.occurrenceId,
    ));

    expect(Object.isFrozen(occurrence)).toBe(true);
    expect(Object.isFrozen(reservation)).toBe(true);
    expect(Object.isFrozen(release)).toBe(true);
    expect(Object.isFrozen(release.terminalOutcome)).toBe(true);
    expect(() => requireCreatedOccurrence({ ...occurrence })).toThrow(
      "Occurrence must be created by createOccurrence.",
    );
  });

  test("rejects non-empty allocations when a fixed offering has no resource configuration", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-unconfigured-allocation"),
    );
    const allocation = {
      bookingAllocationId: "unconfigured-allocation",
      resourceRequirementId: null,
      targetKind: "RESOURCE" as const,
      targetId: "unconfigured-resource",
      quantity: 1,
      allocationStartInstant: occurrence.startInstant,
      allocationEndInstant: occurrence.endInstant,
      timeZone: occurrence.timeZone,
    };

    await expect(fixture.inventory.reserve(
      fixture.contextA,
      createReservation({
        ...reservationValue("booking-unconfigured-allocation", occurrence),
        allocations: [allocation],
      }),
    )).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
    await expect(occurrenceRow(
      fixture.dataSource,
      occurrence.occurrenceId,
    )).resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "booking-unconfigured-allocation",
    })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingAllocation",
    ).countBy({
      organizationId: "organization-a",
      bookingAllocationId: "unconfigured-allocation",
    })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseInventoryGuard")
      .countBy({ organizationId: "organization-a" })).resolves.toBe(0);
  });

  test("applies and exactly reverses the current occurrence migration", async () => {
    const namespace = typeormAdapter.createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "occurrence_migration_",
    });
    const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(
      namespace,
    );
    expect(configuration.migrations.at(5)?.name).toMatch(/0000000000006$/);
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...configuration.migrations.slice(0, 6)],
      synchronize: false,
    });
    openDataSources.add(dataSource);
    await dataSource.initialize();
    await dataSource.runMigrations();
    const occurrenceTable = namespaceTableName(namespace, "occurrence");
    const columns = await dataSource.query(
      `PRAGMA table_info("${occurrenceTable}")`,
    ) as Array<{ name: string; pk: number }>;
    expect(columns.map(({ name }) => name)).toEqual([
      "organization_id",
      "occurrence_id",
      "service_offering_id",
      "scope_node_id",
      "start_at",
      "end_at",
      "time_zone",
      "state",
      "capacity_state",
      "capacity",
      "reserved_quantity",
    ]);
    expect(columns.filter(({ pk }) => pk > 0).map(({ name }) => name))
      .toEqual(["organization_id", "occurrence_id"]);
    const occurrenceSql = await sqliteTableSql(dataSource, occurrenceTable);
    expect(occurrenceSql).toContain("'PUBLISHED', 'CLOSED'");
    expect(occurrenceSql).toContain("'FINITE', 'UNLIMITED'");
    expect(occurrenceSql).toContain('"reserved_quantity" <= "capacity"');
    expect(occurrenceSql).toContain('"start_at" < "end_at"');
    const foreignKeys = await dataSource.query(
      `PRAGMA foreign_key_list("${occurrenceTable}")`,
    ) as Array<{ from: string; table: string; to: string }>;
    expect(foreignKeys.map(({ from, to }) => [from, to])).toEqual(
      expect.arrayContaining([
        ["organization_id", "organization_id"],
        ["organization_id", "organization_id"],
        ["service_offering_id", "service_offering_id"],
        ["organization_id", "organization_id"],
        ["scope_node_id", "scope_node_id"],
      ]),
    );

    await dataSource.undoLastMigration();
    expect(await sqliteTableSql(dataSource, occurrenceTable)).toBe("");
    expect(await sqliteTableSql(
      dataSource,
      namespaceTableName(namespace, "booking"),
    )).not.toBe("");
  });

  test("reserves the final finite quantity and writes the complete booking", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-final", {
        capacity: 3,
        reservedQuantity: 1,
      }),
    );
    const input = createReservation(
      reservationValue("booking-final", occurrence, 2),
    );

    await expect(fixture.inventory.reserve(fixture.contextA, input)).resolves
      .toEqual({
        bookingId: "booking-final",
        occurrenceId: "occurrence-final",
        status: "CONFIRMED",
      });
    expect(fixture.databaseTimeReads()).toBeGreaterThan(0);
    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({ capacity: 3, reservedQuantity: 3 });
    const booking = await fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "booking-final",
      }) as Record<string, unknown>;
    expect(booking).toMatchObject({
      serviceOfferingId: "offering-fixed",
      scopeNodeId: "location",
      createdByPrincipalId: "principal-shared",
      occurrenceId: "occurrence-final",
      bookingSeriesId: null,
      recurrenceId: null,
      timeZone: "America/New_York",
      partySize: 2,
      participantIds: JSON.stringify(["participant-booking-final"]),
      status: "CONFIRMED",
      policySnapshot: JSON.stringify({ approval: "NONE" }),
      priceSnapshot: JSON.stringify({ amountMinor: 2_000, currency: "USD" }),
      unmetRequirements: "[]",
      holdExpiresAt: null,
      cancelledAt: null,
      completedAt: null,
      externalIdentifiers: JSON.stringify({
        customerReference: "customer-booking-final",
      }),
      metadata: JSON.stringify({ source: "occurrence-integration" }),
    });
    expect(booking.startAt).toEqual(new Date(occurrence.startInstant));
    expect(booking.endAt).toEqual(new Date(occurrence.endInstant));
    expect(booking.createdAt).toBeInstanceOf(Date);
    expect(booking.updatedAt).toEqual(booking.createdAt);
    await expect(fixture.dataSource.getRepository(
      "ReserbaseBookingAllocation",
    ).countBy({ organizationId: "organization-a", bookingId: "booking-final" }))
      .resolves.toBe(0);

    await expect(fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue("booking-overflow", occurrence, 1)),
    )).rejects.toMatchObject({
      code: "INVENTORY_CAPACITY_CONFLICT",
      details: { retryable: false },
    });
    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({ reservedQuantity: 3 });
  });

  test("rejects unmet requirements before confirming or changing inventory", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-unmet-requirements"),
    );
    expect(() => createReservation({
      ...reservationValue("booking-unmet-requirements", occurrence),
      unmetRequirements: ["manual-approval"],
    })).toThrow(
      "Confirmed occurrence reservations must not contain unmet requirements.",
    );
    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "booking-unmet-requirements",
    })).resolves.toBe(0);
  });

  test("rejects a closed occurrence without creating a booking", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-closed", { state: "CLOSED" }),
    );
    await expect(fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue("booking-closed", occurrence)),
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").count())
      .resolves.toBe(0);
  });

  test("releases one booking once and preserves its occurrence history", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-release"),
    );
    await fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue("booking-release", occurrence, 2)),
    );
    const release = createRelease(releaseValue(
      "booking-release",
      occurrence.occurrenceId,
    ));

    await expect(fixture.inventory.release(fixture.contextA, release)).resolves
      .toEqual({
        bookingId: "booking-release",
        occurrenceId: occurrence.occurrenceId,
        status: "CANCELLED",
      });
    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({ reservedQuantity: 0 });
    const booking = await fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "booking-release",
      }) as Record<string, unknown>;
    expect(booking).toMatchObject({
      occurrenceId: occurrence.occurrenceId,
      status: "CANCELLED",
      cancelledByPrincipalId: "principal-shared",
      cancellationReason: "Customer request",
    });
    expect(booking.cancelledAt).toBeInstanceOf(Date);
    await expect(fixture.inventory.release(fixture.contextA, release))
      .rejects.toMatchObject({
        code: "OCCURRENCE_INVENTORY_ALREADY_RELEASED",
        details: { retryable: false },
      });
    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({ reservedQuantity: 0 });
  });

  test("rejects release when the booking snapshot does not link to the occurrence", async () => {
    const fixture = await createFixture();
    await fixture.tenancy.scopeHierarchy.createScope(fixture.contextA, {
      scopeNodeId: "other-location",
      kind: "LOCATION",
      displayName: "Other location",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await fixture.tenancy.serviceOfferings.insert(fixture.contextA, {
      serviceOfferingId: "offering-fixed-other",
      serviceId: "service-a",
      scopeNodeId: "other-location",
      displayName: "Other fixed admission",
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    const originalOccurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-link-original"),
    );
    const linkedOccurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-link-other", {
        serviceOfferingId: "offering-fixed-other",
        scopeNodeId: "other-location",
        startInstant: "2026-07-21T12:00:00.000Z",
        endInstant: "2026-07-21T13:30:00.000Z",
        timeZone: "Asia/Tokyo",
        reservedQuantity: 2,
      }),
    );
    await fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue(
        "booking-link-mismatch",
        originalOccurrence,
        2,
      )),
    );
    await fixture.dataSource.getRepository("ReserbaseBooking").update({
      organizationId: "organization-a",
      bookingId: "booking-link-mismatch",
    }, { occurrenceId: linkedOccurrence.occurrenceId });

    await expect(fixture.inventory.release(
      fixture.contextA,
      createRelease(releaseValue(
        "booking-link-mismatch",
        linkedOccurrence.occurrenceId,
      )),
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(occurrenceRow(
      fixture.dataSource,
      originalOccurrence.occurrenceId,
    )).resolves.toMatchObject({ reservedQuantity: 2 });
    await expect(occurrenceRow(
      fixture.dataSource,
      linkedOccurrence.occurrenceId,
    )).resolves.toMatchObject({ reservedQuantity: 2 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "booking-link-mismatch",
      })).resolves.toMatchObject({
        occurrenceId: linkedOccurrence.occurrenceId,
        serviceOfferingId: originalOccurrence.serviceOfferingId,
        scopeNodeId: originalOccurrence.scopeNodeId,
        startAt: new Date(originalOccurrence.startInstant),
        endAt: new Date(originalOccurrence.endInstant),
        timeZone: originalOccurrence.timeZone,
        status: "CONFIRMED",
      });
  });

  test("rolls back an underflowing release and leaves the booking active", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-underflow"),
    );
    await fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue("booking-underflow", occurrence, 2)),
    );
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: occurrence.occurrenceId,
    }, { reservedQuantity: 1 });

    await expect(fixture.inventory.release(
      fixture.contextA,
      createRelease(releaseValue("booking-underflow", occurrence.occurrenceId)),
    )).rejects.toMatchObject({
      code: "OCCURRENCE_INVENTORY_RELEASE_CONFLICT",
      details: { retryable: false },
    });
    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({ reservedQuantity: 1 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "booking-underflow",
      })).resolves.toMatchObject({ status: "CONFIRMED", cancelledAt: null });
  });

  test("reserves and releases unlimited inventory without a counter update", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-unlimited", {
        capacityState: "UNLIMITED",
        capacity: null,
        reservedQuantity: null,
      }),
    );
    fixture.queries.length = 0;
    await fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue("booking-unlimited", occurrence, 50)),
    );
    await fixture.inventory.release(
      fixture.contextA,
      createRelease(releaseValue(
        "booking-unlimited",
        occurrence.occurrenceId,
        { status: "EXPIRED" },
      )),
    );

    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({
        capacityState: "UNLIMITED",
        capacity: null,
        reservedQuantity: null,
      });
    const occurrenceTable = namespaceTableName(fixture.namespace, "occurrence");
    expect(fixture.queries.some((query) => (
      query.startsWith("UPDATE") && query.includes(occurrenceTable)
    ))).toBe(false);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "booking-unlimited",
      })).resolves.toMatchObject({ status: "EXPIRED", occurrenceId: occurrence.occurrenceId });
  });

  test("uses database time and inclusive lead and horizon boundaries", async () => {
    const fixture = await createFixture();
    await fixture.schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: "offering-fixed",
      }),
      offeringSchedule(60, 120),
    );
    const databaseTimeReads = useFixedDatabaseTime(
      fixture.dataSource,
      "2026-07-20T10:00:00.000Z",
    );
    const cases = [
      ["lead-inclusive", "2026-07-20T11:00:00.000Z", true],
      ["horizon-inclusive", "2026-07-20T12:00:00.000Z", true],
      ["before-lead", "2026-07-20T10:59:59.999Z", false],
      ["after-horizon", "2026-07-20T12:00:00.001Z", false],
    ] as const;
    for (const [id, startInstant, eligible] of cases) {
      const endInstant = new Date(
        new Date(startInstant).getTime() + 30 * 60_000,
      ).toISOString();
      const occurrence = await insertOccurrence(
        fixture.dataSource,
        occurrenceValue(`occurrence-${id}`, { startInstant, endInstant }),
      );
      const reservation = fixture.inventory.reserve(
        fixture.contextA,
        createReservation(reservationValue(`booking-${id}`, occurrence)),
      );
      if (eligible) {
        await expect(reservation).resolves.toMatchObject({
          bookingId: `booking-${id}`,
        });
      } else {
        await expect(reservation).rejects.toMatchObject({
          code: "OCCURRENCE_NOT_ELIGIBLE",
          details: { retryable: false },
        });
      }
    }
    expect(databaseTimeReads()).toBe(4);
  });

  test("persists the occurrence timezone snapshot after schedule changes", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-timezone", {
        timeZone: "America/Los_Angeles",
      }),
    );
    await fixture.schedules.replace(
      fixture.contextA,
      core.createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: "offering-fixed",
      }),
      offeringSchedule(0, 525_600, "Asia/Tokyo"),
    );
    await fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue("booking-timezone", occurrence)),
    );
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "booking-timezone",
      })).resolves.toMatchObject({
        startAt: new Date(occurrence.startInstant),
        endAt: new Date(occurrence.endInstant),
        timeZone: "America/Los_Angeles",
      });
  });

  test("does not disclose an occurrence from another organization", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-private", {
        organizationId: "organization-b",
      }),
    );
    await expect(fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue("booking-private", occurrence)),
    )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").count())
      .resolves.toBe(0);
  });

  test("rolls back the counter when booking insertion fails", async () => {
    const fixture = await createFixture();
    const first = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-duplicate-first"),
    );
    const second = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-duplicate-second"),
    );
    await fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue("booking-duplicate", first)),
    );
    await expect(fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue("booking-duplicate", second)),
    )).rejects.toBeDefined();
    await expect(occurrenceRow(fixture.dataSource, second.occurrenceId))
      .resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "booking-duplicate",
    })).resolves.toBe(1);
  });

  test("rejects persistence instants outside the common range before database work", async () => {
    const fixture = await createFixture();
    const occurrence = occurrenceValue("occurrence-persistence", {
      startInstant: "0999-12-31T23:00:00.000Z",
      endInstant: "1000-01-01T00:00:00.000Z",
    });
    const input = createReservation(
      reservationValue("booking-persistence", occurrence),
    );
    fixture.queries.length = 0;
    await expect(fixture.inventory.reserve(fixture.contextA, input))
      .rejects.toThrow(
        "Reservation persistence instant must be from "
          + "1000-01-01T00:00:00.000Z through "
          + "9999-12-31T23:59:59.999Z.",
      );
    expect(fixture.queries).toEqual([]);
  });

  test("authenticates context and operation inputs before property access", async () => {
    const fixture = await createFixture();
    let reservationReads = 0;
    const accessorReservation = Object.defineProperty({}, "bookingId", {
      enumerable: true,
      get() {
        reservationReads += 1;
        return "booking-accessor";
      },
    });
    let releaseReads = 0;
    const proxyRelease = new Proxy({}, {
      get(target, property, receiver) {
        releaseReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(fixture.inventory.reserve(
      fixture.contextA,
      accessorReservation as never,
    )).rejects.toThrow(
      "Occurrence reservation input must be created by "
        + "createOccurrenceReservationInput.",
    );
    await expect(fixture.inventory.release(
      fixture.contextA,
      proxyRelease as never,
    )).rejects.toThrow(
      "Occurrence release input must be created by createOccurrenceReleaseInput.",
    );
    await expect(fixture.inventory.reserve(
      {} as core.TrustedOrganizationContext,
      proxyRelease as never,
    )).rejects.toThrow("An active organization context is required.");
    expect(reservationReads).toBe(0);
    expect(releaseReads).toBe(0);
  });

  test("serializes occurrence and existing SQLite writers through one queue", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-writer"),
    );
    await expect(Promise.all([
      fixture.inventory.reserve(
        fixture.contextA,
        createReservation(reservationValue("booking-writer", occurrence)),
      ),
      fixture.tenancy.services.insert(fixture.contextA, {
        serviceId: "service-concurrent-writer",
        displayName: "Concurrent writer",
        state: "ACTIVE",
      }),
      fixture.schedules.replace(
        fixture.contextA,
        core.createScheduleOwnerReference({
          kind: "OFFERING",
          ownerId: "offering-fixed",
        }),
        offeringSchedule(),
      ),
    ])).resolves.toHaveLength(3);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "booking-writer",
    })).resolves.toBe(1);
  });

  test("retries a complete reserve after one transient SQLite writer failure", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-retry-reserve"),
    );
    const beginAttempts = injectSqliteBeginImmediateFailures(
      fixture.dataSource,
      1,
    );
    const delays: number[] = [];
    const inventory = createInventoryRepository(
      fixture.dataSource,
      immediateRetryOptions(delays),
    );

    await expect(inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue(
        "booking-retry-reserve",
        occurrence,
        2,
      )),
    )).resolves.toMatchObject({ bookingId: "booking-retry-reserve" });
    expect(beginAttempts()).toBe(2);
    expect(delays).toEqual([0]);
    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({ reservedQuantity: 2 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "booking-retry-reserve",
    })).resolves.toBe(1);
  });

  test("retries a complete release after one transient SQLite writer failure", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-retry-release"),
    );
    await fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue(
        "booking-retry-release",
        occurrence,
        2,
      )),
    );
    const beginAttempts = injectSqliteBeginImmediateFailures(
      fixture.dataSource,
      1,
    );
    const delays: number[] = [];
    const inventory = createInventoryRepository(
      fixture.dataSource,
      immediateRetryOptions(delays),
    );

    await expect(inventory.release(
      fixture.contextA,
      createRelease(releaseValue(
        "booking-retry-release",
        occurrence.occurrenceId,
      )),
    )).resolves.toMatchObject({ status: "CANCELLED" });
    expect(beginAttempts()).toBe(2);
    expect(delays).toEqual([0]);
    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({
        organizationId: "organization-a",
        bookingId: "booking-retry-release",
      })).resolves.toMatchObject({ status: "CANCELLED" });
  });

  test("maps exhausted occurrence retries to stable contention", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-retry-exhausted"),
    );
    const beginAttempts = injectSqliteBeginImmediateFailures(
      fixture.dataSource,
      3,
    );
    const delays: number[] = [];
    const inventory = createInventoryRepository(
      fixture.dataSource,
      immediateRetryOptions(delays),
    );

    await expect(inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue(
        "booking-retry-exhausted",
        occurrence,
      )),
    )).rejects.toMatchObject({
      code: "INVENTORY_CONTENTION",
      details: { retryable: true },
    });
    expect(beginAttempts()).toBe(3);
    expect(delays).toEqual([0, 0]);
    await expect(occurrenceRow(fixture.dataSource, occurrence.occurrenceId))
      .resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "booking-retry-exhausted",
    })).resolves.toBe(0);
  });

  test("does not retry a stable occurrence capacity conflict", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-stable-capacity", { capacity: 1 }),
    );
    const beginAttempts = injectSqliteBeginImmediateFailures(
      fixture.dataSource,
      0,
    );
    const delays: number[] = [];
    const inventory = createInventoryRepository(
      fixture.dataSource,
      immediateRetryOptions(delays),
    );

    await expect(inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue(
        "booking-stable-capacity",
        occurrence,
        2,
      )),
    )).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    expect(beginAttempts()).toBe(1);
    expect(delays).toEqual([]);
  });

  test("does not retry a stable occurrence release conflict", async () => {
    const fixture = await createFixture();
    const occurrence = await insertOccurrence(
      fixture.dataSource,
      occurrenceValue("occurrence-stable-release"),
    );
    await fixture.inventory.reserve(
      fixture.contextA,
      createReservation(reservationValue(
        "booking-stable-release",
        occurrence,
        2,
      )),
    );
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: occurrence.occurrenceId,
    }, { reservedQuantity: 1 });
    const beginAttempts = injectSqliteBeginImmediateFailures(
      fixture.dataSource,
      0,
    );
    const delays: number[] = [];
    const inventory = createInventoryRepository(
      fixture.dataSource,
      immediateRetryOptions(delays),
    );

    await expect(inventory.release(
      fixture.contextA,
      createRelease(releaseValue(
        "booking-stable-release",
        occurrence.occurrenceId,
      )),
    )).rejects.toMatchObject({
      code: "OCCURRENCE_INVENTORY_RELEASE_CONFLICT",
    });
    expect(beginAttempts()).toBe(1);
    expect(delays).toEqual([]);
  });
});
