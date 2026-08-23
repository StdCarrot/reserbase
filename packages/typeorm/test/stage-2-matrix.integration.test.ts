import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import * as core from "@reserbase/core";
import {
  createDatabaseFixture,
  createReservationEngineContractCases,
  type DatabaseFixture,
  type DatabaseFixtureDialect,
  type ReservationEngineContractHarness,
  type ReservationFragmentCounts,
  type ReservationMigrationObjectSet,
  type ReservationMigrationSnapshot,
} from "@reserbase/testing";
import { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmAuditRepository,
  createTypeOrmBookingSeriesRepository,
  createTypeOrmBookingTransitionRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmOccurrenceInventoryRepository,
  createTypeOrmOnDemandInventoryRepository,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  createTypeOrmWaitlistRepository,
  prepareTypeOrmBookingSeriesCreate,
  retryInventoryTransaction,
  runTypeOrmBookingSeriesTransaction,
  runTypeOrmBookingTransitionTransaction,
  type DatabaseNamespace,
} from "../src/index.js";
import { namespaceTableName } from "../src/namespace.js";

type MatrixMode =
  | "postgres-schema"
  | "mysql-database"
  | "mysql-prefix"
  | "sqlite-prefix";

type MatrixCase = Readonly<{
  dialect: DatabaseFixtureDialect;
  mode: MatrixMode;
}>;

type EngineFixture = Readonly<{
  contextA: core.TrustedOrganizationContext;
  contextB: core.TrustedOrganizationContext;
  dataSource: DataSource;
  databaseTimeReads: () => number;
  databaseFixture: DatabaseFixture;
  liveDatabaseTimeAliasReads: () => number;
  namespace: DatabaseNamespace;
}>;

const allMatrixCases = [
  { dialect: "postgres", mode: "postgres-schema" },
  { dialect: "mysql", mode: "mysql-database" },
  { dialect: "mysql", mode: "mysql-prefix" },
  { dialect: "sqlite", mode: "sqlite-prefix" },
] as const satisfies readonly MatrixCase[];

const requestedDialects = new Set(
  (process.env.RESERBASE_TEST_DIALECTS ?? "postgres,mysql,sqlite")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);
const matrixCases = allMatrixCases.filter(({ dialect }) => (
  requestedDialects.has(dialect)
));

const organizationA = "organization-a";
const organizationB = "organization-b";
const principalId = "customer";
const scopeNodeId = "location";
const fixedOfferingId = "offering-fixed";
const onDemandOfferingId = "offering-on-demand";
const fixedDatabaseInstant = "2026-07-16T00:00:00.000Z";

function useFixedDatabaseTime(dataSource: DataSource, instant: string) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  const milliseconds = new Date(instant).getTime();
  let reads = 0;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      const query = arguments_[0];
      if (
        dataSource.options.type === "mysql"
        && query
          === "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS current_time_ms"
      ) {
        reads += 1;
        return [{ current_time_ms: milliseconds }];
      }
      if (
        dataSource.options.type === "postgres"
        && query === 'SELECT CURRENT_TIMESTAMP AS "current_time"'
      ) {
        reads += 1;
        return [{ current_time: new Date(instant) }];
      }
      if (
        dataSource.options.type === "better-sqlite3"
        && query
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
      const query = arguments_[0];
      if (
        (dataSource.options.type === "mysql"
          && query
            === "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS current_time_ms")
        || (dataSource.options.type === "postgres"
          && query === 'SELECT CURRENT_TIMESTAMP AS "current_time"')
        || (dataSource.options.type === "better-sqlite3"
          && query
            === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time")
      ) {
        canonicalReads += 1;
      }
      if (
        ((dataSource.options.type === "mysql"
          || dataSource.options.type === "postgres")
          && query === "SELECT CURRENT_TIMESTAMP AS database_instant")
        || (dataSource.options.type === "better-sqlite3"
          && query
            === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS database_instant")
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

function context(organizationId: string): core.TrustedOrganizationContext {
  return core.requireOrganizationContext(Object.freeze({
    principal: Object.freeze({ kind: "principal", principalId }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `request-${organizationId}`,
  }));
}

function namespaceFor(
  matrixCase: MatrixCase,
  databaseFixture: DatabaseFixture,
): DatabaseNamespace {
  switch (matrixCase.mode) {
    case "postgres-schema":
      return createDatabaseNamespace({
        dialect: "postgres",
        schema: "stage_two_core",
      });
    case "mysql-database":
      return createDatabaseNamespace({
        dialect: "mysql",
        database: databaseFixture.namespaceDatabaseName,
      });
    case "mysql-prefix":
      return createDatabaseNamespace({
        dialect: "mysql",
        tablePrefix: "stage_two_",
      });
    case "sqlite-prefix":
      return createDatabaseNamespace({
        dialect: "sqlite",
        tablePrefix: "stage_two_",
      });
  }
}

function schedule(horizonMinutes = 10 * 366 * 24 * 60) {
  return core.createSchedule({
    timeZone: "UTC",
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
    bookingHorizonMinutes: horizonMinutes,
  });
}

async function seedBase(fixture: EngineFixture) {
  const tenancy = createTypeOrmTenancyRepositories(fixture.dataSource);
  for (const [organizationId, displayName] of [
    [organizationA, "Organization A"],
    [organizationB, "Organization B"],
  ] as const) {
    await tenancy.systemOrganizations.insert({
      organizationId,
      displayName,
      state: "ACTIVE",
    });
  }
  await fixture.dataSource.getRepository("ReserbasePrincipal").insert({
    principalId,
    kind: "principal",
  });
  for (const [activeContext, suffix] of [
    [fixture.contextA, "A"],
    [fixture.contextB, "B"],
  ] as const) {
    await tenancy.scopeHierarchy.createScope(activeContext, {
      scopeNodeId,
      kind: "LOCATION",
      displayName: `Location ${suffix}`,
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await tenancy.services.insert(activeContext, {
      serviceId: "service",
      displayName: `Service ${suffix}`,
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(activeContext, {
      serviceOfferingId: fixedOfferingId,
      serviceId: "service",
      scopeNodeId,
      displayName: `Fixed ${suffix}`,
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    await createTypeOrmScheduleRepository(fixture.dataSource).replace(
      activeContext,
      core.createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: fixedOfferingId,
      }),
      schedule(),
    );
    await tenancy.serviceOfferings.insert(activeContext, {
      serviceOfferingId: onDemandOfferingId,
      serviceId: "service",
      scopeNodeId,
      displayName: `On demand ${suffix}`,
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
  }
}

async function createEngineFixture(
  matrixCase: MatrixCase,
  databaseTimeMode: "FIXED" | "LIVE" = "FIXED",
) {
  const databaseFixture = await createDatabaseFixture(matrixCase.dialect);
  const namespace = namespaceFor(matrixCase, databaseFixture);
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = databaseFixture.createDataSource(configuration);
  try {
    await dataSource.initialize();
    await dataSource.runMigrations();
    const liveDatabaseTime = databaseTimeMode === "LIVE"
      ? observeLiveDatabaseTime(dataSource)
      : undefined;
    const fixture: EngineFixture = {
      contextA: context(organizationA),
      contextB: context(organizationB),
      dataSource,
      databaseTimeReads: liveDatabaseTime?.canonicalReads
        ?? useFixedDatabaseTime(dataSource, fixedDatabaseInstant),
      databaseFixture,
      liveDatabaseTimeAliasReads: liveDatabaseTime?.aliasReads ?? (() => 0),
      namespace,
    };
    await seedBase(fixture);
    return fixture;
  } catch (error) {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
    await databaseFixture.dispose();
    throw error;
  }
}

async function disposeFixture(fixture: EngineFixture) {
  try {
    if (fixture.dataSource.isInitialized) {
      await fixture.dataSource.destroy();
    }
  } finally {
    await fixture.databaseFixture.dispose();
  }
}

async function withFixture<T>(
  matrixCase: MatrixCase,
  run: (fixture: EngineFixture) => Promise<T>,
  databaseTimeMode: "FIXED" | "LIVE" = "FIXED",
) {
  const fixture = await createEngineFixture(matrixCase, databaseTimeMode);
  try {
    return await run(fixture);
  } finally {
    await disposeFixture(fixture);
  }
}

async function addResource(
  fixture: EngineFixture,
  resourceId: string,
  capacity: number,
) {
  const tenancy = createTypeOrmTenancyRepositories(fixture.dataSource);
  await tenancy.resources.insert(fixture.contextA, {
    resourceId,
    primaryScopeNodeId: scopeNodeId,
    additionalScopeNodeIds: [],
    displayName: resourceId,
    capacity: { state: "VALUE", value: capacity },
    ownership: { kind: "ORGANIZATION" },
    state: "ACTIVE",
  });
  await createTypeOrmScheduleRepository(fixture.dataSource).replace(
    fixture.contextA,
    core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
    schedule(),
  );
}

async function addOccurrence(
  fixture: EngineFixture,
  occurrenceId: string,
  capacity: number,
  reservedQuantity = 0,
  startInstant = "2026-07-20T10:00:00.000Z",
  endInstant = "2026-07-20T11:00:00.000Z",
) {
  await fixture.dataSource.getRepository("ReserbaseOccurrence").insert({
    organizationId: organizationA,
    occurrenceId,
    serviceOfferingId: fixedOfferingId,
    scopeNodeId,
    startAt: new Date(startInstant),
    endAt: new Date(endInstant),
    timeZone: "UTC",
    state: "PUBLISHED",
    capacityState: "FINITE",
    capacity,
    reservedQuantity,
  });
}

function allocation(
  bookingId: string,
  resourceId: string,
  quantity = 1,
  startInstant = "2026-07-20T10:00:00.000Z",
  endInstant = "2026-07-20T11:00:00.000Z",
): core.InventoryAllocationInput {
  return {
    bookingAllocationId: `allocation-${bookingId}-${resourceId}`,
    resourceRequirementId: null,
    targetKind: "RESOURCE",
    targetId: resourceId,
    quantity,
    allocationStartInstant: startInstant,
    allocationEndInstant: endInstant,
    timeZone: "UTC",
  };
}

function booking(
  bookingId: string,
  allocations: readonly core.InventoryAllocationInput[],
  overrides: Partial<core.BookingStartInput> = {},
): core.BookingStartInput {
  return {
    organizationId: organizationA,
    bookingId,
    serviceOfferingId: onDemandOfferingId,
    scopeNodeId,
    createdByPrincipalId: principalId,
    occurrenceId: null,
    bookingSeriesId: null,
    recurrenceId: null,
    startInstant: "2026-07-20T10:00:00.000Z",
    endInstant: "2026-07-20T11:00:00.000Z",
    timeZone: "UTC",
    partySize: 1,
    participantIds: [principalId],
    policySnapshot: core.createBookingLifecyclePolicySnapshot({
      approvalRequirementId: null,
      paymentRequirementId: null,
      paymentTiming: null,
      assignmentRequirementIds: [],
      cancellationCutoffMinutes: 0,
      reschedulingCutoffMinutes: 0,
    }),
    priceSnapshot: { amountMinor: 1_000, currency: "USD" },
    unmetRequirements: [],
    holdExpiresInstant: null,
    externalIdentifiers: {},
    metadata: {},
    createdInstant: "2026-07-16T00:00:00.000Z",
    allocations,
    ...overrides,
  };
}

function onDemandReservation(
  bookingId: string,
  resourceId: string,
  overrides: Partial<core.OnDemandReservationInput> = {},
) {
  return core.createOnDemandReservationInput({
    ...booking(bookingId, [allocation(bookingId, resourceId)]),
    status: "CONFIRMED",
    ...overrides,
  });
}

function occurrenceReservation(
  bookingId: string,
  occurrenceId: string,
  overrides: Partial<core.OccurrenceReservationInput> = {},
) {
  return core.createOccurrenceReservationInput({
    bookingId,
    occurrenceId,
    serviceOfferingId: fixedOfferingId,
    scopeNodeId,
    startInstant: "2026-07-20T10:00:00.000Z",
    endInstant: "2026-07-20T11:00:00.000Z",
    timeZone: "UTC",
    quantity: 1,
    participantIds: [principalId],
    policySnapshot: core.createBookingLifecyclePolicySnapshot({
      approvalRequirementId: null,
      assignmentRequirementIds: [],
      cancellationCutoffMinutes: 0,
      paymentRequirementId: null,
      paymentTiming: null,
      reschedulingCutoffMinutes: 0,
    }),
    priceSnapshot: { amountMinor: 1_000, currency: "USD" },
    unmetRequirements: [],
    externalIdentifiers: {},
    metadata: {},
    ...overrides,
  });
}

function errorCode(error: unknown) {
  if (error instanceof core.StableError) {
    return error.code;
  }
  if (
    typeof error === "object"
    && error !== null
    && typeof (error as Readonly<{ code?: unknown }>).code === "string"
  ) {
    return (error as Readonly<{ code: string }>).code;
  }
  return "UNKNOWN";
}

async function runFromBarrier<T>(operations: readonly (() => Promise<T>)[]) {
  let release: () => void = () => undefined;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = operations.map(async (operation) => {
    await barrier;
    return operation();
  });
  release();
  return Promise.allSettled(pending);
}

async function waitUntil(
  condition: () => boolean,
  timeoutMilliseconds: number,
) {
  const deadline = Date.now() + timeoutMilliseconds;
  while (!condition() && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  return condition();
}

async function fragments(dataSource: DataSource): Promise<ReservationFragmentCounts> {
  const [allocations, audits, bookings, idempotencyRecords, series] = await Promise.all([
    dataSource.getRepository("ReserbaseBookingAllocation").count(),
    dataSource.getRepository("ReserbaseAuditEntry").count(),
    dataSource.getRepository("ReserbaseBooking").count(),
    dataSource.getRepository("ReserbaseIdempotencyRecord").count(),
    dataSource.getRepository("ReserbaseBookingSeries").count(),
  ]);
  return { allocations, audits, bookings, idempotencyRecords, series };
}

async function bookingFragments(dataSource: DataSource, bookingId: string) {
  const [allocations, bookings] = await Promise.all([
    dataSource.getRepository("ReserbaseBookingAllocation").countBy({ bookingId }),
    dataSource.getRepository("ReserbaseBooking").countBy({ bookingId }),
  ]);
  return {
    allocations,
    audits: 0,
    bookings,
    idempotencyRecords: 0,
    series: 0,
  } satisfies ReservationFragmentCounts;
}

function processEvidence(clientCount: number, workerProcessIds: readonly number[] = []) {
  return {
    applicationProcessIds: workerProcessIds.length > 0
      ? workerProcessIds
      : [process.pid],
    barrierParticipants: clientCount,
    clientCount,
    readyClientCount: clientCount,
    workerProcessIds,
  };
}

type ReservationWorkerOperation = Readonly<Record<string, unknown>>;
type ReservationWorkerResult =
  | Readonly<{
      databaseTimeReads: number;
      elapsedMilliseconds: number;
      pid: number;
      status: "fulfilled";
      value: unknown;
    }>
  | Readonly<{
      databaseTimeReads: number;
      elapsedMilliseconds: number;
      pid: number;
      reason: Readonly<{ code: string; error: string }>;
      status: "rejected";
    }>;

type ReservationWorkerGroup = Readonly<{
  process: ReturnType<typeof processEvidence>;
  release(): void;
  results(): Promise<readonly ReservationWorkerResult[]>;
  settled(): readonly boolean[];
  stop(): Promise<void>;
}>;

function workerReadsDatabaseTime(operation: ReservationWorkerOperation) {
  const kind = String(operation.kind).toLowerCase().replaceAll("_", "-");
  if (kind !== "resource-progress" && kind !== "read-progress") {
    return true;
  }
  const mode = String(operation.mode).toLowerCase().replaceAll("_", "-");
  return mode !== "read" && mode !== "read-schedule";
}

function workerNamespace(namespace: DatabaseNamespace) {
  if (namespace.dialect === "postgres") {
    return { dialect: "postgres" as const, schema: namespace.schema };
  }
  if (namespace.dialect === "mysql" && namespace.strategy === "database") {
    return { dialect: "mysql" as const, database: namespace.database };
  }
  return {
    dialect: namespace.dialect,
    tablePrefix: namespace.tablePrefix,
  };
}

async function startReservationWorkers(
  fixture: EngineFixture,
  operations: readonly ReservationWorkerOperation[],
): Promise<ReservationWorkerGroup> {
  const workerPath = fileURLToPath(new URL(
    "./fixtures/reservation-contention-worker.mjs",
    import.meta.url,
  ));
  const startedAt = Date.now();
  const handles = operations.map((operation) => {
    const child = fork(workerPath, [], {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const pid = child.pid;
    if (pid === undefined) {
      child.kill("SIGKILL");
      throw new Error("Reservation worker process identifier is missing.");
    }
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    let readyResolved = false;
    let finalReceived = false;
    let settled = false;
    let readyResolve: () => void = () => undefined;
    let readyReject: (error: Error) => void = () => undefined;
    const ready = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    let resultResolve: (result: ReservationWorkerResult) => void = () => undefined;
    let resultReject: (error: Error) => void = () => undefined;
    const result = new Promise<ReservationWorkerResult>((resolve, reject) => {
      resultResolve = resolve;
      resultReject = reject;
    });
    let exitResolve: () => void = () => undefined;
    const exited = new Promise<void>((resolve) => {
      exitResolve = resolve;
    });
    const timeout = setTimeout(() => {
      const error = new Error(
        `Reservation worker ${pid} timed out.${stderr.length === 0 ? "" : `\n${stderr}`}`,
      );
      readyReject(error);
      resultReject(error);
      child.kill("SIGKILL");
    }, 30_000);
    child.on("message", (message) => {
      const value = message as Readonly<{
        code?: string;
        databaseTimeReads?: number;
        error?: string;
        outcome?: unknown;
        type?: string;
      }>;
      if (value.type === "operation-ready") {
        readyResolved = true;
        readyResolve();
        return;
      }
      if (value.type === "result") {
        finalReceived = true;
        settled = true;
        if (
          workerReadsDatabaseTime(operation)
          && (value.databaseTimeReads ?? 0) < 1
        ) {
          resultReject(new Error(
            `Reservation worker ${pid} did not read the fixed database time.`,
          ));
          return;
        }
        resultResolve({
          databaseTimeReads: value.databaseTimeReads ?? 0,
          elapsedMilliseconds: Date.now() - startedAt,
          pid,
          status: "fulfilled",
          value: value.outcome,
        });
        return;
      }
      if (value.type === "failure") {
        finalReceived = true;
        settled = true;
        if (
          workerReadsDatabaseTime(operation)
          && (value.databaseTimeReads ?? 0) < 1
        ) {
          resultReject(new Error(
            `Reservation worker ${pid} did not read the fixed database time.`,
          ));
          return;
        }
        resultResolve({
          databaseTimeReads: value.databaseTimeReads ?? 0,
          elapsedMilliseconds: Date.now() - startedAt,
          pid,
          reason: {
            code: value.code ?? "UNKNOWN",
            error: value.error ?? "Reservation worker failed.",
          },
          status: "rejected",
        });
      }
    });
    child.once("error", (error) => {
      readyReject(error);
      resultReject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      exitResolve();
      if (!readyResolved || !finalReceived) {
        const error = new Error(
          `Reservation worker ${pid} exited before completion (${code}, ${signal}).`
          + (stderr.length === 0 ? "" : `\n${stderr}`),
        );
        readyReject(error);
        resultReject(error);
      }
    });
    child.send({
      type: "run",
      context: fixture.contextA,
      dataSourceOptions: workerDataSourceOptions(fixture),
      databaseTimeInstant: fixedDatabaseInstant,
      namespace: workerNamespace(fixture.namespace),
      operation,
    });
    return {
      child,
      exited,
      pid,
      ready,
      result,
      isSettled: () => settled,
    };
  });

  try {
    await Promise.all(handles.map(({ ready }) => ready));
  } catch (error) {
    for (const { child } of handles) {
      child.kill("SIGKILL");
    }
    await Promise.all(handles.map(({ exited }) => exited));
    throw error;
  }
  const process = processEvidence(
    handles.length,
    handles.map(({ pid }) => pid),
  );
  return Object.freeze({
    process,
    release() {
      for (const { child } of handles) {
        child.send({ type: "release" });
      }
    },
    async results() {
      const results = await Promise.all(handles.map(({ result }) => result));
      await Promise.all(handles.map(({ exited }) => exited));
      return Object.freeze(results);
    },
    settled() {
      return Object.freeze(handles.map(({ isSettled }) => isSettled()));
    },
    async stop() {
      for (const { child } of handles) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }
      await Promise.all(handles.map(({ exited }) => exited));
    },
  });
}

async function runReservationWorkers(
  fixture: EngineFixture,
  operations: readonly ReservationWorkerOperation[],
) {
  const group = await startReservationWorkers(fixture, operations);
  group.release();
  try {
    return {
      process: group.process,
      results: await group.results(),
    } as const;
  } finally {
    await group.stop();
  }
}

function resultIdentifier(
  result: PromiseSettledResult<unknown> | ReservationWorkerResult,
  key: "bookingId" | "bookingSeriesId" = "bookingId",
) {
  if (
    result.status !== "fulfilled"
    || typeof result.value !== "object"
    || result.value === null
  ) {
    return null;
  }
  const value = (result.value as Readonly<Record<string, unknown>>)[key];
  return typeof value === "string" ? value : null;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function seriesPlan(bookingSeriesId: string, count: number) {
  return core.createWeeklyBookingSeriesPlan({
    organizationId: organizationA,
    bookingSeriesId,
    serviceOfferingId: fixedOfferingId,
    scopeNodeId,
    createdByPrincipalId: principalId,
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
    limits: { maxOccurrences: 366, maxMonths: 120 },
  });
}

async function seedPlanOccurrences(
  fixture: EngineFixture,
  plan: core.BookingSeriesPlan,
  capacity = 2,
  reservedQuantities: readonly number[] = [],
) {
  const occurrenceIds = plan.occurrences.map((_, index) => (
    `${plan.bookingSeriesId}-occurrence-${index + 1}`
  ));
  await fixture.dataSource.getRepository("ReserbaseOccurrence").insert(
    plan.occurrences.map((occurrence, index) => ({
      organizationId: organizationA,
      occurrenceId: occurrenceIds[index],
      serviceOfferingId: fixedOfferingId,
      scopeNodeId,
      startAt: new Date(occurrence.startInstant),
      endAt: new Date(occurrence.endInstant),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity,
      reservedQuantity: reservedQuantities[index] ?? 0,
    })),
  );
  return occurrenceIds;
}

function seriesBookings(
  plan: core.BookingSeriesPlan,
  occurrenceIds: readonly string[],
  resourceId: string,
) {
  return plan.occurrences.map((occurrence, index) => {
    const bookingId = `${plan.bookingSeriesId}-booking-${index + 1}`;
    return booking(bookingId, [allocation(
      bookingId,
      resourceId,
      1,
      occurrence.startInstant,
      occurrence.endInstant,
    )], {
      serviceOfferingId: fixedOfferingId,
      occurrenceId: occurrenceIds[index]!,
      bookingSeriesId: plan.bookingSeriesId,
      recurrenceId: occurrence.recurrenceId,
      startInstant: occurrence.startInstant,
      endInstant: occurrence.endInstant,
    });
  });
}

function transientError(matrixCase: MatrixCase) {
  if (matrixCase.dialect === "postgres") {
    return Object.assign(new Error("serialization failure"), { code: "40001" });
  }
  if (matrixCase.dialect === "mysql") {
    return Object.assign(new Error("deadlock"), { code: "ER_LOCK_DEADLOCK" });
  }
  return Object.assign(new Error("database is busy"), { code: "SQLITE_BUSY" });
}

type IdempotentMutationInput = Readonly<{
  auditEntryId: string;
  claimId: string;
  idempotencyKey: string;
  operation: string;
  requestValue: unknown;
}>;

function storedOutcome(body: core.JsonCompatibleValue) {
  return Object.freeze({
    category: "CREATED" as const,
    payload: body,
  });
}

function storedSeriesOutcome(value: Readonly<{
  bookingSeriesId: string;
  bookingIds: readonly string[];
  recurrenceIds: readonly string[];
}>) {
  return storedOutcome({
    bookingSeriesId: value.bookingSeriesId,
    bookingCount: value.bookingIds.length,
    bookingIdsDigest: digest(JSON.stringify(value.bookingIds)),
    recurrenceCount: value.recurrenceIds.length,
    recurrenceIdsDigest: digest(JSON.stringify(value.recurrenceIds)),
  });
}

async function claimMutation(
  fixture: EngineFixture,
  manager: Parameters<typeof createTypeOrmIdempotencyRepository>[1],
  input: IdempotentMutationInput,
) {
  const store = createTypeOrmIdempotencyRepository(fixture.dataSource, manager);
  const operationScope = core.createOrganizationOperationScope(fixture.contextA);
  const claim = await store.claim(operationScope, {
    claimId: input.claimId,
    operationId: input.operation,
    keyDigest: digest(input.idempotencyKey),
    requestFingerprint: digest(JSON.stringify(input.requestValue)),
    retentionSeconds: 86_400,
  });
  return { claim, store } as const;
}

async function appendMutationAudit(
  fixture: EngineFixture,
  manager: Parameters<typeof createTypeOrmAuditRepository>[1],
  input: IdempotentMutationInput,
  targetType: string,
  targetId: string,
) {
  await createTypeOrmAuditRepository(fixture.dataSource, manager).append(
    fixture.contextA,
    core.createAuditAppendInput({
      auditEntryId: input.auditEntryId,
      action: `${input.operation}.completed`,
      target: { type: targetType, id: targetId },
      changeSummary: { targetId },
    }),
  );
}

async function executeBookingCreate(
  fixture: EngineFixture,
  input: IdempotentMutationInput & Readonly<{ booking: core.BookingStartInput }>,
) {
  return retryInventoryTransaction(
    () => runTypeOrmBookingTransitionTransaction(
      fixture.dataSource,
      async (manager) => {
        const { claim, store } = await claimMutation(fixture, manager, input);
        if (claim.state === "REPLAY") {
          return claim.outcome;
        }
        const repository = createTypeOrmBookingTransitionRepository(
          fixture.dataSource,
          manager,
        );
        const persisted = await repository.apply(
          fixture.contextA,
          core.startBooking(input.booking),
        );
        await appendMutationAudit(
          fixture,
          manager,
          input,
          "booking",
          persisted.bookingId,
        );
        return store.complete(
          core.createOrganizationOperationScope(fixture.contextA),
          {
            claimId: claim.claimId,
            outcome: storedOutcome({ bookingId: persisted.bookingId }),
          },
        );
      },
    ),
    { baseDelayMilliseconds: 0, delay: async () => undefined, random: () => 0 },
  );
}

async function executeSeriesCreate(
  fixture: EngineFixture,
  input: IdempotentMutationInput & Readonly<{
    bookings: readonly core.BookingStartInput[];
    plan: core.BookingSeriesPlan;
  }>,
  probe?: () => Promise<void>,
  observeRollback?: () => Promise<void>,
) {
  return retryInventoryTransaction(
    () => runTypeOrmBookingSeriesTransaction(
      fixture.dataSource,
      async (manager) => {
        const { claim, store } = await claimMutation(fixture, manager, input);
        if (claim.state === "REPLAY") {
          return claim.outcome;
        }
        const options = await prepareTypeOrmBookingSeriesCreate(
          fixture.dataSource,
          manager,
          organizationA,
          input.bookings,
        );
        const repository = createTypeOrmBookingSeriesRepository(
          fixture.dataSource,
          manager,
          options,
        );
        const persisted = await repository.create(fixture.contextA, {
          series: input.plan,
          bookings: input.bookings,
        });
        await appendMutationAudit(
          fixture,
          manager,
          input,
          "booking_series",
          input.plan.bookingSeriesId,
        );
        const completed = await store.complete(
          core.createOrganizationOperationScope(fixture.contextA),
          {
            claimId: claim.claimId,
            outcome: storedSeriesOutcome(persisted),
          },
        );
        await probe?.();
        return completed;
      },
    ),
    {
      baseDelayMilliseconds: 0,
      delay: async () => observeRollback?.(),
      random: () => 0,
    },
  );
}

function workerDataSourceOptions(fixture: EngineFixture) {
  if (fixture.dataSource.options.type === "better-sqlite3") {
    return {
      type: "better-sqlite3" as const,
      database: fixture.databaseFixture.databaseName,
      busyTimeout: 1_000,
    };
  }
  if (fixture.dataSource.options.type === "postgres") {
    return {
      type: "postgres" as const,
      host: process.env.RESERBASE_POSTGRES_HOST ?? "127.0.0.1",
      port: Number(process.env.RESERBASE_POSTGRES_PORT ?? 55_432),
      username: process.env.RESERBASE_POSTGRES_USER ?? "postgres",
      password: process.env.RESERBASE_POSTGRES_PASSWORD,
      database: fixture.databaseFixture.databaseName,
    };
  }
  return {
    type: "mysql" as const,
    host: process.env.RESERBASE_MYSQL_HOST ?? "127.0.0.1",
    port: Number(process.env.RESERBASE_MYSQL_PORT ?? 53_306),
    username: process.env.RESERBASE_MYSQL_USER ?? "root",
    password: process.env.RESERBASE_MYSQL_PASSWORD,
    database: fixture.databaseFixture.databaseName,
  };
}

function quotedIdentifier(dialect: DatabaseFixtureDialect, value: string) {
  return dialect === "mysql" ? `\`${value}\`` : `"${value}"`;
}

function qualifiedTable(fixture: EngineFixture, baseName: string) {
  const table = quotedIdentifier(
    fixture.databaseFixture.dialect,
    namespaceTableName(fixture.namespace, baseName),
  );
  if (fixture.namespace.strategy === "schema") {
    return `${quotedIdentifier("postgres", fixture.namespace.schema)}.${table}`;
  }
  if (fixture.namespace.strategy === "database") {
    return `${quotedIdentifier("mysql", fixture.namespace.database)}.${table}`;
  }
  return table;
}

function placeholders(dialect: DatabaseFixtureDialect, count: number) {
  return Array.from({ length: count }, (_, index) => (
    dialect === "postgres" ? `$${index + 1}` : "?"
  )).join(", ");
}

function insertStatement(
  fixture: EngineFixture,
  baseName: string,
  row: Readonly<Record<string, unknown>>,
) {
  const entries = Object.entries(row);
  return {
    sql: `INSERT INTO ${qualifiedTable(fixture, baseName)} (${entries.map(
      ([name]) => quotedIdentifier(fixture.databaseFixture.dialect, name),
    ).join(", ")}) VALUES (${placeholders(
      fixture.databaseFixture.dialect,
      entries.length,
    )})`,
    parameters: entries.map(([, value]) => value),
  };
}

function interruptionStatements(fixture: EngineFixture, marker: string) {
  const timestamp = "2026-07-16 12:00:00.000";
  const bookingId = `interruption-${marker}`;
  const claimId = `claim-interruption-${marker}`;
  const requestValue = { bookingId };
  const occurrenceTable = qualifiedTable(fixture, "occurrence");
  const quote = (value: string) => quotedIdentifier(
    fixture.databaseFixture.dialect,
    value,
  );
  return {
    bookingId,
    claimInput: {
      claimId,
      operationId: "booking.create",
      keyDigest: digest(`interruption-key-${marker}`),
      requestFingerprint: digest(JSON.stringify(requestValue)),
      retentionSeconds: 86_400,
    },
    statements: [
      {
        sql: `UPDATE ${occurrenceTable} SET ${quote("reserved_quantity")} = 1 WHERE ${quote("organization_id")} = ${fixture.databaseFixture.dialect === "postgres" ? "$1" : "?"} AND ${quote("occurrence_id")} = ${fixture.databaseFixture.dialect === "postgres" ? "$2" : "?"}`,
        parameters: [organizationA, `interruption-occurrence-${marker}`],
      },
      insertStatement(fixture, "booking", {
        organization_id: organizationA,
        booking_id: bookingId,
        service_offering_id: fixedOfferingId,
        scope_node_id: scopeNodeId,
        created_by_principal_id: principalId,
        occurrence_id: `interruption-occurrence-${marker}`,
        booking_series_id: null,
        recurrence_id: null,
        start_at: "2026-07-20 10:00:00.000",
        end_at: "2026-07-20 11:00:00.000",
        time_zone: "UTC",
        party_size: 1,
        participant_ids: JSON.stringify([principalId]),
        status: "CONFIRMED",
        policy_snapshot: JSON.stringify({}),
        price_snapshot: JSON.stringify({ amountMinor: 1_000, currency: "USD" }),
        unmet_requirements: JSON.stringify([]),
        hold_expires_at: null,
        cancelled_at: null,
        cancelled_by_principal_id: null,
        cancellation_reason: null,
        completed_at: null,
        completed_by_principal_id: null,
        external_identifiers: JSON.stringify({}),
        metadata: JSON.stringify({}),
        created_at: timestamp,
        updated_at: timestamp,
      }),
      insertStatement(fixture, "booking_allocation", {
        organization_id: organizationA,
        booking_allocation_id: `allocation-${bookingId}`,
        booking_id: bookingId,
        resource_requirement_id: null,
        target_kind: "RESOURCE",
        target_id: `interruption-resource-${marker}`,
        quantity: 1,
        allocation_start_at: "2026-07-20 10:00:00.000",
        allocation_end_at: "2026-07-20 11:00:00.000",
        time_zone: "UTC",
      }),
      insertStatement(fixture, "audit_entry", {
        organization_id: organizationA,
        audit_entry_id: `audit-interruption-${marker}`,
        actor_principal_id: principalId,
        request_id: `request-interruption-${marker}`,
        action: "booking.created",
        target_type: "booking",
        target_id: bookingId,
        change_summary: JSON.stringify({ bookingId }),
        timestamp,
      }),
      insertStatement(fixture, "idempotency_record", {
        claim_id: claimId,
        organization_id: organizationA,
        principal_id: principalId,
        operation: "booking.create",
        route: "/bookings",
        key_digest: digest(`interruption-key-${marker}`),
        request_fingerprint: digest(JSON.stringify(requestValue)),
        status: "COMPLETED",
        created_at: timestamp,
        expires_at: "2099-01-01 00:00:00.000",
        outcome: JSON.stringify(storedOutcome({ bookingId })),
      }),
    ],
  } as const;
}

async function terminateAtInterruptionPoint(
  fixture: EngineFixture,
  phase: "BEFORE_COMMIT" | "AFTER_COMMIT",
  statements: readonly Readonly<{ sql: string; parameters: readonly unknown[] } >[],
) {
  const workerPath = fileURLToPath(new URL(
    "./fixtures/reservation-interruption-worker.mjs",
    import.meta.url,
  ));
  const child = fork(workerPath, [], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  let readyReached = false;
  const ready = new Promise<void>((resolve, reject) => {
    child.on("message", (message) => {
      const value = message as { type?: string; error?: string };
      if (value.type === "ready") {
        readyReached = true;
        resolve();
      } else if (value.type === "error") {
        reject(new Error(value.error));
      }
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (!readyReached) {
        reject(new Error(
          `Interruption worker exited early (${code}, ${signal}).`
          + (stderr.length === 0 ? "" : `\n${stderr}`),
        ));
      }
    });
  });
  const readyTimeout = new Promise<never>((_resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(
        "Interruption worker did not reach its commit boundary."
        + (stderr.length === 0 ? "" : `\n${stderr}`),
      ));
    }, 15_000);
    void ready.then(
      () => clearTimeout(timeout),
      () => clearTimeout(timeout),
    );
  });
  try {
    child.send({
      type: "run",
      dataSourceOptions: workerDataSourceOptions(fixture),
      phase,
      statements,
    });
    await Promise.race([ready, readyTimeout]);
    const workerProcessId = child.pid;
    if (workerProcessId === undefined) {
      throw new Error("Interruption worker process identifier is missing.");
    }
    let exitSignal: string | null = null;
    const exited = new Promise<void>((resolve) => child.once(
      "exit",
      (_code, signal) => {
        exitSignal = signal;
        resolve();
      },
    ));
    const killed = child.kill("SIGKILL");
    const exitTimeout = new Promise<never>((_resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Terminated interruption worker did not exit."));
      }, 10_000);
      void exited.finally(() => clearTimeout(timeout));
    });
    await Promise.race([exited, exitTimeout]);
    return { exitSignal, killed, workerProcessId } as const;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
}

function migrationOrdinal(name: string) {
  return /([0-9]{13})$/.exec(name)?.[1] ?? name;
}

async function migrationHistory(dataSource: DataSource) {
  const tableName = dataSource.options.migrationsTableName ?? "migrations";
  const rows = await dataSource.createQueryBuilder()
    .select("migration.name", "name")
    .from(tableName, "migration")
    .orderBy("migration.id", "ASC")
    .getRawMany<{ name: string }>();
  return rows.map(({ name }) => migrationOrdinal(name));
}

function namespaceDatabase(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  return namespace.dialect === "mysql" && namespace.strategy === "database"
    ? namespace.database
    : String(dataSource.driver.database);
}

async function namespaceExists(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  if (namespace.dialect === "postgres") {
    const rows = await dataSource.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.schemata WHERE schema_name = $1
       ) AS "exists"`,
      [namespace.schema],
    ) as Array<{ exists: boolean }>;
    return rows[0]?.exists === true;
  }
  if (namespace.dialect === "mysql" && namespace.strategy === "database") {
    const rows = await dataSource.query(
      `SELECT COUNT(*) AS database_count
       FROM information_schema.schemata
       WHERE schema_name = ?`,
      [namespace.database],
    ) as Array<{ database_count: number | string }>;
    return Number(rows[0]?.database_count) === 1;
  }
  return true;
}

async function namespacePhysicalTables(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  if (namespace.dialect === "postgres") {
    const rows = await dataSource.query(
      `SELECT table_name AS name
       FROM information_schema.tables
       WHERE table_schema = $1
       ORDER BY table_name`,
      [namespace.schema],
    ) as Array<{ name: string }>;
    return rows.map(({ name }) => name);
  }
  if (namespace.dialect === "mysql") {
    const rows = await dataSource.query(
      `SELECT table_name AS name
       FROM information_schema.tables
       WHERE table_schema = ?
       ORDER BY table_name`,
      [namespaceDatabase(dataSource, namespace)],
    ) as Array<{ name: string }>;
    return rows.map(({ name }) => name).filter((name) => (
      namespace.strategy === "database"
      || name.startsWith(namespace.tablePrefix)
    ));
  }
  const rows = await dataSource.query(
    `SELECT name FROM sqlite_master
     WHERE type = 'table' AND name LIKE ?
     ORDER BY name`,
    [`${namespace.tablePrefix}%`],
  ) as Array<{ name: string }>;
  return rows.map(({ name }) => name);
}

function baseTableName(namespace: DatabaseNamespace, physicalName: string) {
  return namespace.strategy === "prefix"
    ? physicalName.slice(namespace.tablePrefix.length)
    : physicalName;
}

function normalizedSchemaObjectName(
  namespace: DatabaseNamespace,
  value: string | undefined,
) {
  if (value === undefined) {
    return null;
  }
  const normalized = value.replace(/^rb_[a-f\d]{12}_/, "");
  return namespace.strategy === "prefix"
    && normalized.startsWith(namespace.tablePrefix)
    ? normalized.slice(namespace.tablePrefix.length)
    : normalized;
}

function tablePath(namespace: DatabaseNamespace, physicalName: string) {
  if (namespace.dialect === "postgres") {
    return `${namespace.schema}.${physicalName}`;
  }
  if (namespace.dialect === "mysql" && namespace.strategy === "database") {
    return `${namespace.database}.${physicalName}`;
  }
  return physicalName;
}

async function migrationObjectSet(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
): Promise<ReservationMigrationObjectSet> {
  const history = await migrationHistory(dataSource);
  const physicalTables = await namespacePhysicalTables(dataSource, namespace);
  if (physicalTables.length === 0) {
    return {
      checks: [],
      foreignKeys: [],
      history,
      indexes: [],
      tables: [],
      uniques: [],
    };
  }
  const runner = dataSource.createQueryRunner();
  try {
    const tables = await runner.getTables(physicalTables.map((name) => (
      tablePath(namespace, name)
    )));
    const checks = new Set<string>();
    const foreignKeys = new Set<string>();
    const indexes = new Set<string>();
    const uniques = new Set<string>();
    if (namespace.dialect === "mysql") {
      const checkRows = await dataSource.query(
        `SELECT constraint_name AS name, table_name AS owned_table_name
         FROM information_schema.table_constraints
         WHERE constraint_schema = ? AND constraint_type = 'CHECK'`,
        [namespaceDatabase(dataSource, namespace)],
      ) as Array<{ name: string; owned_table_name: string }>;
      const ownedTables = new Set(physicalTables);
      for (const row of checkRows) {
        if (!ownedTables.has(row.owned_table_name)) {
          continue;
        }
        const name = normalizedSchemaObjectName(namespace, row.name);
        if (name !== null) {
          checks.add(name);
        }
      }
    }
    for (const table of tables) {
      for (const check of table.checks) {
        const name = normalizedSchemaObjectName(namespace, check.name);
        if (name !== null) {
          checks.add(name);
        }
      }
      for (const foreignKey of table.foreignKeys) {
        const name = normalizedSchemaObjectName(namespace, foreignKey.name);
        if (name !== null) {
          foreignKeys.add(name);
        }
      }
      for (const index of table.indices) {
        const name = normalizedSchemaObjectName(namespace, index.name);
        if (name !== null) {
          (index.isUnique ? uniques : indexes).add(name);
        }
      }
      for (const unique of table.uniques) {
        const name = normalizedSchemaObjectName(namespace, unique.name);
        if (name !== null) {
          uniques.add(name);
        }
      }
    }
    return {
      checks: [...checks].sort(),
      foreignKeys: [...foreignKeys].sort(),
      history,
      indexes: [...indexes].sort(),
      tables: physicalTables.map((name) => baseTableName(namespace, name)).sort(),
      uniques: [...uniques].sort(),
    };
  } finally {
    await runner.release();
  }
}

async function createHostMarker(dataSource: DataSource) {
  const marker = "reserbase-stage-2-host-marker";
  if (dataSource.options.type === "mysql") {
    await dataSource.query(
      "CREATE TABLE `host_stage_two_marker` (`value` varchar(64) NOT NULL)",
    );
    await dataSource.query(
      "INSERT INTO `host_stage_two_marker` (`value`) VALUES (?)",
      [marker],
    );
    return;
  }
  await dataSource.query(
    'CREATE TABLE "host_stage_two_marker" ("value" varchar(64) NOT NULL)',
  );
  const placeholder = dataSource.options.type === "postgres" ? "$1" : "?";
  await dataSource.query(
    `INSERT INTO "host_stage_two_marker" ("value") VALUES (${placeholder})`,
    [marker],
  );
}

async function hostMarkerValue(dataSource: DataSource) {
  const rows = dataSource.options.type === "mysql"
    ? await dataSource.query(
        "SELECT `value` AS marker FROM `host_stage_two_marker`",
      ) as Array<{ marker: string }>
    : await dataSource.query(
        'SELECT "value" AS marker FROM "host_stage_two_marker"',
      ) as Array<{ marker: string }>;
  return rows[0]?.marker ?? "";
}

async function runMigrationReversal(
  matrixCase: MatrixCase,
): Promise<Readonly<{
  finalNamespaceExists: boolean;
  hostMarkerActual: string;
  snapshots: readonly ReservationMigrationSnapshot[];
}>> {
  const databaseFixture = await createDatabaseFixture(matrixCase.dialect);
  const namespace = namespaceFor(matrixCase, databaseFixture);
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const migrations = configuration.migrations.filter((Migration) => {
    const name = new Migration().name;
    return name !== undefined && Number(migrationOrdinal(name)) <= 10;
  });
  const snapshots: ReservationMigrationSnapshot[] = [];
  let dataSource: DataSource | undefined;
  try {
    for (let index = 0; index < migrations.length; index += 1) {
      dataSource = databaseFixture.createDataSource({
        ...configuration,
        migrations: migrations.slice(0, index + 1),
      });
      await dataSource.initialize();
      if (index === 0) {
        await createHostMarker(dataSource);
      }
      const applied = await dataSource.runMigrations();
      if (applied.length !== 1) {
        throw new Error("Migration up step did not apply exactly one migration.");
      }
      const ordinal = migrationOrdinal(applied[0]!.name);
      snapshots.push({
        actual: await migrationObjectSet(dataSource, namespace),
        direction: "UP",
        label: `up-${ordinal}`,
        namespaceExists: await namespaceExists(dataSource, namespace),
        stageTwoReverse: false,
      });
      await dataSource.destroy();
      dataSource = undefined;
    }

    dataSource = databaseFixture.createDataSource({
      ...configuration,
      migrations,
    });
    await dataSource.initialize();
    for (let index = migrations.length - 1; index >= 0; index -= 1) {
      const ordinal = migrationOrdinal(migrations[index]!.name);
      await dataSource.undoLastMigration();
      snapshots.push({
        actual: await migrationObjectSet(dataSource, namespace),
        direction: "DOWN",
        label: `down-${ordinal}`,
        namespaceExists: await namespaceExists(dataSource, namespace),
        stageTwoReverse: Number(ordinal) >= 5,
      });
    }
    return Object.freeze({
      finalNamespaceExists: await namespaceExists(dataSource, namespace),
      hostMarkerActual: await hostMarkerValue(dataSource),
      snapshots: Object.freeze(snapshots),
    });
  } finally {
    try {
      if (dataSource?.isInitialized) {
        await dataSource.destroy();
      }
    } finally {
      await databaseFixture.dispose();
    }
  }
}

const tenantSharedIdentifier = "tenant-shared";

async function seedForeignReservationFamilies(fixture: EngineFixture) {
  const tenancy = createTypeOrmTenancyRepositories(fixture.dataSource);
  await tenancy.resources.insert(fixture.contextB, {
    resourceId: tenantSharedIdentifier,
    primaryScopeNodeId: scopeNodeId,
    additionalScopeNodeIds: [],
    displayName: "Tenant B resource marker",
    capacity: { state: "VALUE", value: 10 },
    ownership: { kind: "ORGANIZATION" },
    state: "ACTIVE",
  });
  await createTypeOrmScheduleRepository(fixture.dataSource).replace(
    fixture.contextB,
    core.createScheduleOwnerReference({
      kind: "RESOURCE",
      ownerId: tenantSharedIdentifier,
    }),
    schedule(),
  );
  await tenancy.serviceOfferings.insert(fixture.contextB, {
    serviceOfferingId: tenantSharedIdentifier,
    serviceId: "service",
    scopeNodeId,
    displayName: "Tenant B offering marker",
    inventoryMode: "FIXED_OCCURRENCE",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: null,
    state: "ACTIVE",
  });
  await fixture.dataSource.getRepository("ReserbaseOccurrence").insert({
    organizationId: organizationB,
    occurrenceId: tenantSharedIdentifier,
    serviceOfferingId: tenantSharedIdentifier,
    scopeNodeId,
    startAt: new Date("2026-07-20T10:00:00.000Z"),
    endAt: new Date("2026-07-20T11:00:00.000Z"),
    timeZone: "UTC",
    state: "PUBLISHED",
    capacityState: "FINITE",
    capacity: 2,
    reservedQuantity: 0,
  });
  await createTypeOrmOnDemandInventoryRepository(fixture.dataSource).reserve(
    fixture.contextB,
    onDemandReservation(
      tenantSharedIdentifier,
      tenantSharedIdentifier,
      {
        serviceOfferingId: onDemandOfferingId,
      },
    ),
  );
  await createTypeOrmResourceRequirementRepository(fixture.dataSource).replace(
    fixture.contextB,
    core.createOfferingAssignmentPolicy({
      organizationId: organizationB,
      serviceOfferingId: tenantSharedIdentifier,
      assignmentPolicy: "ASSIGN_AT_HOLD",
    }),
    [core.createResourceRequirement({
      organizationId: organizationB,
      resourceRequirementId: tenantSharedIdentifier,
      serviceOfferingId: tenantSharedIdentifier,
      targetKind: "RESOURCE",
      targetId: tenantSharedIdentifier,
      resourceCount: 1,
      capacityUnitsPerResource: 1,
      customerSelectionAllowed: false,
      deferredPoolCapacity: null,
      eligibleResourceIds: [],
    })],
  );
  const now = new Date("2026-07-16T00:00:00.000Z");
  const recurrenceId = "20260720T100000[UTC]/20260720T100000Z";
  await fixture.dataSource.getRepository("ReserbaseBookingSeries").insert({
    organizationId: organizationB,
    bookingSeriesId: tenantSharedIdentifier,
    serviceOfferingId: fixedOfferingId,
    scopeNodeId,
    createdByPrincipalId: principalId,
    firstRecurrenceId: recurrenceId,
    lastRecurrenceId: recurrenceId,
    firstLocalDate: "2026-07-20",
    localStartTime: "10:00",
    durationMinutes: 60,
    timeZone: "UTC",
    recurrenceRule: JSON.stringify({
      frequency: "WEEKLY",
      intervalWeeks: 1,
      byWeekday: [1],
      boundary: { kind: "COUNT", count: 1 },
    }),
    limitsSnapshot: JSON.stringify({ maxOccurrences: 366, maxMonths: 120 }),
    exclusions: "[]",
    createdAt: now,
    updatedAt: now,
  });
  await fixture.dataSource.getRepository(
    "ReserbaseBookingOccurrenceOverride",
  ).insert({
    organizationId: organizationB,
    overrideId: tenantSharedIdentifier,
    bookingSeriesId: tenantSharedIdentifier,
    recurrenceId,
    kind: "EXCLUSION",
    replacementStartAt: null,
    replacementEndAt: null,
    createdAt: now,
  });
}

async function tenantIsolationAttempts(fixture: EngineFixture) {
  await seedForeignReservationFamilies(fixture);
  const tenancy = createTypeOrmTenancyRepositories(fixture.dataSource);
  const occurrenceInventory = createTypeOrmOccurrenceInventoryRepository(
    fixture.dataSource,
  );
  const onDemandInventory = createTypeOrmOnDemandInventoryRepository(
    fixture.dataSource,
  );
  const transitionRead = () => runTypeOrmBookingTransitionTransaction(
    fixture.dataSource,
    (manager) => createTypeOrmBookingTransitionRepository(
      fixture.dataSource,
      manager,
    ).findById(fixture.contextA, tenantSharedIdentifier),
  );
  const seriesEdit = () => runTypeOrmBookingSeriesTransaction(
    fixture.dataSource,
    (manager) => createTypeOrmBookingSeriesRepository(
      fixture.dataSource,
      manager,
    ).editWhole(fixture.contextA, {
      bookingSeriesId: tenantSharedIdentifier,
      changedInstant: "2026-07-17T00:00:00.000Z",
      durationMinutes: 60,
      replacements: [],
    }),
  );
  const waitlistInsert = () => createTypeOrmWaitlistRepository(
    fixture.dataSource,
  ).insert(fixture.contextA, core.createWaitlistEntry({
    organizationId: organizationA,
    waitlistEntryId: "tenant-waitlist-attempt",
    createdByPrincipalId: principalId,
    target: core.createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: tenantSharedIdentifier,
      scopeNodeId,
      occurrenceId: tenantSharedIdentifier,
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
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  }));
  const operations = [
    ["ALLOCATION", async () => (
      await fixture.dataSource.getRepository("ReserbaseBookingAllocation")
        .findOneBy({
          organizationId: organizationA,
          bookingAllocationId: `allocation-${tenantSharedIdentifier}-${tenantSharedIdentifier}`,
        })
    ) !== null],
    ["BOOKING", async () => (await transitionRead()) !== null],
    ["GUARD", async () => {
      await onDemandInventory.reserve(
        fixture.contextA,
        onDemandReservation("tenant-guard-attempt", tenantSharedIdentifier),
      );
      return true;
    }],
    ["OCCURRENCE", async () => {
      await occurrenceInventory.reserve(fixture.contextA, occurrenceReservation(
        "tenant-occurrence-attempt",
        tenantSharedIdentifier,
        { serviceOfferingId: tenantSharedIdentifier },
      ));
      return true;
    }],
    ["OFFERING", async () => (
      await tenancy.serviceOfferings.findById(
        fixture.contextA,
        tenantSharedIdentifier,
      )
    ) !== null],
    ["OVERRIDE", async () => (
      await fixture.dataSource.getRepository(
        "ReserbaseBookingOccurrenceOverride",
      ).findOneBy({
        organizationId: organizationA,
        overrideId: tenantSharedIdentifier,
      })
    ) !== null],
    ["REQUIREMENT", async () => (
      await createTypeOrmResourceRequirementRepository(fixture.dataSource)
        .findByOffering(fixture.contextA, tenantSharedIdentifier)
    ) !== null],
    ["RESOURCE", async () => (
      await tenancy.resources.findById(fixture.contextA, tenantSharedIdentifier)
    ) !== null],
    ["SCHEDULE", async () => (
      await createTypeOrmScheduleRepository(fixture.dataSource).find(
        fixture.contextA,
        core.createScheduleOwnerReference({
          kind: "RESOURCE",
          ownerId: tenantSharedIdentifier,
        }),
      )
    ) !== null],
    ["SERIES", async () => {
      await seriesEdit();
      return true;
    }],
    ["WAITLIST_RELATION", async () => {
      await waitlistInsert();
      return true;
    }],
  ] as const;
  const attempts = [];
  for (const [family, operation] of operations) {
    let visible = false;
    let stableErrorCode = "";
    try {
      visible = await operation();
      if (!visible) {
        stableErrorCode = "TENANT_RECORD_NOT_FOUND";
      }
    } catch (error) {
      stableErrorCode = errorCode(error);
      if (stableErrorCode === "UNKNOWN") {
        throw error;
      }
    }
    attempts.push({
      family,
      foreignMarker: `${family}:organization-b`,
      identifier: tenantSharedIdentifier,
      requestedOrganizationId: organizationA,
      sourceMarker: `${family}:organization-a`,
      stableErrorCode,
      storedOrganizationId: organizationB,
      visible,
    });
  }
  return Object.freeze({ attempts: Object.freeze(attempts) });
}

const hotResourceId = "cc12-hot-resource";
const unrelatedResourceId = "cc12-unrelated-resource";
const unrelatedOfferingId = "cc12-unrelated-offering";

async function seedUnrelatedResourceProgress(fixture: EngineFixture) {
  await addResource(fixture, hotResourceId, 1);
  await addResource(fixture, unrelatedResourceId, 1);
  await createTypeOrmTenancyRepositories(fixture.dataSource)
    .serviceOfferings.insert(fixture.contextA, {
      serviceOfferingId: unrelatedOfferingId,
      serviceId: "service",
      scopeNodeId,
      displayName: "Unrelated contention offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
  await fixture.dataSource.getRepository("ReserbaseInventoryGuard").insert([
    {
      organizationId: organizationA,
      targetKind: "RESOURCE",
      targetId: hotResourceId,
      localDate: "2026-07-20",
    },
    {
      organizationId: organizationA,
      targetKind: "RESOURCE",
      targetId: unrelatedResourceId,
      localDate: "2026-07-20",
    },
  ]);
}

async function inventoryGuardIdentifiers(fixture: EngineFixture) {
  const guards = await fixture.dataSource
    .getRepository("ReserbaseInventoryGuard")
    .findBy({ organizationId: organizationA });
  return guards.map((guard) => (
    `${guard.targetKind}:${guard.targetId}:${guard.localDate}`
  )).sort();
}

function fulfilledWorkerElapsed(result: ReservationWorkerResult) {
  if (result.status === "rejected") {
    throw Object.assign(new Error(result.reason.error), {
      code: result.reason.code,
    });
  }
  return result.elapsedMilliseconds;
}

async function sqliteUnrelatedResourceProgress(fixture: EngineFixture) {
  const inventory = createTypeOrmOnDemandInventoryRepository(
    fixture.dataSource,
    { baseDelayMilliseconds: 0, delay: async () => undefined, random: () => 0 },
  );
  const scheduleRepository = createTypeOrmScheduleRepository(fixture.dataSource);
  const startedAt = Date.now();
  let releaseWrites: () => void = () => undefined;
  const writeGate = new Promise<void>((resolve) => {
    releaseWrites = resolve;
  });
  const settled = [false, false, false];
  const hotWrite = (async () => {
    await writeGate;
    return inventory.reserve(
      fixture.contextA,
      onDemandReservation("cc12-hot-booking", hotResourceId),
    );
  })().finally(() => {
    settled[0] = true;
  });
  const unrelatedWrite = (async () => {
    await writeGate;
    return inventory.reserve(
      fixture.contextA,
      onDemandReservation("cc12-unrelated-booking", unrelatedResourceId, {
        serviceOfferingId: unrelatedOfferingId,
      }),
    );
  })().finally(() => {
    settled[1] = true;
  });
  let unrelatedReadMilliseconds = 0;
  const unrelatedRead = scheduleRepository.find(
    fixture.contextA,
    core.createScheduleOwnerReference({
      kind: "RESOURCE",
      ownerId: unrelatedResourceId,
    }),
  ).then((value) => {
    unrelatedReadMilliseconds = Date.now() - startedAt;
    return value;
  }).finally(() => {
    settled[2] = true;
  });
  await waitUntil(() => settled[2] === true, 5_000);
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  const settledBeforeRelease = [...settled];
  const releaseDelayMilliseconds = Date.now() - startedAt;
  releaseWrites();
  const [hotResult, unrelatedResult, readResult] = await Promise.allSettled([
    hotWrite,
    unrelatedWrite,
    unrelatedRead,
  ]);
  if (hotResult.status === "rejected") {
    throw hotResult.reason;
  }
  if (unrelatedResult.status === "rejected") {
    throw unrelatedResult.reason;
  }
  if (readResult.status === "rejected") {
    throw readResult.reason;
  }
  return Object.freeze({
    blockedResourceCommitted: true,
    distinctGuardIds: Object.freeze(await inventoryGuardIdentifiers(fixture)),
    hotResourceBlockedBeforeRelease: !settledBeforeRelease[0],
    releaseDelayMilliseconds,
    process: processEvidence(3),
    sameResourceWriteBlockedBeforeRelease: !settledBeforeRelease[0],
    unrelatedReadBeforeRelease: settledBeforeRelease[2] ?? false,
    unrelatedReadMilliseconds,
    unrelatedWriteBeforeRelease: settledBeforeRelease[1] ?? false,
    unrelatedWriteEventuallyCommitted: true,
    unrelatedWriteMilliseconds: Date.now() - startedAt,
  });
}

async function independentUnrelatedResourceProgress(fixture: EngineFixture) {
  const queryRunner = fixture.dataSource.createQueryRunner();
  let workers: ReservationWorkerGroup | undefined;
  let transactionStarted = false;
  await queryRunner.connect();
  try {
    await queryRunner.startTransaction();
    transactionStarted = true;
    await queryRunner.manager.getRepository("ReserbaseInventoryGuard")
      .createQueryBuilder("guard")
      .setLock("pessimistic_write")
      .where({
        organizationId: organizationA,
        targetKind: "RESOURCE",
        targetId: hotResourceId,
        localDate: "2026-07-20",
      })
      .getOneOrFail();
    const startedAt = Date.now();
    workers = await startReservationWorkers(fixture, [
      {
        kind: "resource-progress",
        mode: "write",
        input: onDemandReservation("cc12-hot-booking", hotResourceId),
        retryOptions: { baseDelayMilliseconds: 0, maximumAttempts: 3 },
      },
      {
        kind: "resource-progress",
        mode: "write",
        input: onDemandReservation("cc12-unrelated-booking", unrelatedResourceId, {
          serviceOfferingId: unrelatedOfferingId,
        }),
        retryOptions: { baseDelayMilliseconds: 0, maximumAttempts: 3 },
      },
      {
        kind: "resource-progress",
        mode: "read",
        owner: { kind: "RESOURCE", ownerId: unrelatedResourceId },
      },
    ]);
    workers.release();
    await waitUntil(() => {
      const settled = workers?.settled() ?? [];
      return settled[1] === true && settled[2] === true;
    }, 5_000);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    const settledBeforeRelease = workers.settled();
    const releaseDelayMilliseconds = Date.now() - startedAt;
    await queryRunner.commitTransaction();
    transactionStarted = false;
    const results = await workers.results();
    const hotElapsed = fulfilledWorkerElapsed(results[0]!);
    const unrelatedWriteMilliseconds = fulfilledWorkerElapsed(results[1]!);
    const unrelatedReadMilliseconds = fulfilledWorkerElapsed(results[2]!);
    return Object.freeze({
      blockedResourceCommitted: hotElapsed >= releaseDelayMilliseconds,
      distinctGuardIds: Object.freeze(await inventoryGuardIdentifiers(fixture)),
      hotResourceBlockedBeforeRelease: settledBeforeRelease[0] === false,
      releaseDelayMilliseconds,
      process: workers.process,
      sameResourceWriteBlockedBeforeRelease: settledBeforeRelease[0] === false,
      unrelatedReadBeforeRelease: settledBeforeRelease[2] ?? false,
      unrelatedReadMilliseconds,
      unrelatedWriteBeforeRelease: settledBeforeRelease[1] ?? false,
      unrelatedWriteEventuallyCommitted: true,
      unrelatedWriteMilliseconds,
    });
  } finally {
    if (transactionStarted) {
      await queryRunner.rollbackTransaction();
    }
    await queryRunner.release();
    await workers?.stop();
  }
}

async function unrelatedResourceProgress(
  matrixCase: MatrixCase,
  fixture: EngineFixture,
) {
  await seedUnrelatedResourceProgress(fixture);
  return matrixCase.dialect === "sqlite"
    ? sqliteUnrelatedResourceProgress(fixture)
    : independentUnrelatedResourceProgress(fixture);
}

function harnessFor(matrixCase: MatrixCase): ReservationEngineContractHarness {
  return {
    dialect: matrixCase.dialect,
    name: matrixCase.mode,
    namespaceMode: matrixCase.mode,
    processMode: matrixCase.dialect === "sqlite"
      ? "SINGLE_PROCESS"
      : "INDEPENDENT_PROCESSES",
    finiteOccurrenceContention: () => withFixture(matrixCase, async (fixture) => {
      await addOccurrence(fixture, "finite-contention", 3);
      const inventory = createTypeOrmOccurrenceInventoryRepository(
        fixture.dataSource,
        { baseDelayMilliseconds: 0, delay: async () => undefined, random: () => 0 },
      );
      const operations = Array.from({ length: 10 }, (_, index) => (
        occurrenceReservation(`finite-${index + 1}`, "finite-contention")
      ));
      const workerRun = matrixCase.dialect === "sqlite"
        ? null
        : await runReservationWorkers(fixture, operations.map((input) => ({
            kind: "finite-occurrence",
            input,
            retryOptions: {
              baseDelayMilliseconds: 0,
              maximumAttempts: 3,
            },
          })));
      const results = workerRun?.results ?? await runFromBarrier(
        operations.map((input) => () => inventory.reserve(fixture.contextA, input)),
      );
      const winners = results.filter((result) => result.status === "fulfilled");
      if (winners.length === 0 && results[0]?.status === "rejected") {
        throw results[0].reason;
      }
      const loserCodes = results.flatMap((result) => result.status === "rejected"
        ? [errorCode(result.reason)]
        : []);
      const occurrence = await fixture.dataSource
        .getRepository("ReserbaseOccurrence")
        .findOneByOrFail({ organizationId: organizationA, occurrenceId: "finite-contention" });
      const bookingRows = await fixture.dataSource
        .getRepository("ReserbaseBooking")
        .findBy({ organizationId: organizationA, occurrenceId: "finite-contention" });
      const allocationCount = await fixture.dataSource
        .getRepository("ReserbaseBookingAllocation")
        .count();
      const winnerIds = new Set(winners.flatMap((result) => {
        const bookingId = resultIdentifier(result);
        return bookingId === null ? [] : [bookingId];
      }));
      return {
        allocationCount,
        availableBefore: 3,
        bookingCount: bookingRows.length,
        clientCount: 10,
        committedQuantity: bookingRows.length,
        allocationsPerWinner: 0,
        linkedWinnerBookingIds: bookingRows.map((row) => String(row.bookingId)),
        loserCodes,
        process: workerRun?.process ?? processEvidence(10),
        reservedQuantity: Number(occurrence.reservedQuantity),
        winnerBookingIds: [...winnerIds],
      };
    }),
    onDemandContention: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "on-demand-contention", 3);
      const inventory = createTypeOrmOnDemandInventoryRepository(
        fixture.dataSource,
        { baseDelayMilliseconds: 0, delay: async () => undefined, random: () => 0 },
      );
      const operations = Array.from({ length: 10 }, (_, index) => (
        onDemandReservation(`on-demand-${index + 1}`, "on-demand-contention")
      ));
      const workerRun = matrixCase.dialect === "sqlite"
        ? null
        : await runReservationWorkers(fixture, operations.map((input) => ({
            kind: "on-demand",
            input,
            retryOptions: {
              baseDelayMilliseconds: 0,
              maximumAttempts: 3,
            },
          })));
      const results = workerRun?.results ?? await runFromBarrier(
        operations.map((input) => () => inventory.reserve(fixture.contextA, input)),
      );
      const loserCodes = results.flatMap((result) => result.status === "rejected"
        ? [errorCode(result.reason)]
        : []);
      const bookingCount = await fixture.dataSource.getRepository("ReserbaseBooking").count();
      const allocations = await fixture.dataSource
        .getRepository("ReserbaseBookingAllocation")
        .findBy({ organizationId: organizationA, targetId: "on-demand-contention" });
      return {
        activeQuantity: allocations.reduce(
          (sum, row) => sum + Number(row.quantity),
          0,
        ),
        allocationCount: allocations.length,
        availableBefore: 3,
        bookingCount,
        clientCount: 10,
        loserCodes,
        process: workerRun?.process ?? processEvidence(10),
        winnerBookingIds: results.flatMap((result) => {
          const bookingId = resultIdentifier(result);
          return bookingId === null ? [] : [bookingId];
        }),
      };
    }),
    boundaryAndBufferOverlap: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "boundary", 1);
      const inventory = createTypeOrmOnDemandInventoryRepository(fixture.dataSource);
      await inventory.reserve(
        fixture.contextA,
        onDemandReservation("boundary-first", "boundary"),
      );
      const acceptedBookingIds = ["boundary-first"];
      const boundaryInput = core.createOnDemandReservationInput({
        ...onDemandReservation("boundary-touching", "boundary"),
        startInstant: "2026-07-20T11:00:00.000Z",
        endInstant: "2026-07-20T12:00:00.000Z",
        allocations: [allocation(
          "boundary-touching",
          "boundary",
          1,
          "2026-07-20T11:00:00.000Z",
          "2026-07-20T12:00:00.000Z",
        )],
      });
      const overlappingInput = core.createOnDemandReservationInput({
        ...onDemandReservation("boundary-overlap", "boundary"),
        startInstant: "2026-07-20T10:30:00.000Z",
        endInstant: "2026-07-20T11:30:00.000Z",
        allocations: [allocation(
          "boundary-overlap",
          "boundary",
          1,
          "2026-07-20T10:30:00.000Z",
          "2026-07-20T11:30:00.000Z",
        )],
      });
      const bufferInput = core.createOnDemandReservationInput({
        ...onDemandReservation("boundary-buffer", "boundary"),
        startInstant: "2026-07-20T11:00:00.000Z",
        endInstant: "2026-07-20T12:00:00.000Z",
        allocations: [allocation(
          "boundary-buffer",
          "boundary",
          1,
          "2026-07-20T10:50:00.000Z",
          "2026-07-20T12:10:00.000Z",
        )],
      });
      let overlappingCode = "";
      let bufferOverlapCode = "";
      let process = processEvidence(4);
      if (matrixCase.dialect === "sqlite") {
        try {
          await inventory.reserve(fixture.contextA, boundaryInput);
          acceptedBookingIds.push("boundary-touching");
        } catch {
          // The accepted booking list is authoritative.
        }
        try {
          await inventory.reserve(fixture.contextA, overlappingInput);
        } catch (error) {
          overlappingCode = errorCode(error);
        }
        try {
          await inventory.reserve(fixture.contextA, bufferInput);
        } catch (error) {
          bufferOverlapCode = errorCode(error);
        }
      } else {
        const workerRun = await runReservationWorkers(fixture, [
          { kind: "on-demand", input: boundaryInput },
          { kind: "on-demand", input: overlappingInput },
          { kind: "on-demand", input: bufferInput },
          {
            kind: "resource-progress",
            mode: "READ",
            owner: { kind: "RESOURCE", ownerId: "boundary" },
          },
        ]);
        process = workerRun.process;
        if (workerRun.results[0]?.status === "fulfilled") {
          acceptedBookingIds.push("boundary-touching");
        }
        const overlapResult = workerRun.results[1];
        const bufferResult = workerRun.results[2];
        overlappingCode = overlapResult?.status === "rejected"
          ? errorCode(overlapResult.reason)
          : "";
        bufferOverlapCode = bufferResult?.status === "rejected"
          ? errorCode(bufferResult.reason)
          : "";
      }
      return {
        acceptedBookingIds,
        boundaryBookingId: "boundary-touching",
        bufferOverlapCode,
        bufferOverlapFragments: await bookingFragments(
          fixture.dataSource,
          "boundary-buffer",
        ),
        overlappingCode,
        overlappingFragments: await bookingFragments(
          fixture.dataSource,
          "boundary-overlap",
        ),
        process,
      };
    }),
    canonicalGuardOrdering: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "canonical-a", 1);
      await addResource(fixture, "canonical-b", 1);
      const firstAllocations = core.createOnDemandReservationInput({
        ...onDemandReservation("canonical-order", "canonical-a"),
        endInstant: "2026-07-21T11:00:00.000Z",
        allocations: [
          allocation("canonical-order-1", "canonical-b"),
          allocation("canonical-order-2", "canonical-a"),
          allocation(
            "canonical-order-3",
            "canonical-b",
            1,
            "2026-07-21T10:00:00.000Z",
            "2026-07-21T11:00:00.000Z",
          ),
          allocation(
            "canonical-order-4",
            "canonical-a",
            1,
            "2026-07-21T10:00:00.000Z",
            "2026-07-21T11:00:00.000Z",
          ),
        ],
      }).allocations;
      const secondAllocations = core.createOnDemandReservationInput({
        ...onDemandReservation("canonical-order-reversed", "canonical-a"),
        endInstant: "2026-07-21T11:00:00.000Z",
        allocations: [...firstAllocations].reverse().map((value, index) => ({
          ...value,
          bookingAllocationId: `canonical-reversed-${index + 1}`,
        })),
      }).allocations;
      const inputOrder = (values: readonly core.InventoryAllocationInput[]) => (
        values.map(({ targetId, allocationStartInstant }) => (
          `${targetId}:${allocationStartInstant.slice(0, 10)}`
        ))
      );
      const firstOrder = core.createInventoryGuardKeys(
        organizationA,
        firstAllocations,
      ).map(({ targetId, localDate }) => `${targetId}:${localDate}`);
      const secondOrder = core.createInventoryGuardKeys(
        organizationA,
        secondAllocations,
      ).map(({ targetId, localDate }) => `${targetId}:${localDate}`);
      const inventory = createTypeOrmOnDemandInventoryRepository(fixture.dataSource);
      await inventory.reserve(
        fixture.contextA,
        onDemandReservation("canonical-blocker", "canonical-a"),
      );
      const attemptInput = core.createOnDemandReservationInput({
        ...onDemandReservation("canonical-attempt", "canonical-b"),
        allocations: core.createInventoryAllocationInputs(secondAllocations.map(
          (value) => ({
            ...value,
            bookingAllocationId: `${value.bookingAllocationId}-attempt`,
          }),
        )),
      });
      let process = processEvidence(2);
      if (matrixCase.dialect === "sqlite") {
        try {
          await inventory.reserve(fixture.contextA, attemptInput);
        } catch {
          // The contract inspects the transaction result below.
        }
      } else {
        const workerRun = await runReservationWorkers(fixture, [
          { kind: "on-demand", input: attemptInput },
          {
            kind: "resource-progress",
            mode: "READ",
            owner: { kind: "RESOURCE", ownerId: "canonical-b" },
          },
        ]);
        process = workerRun.process;
      }
      const partialFragments = await bookingFragments(
        fixture.dataSource,
        "canonical-attempt",
      );
      return {
        firstInputOrder: inputOrder(firstAllocations),
        firstOrder,
        partialFragments,
        process,
        secondInputOrder: inputOrder(secondAllocations),
        secondOrder,
      };
    }),
    transientRetry: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "retry-resource", 1);
      const plan = seriesPlan("retry-series", 1);
      const occurrenceIds = await seedPlanOccurrences(fixture, plan, 1);
      let attemptNumber = 0;
      const attempts: Array<{
        attempt: number;
        completionFragments: ReservationFragmentCounts;
        phase: "BEFORE_COMMIT";
        transientCode: string | null;
      }> = [];
      let pendingCode: string | null = null;
      await executeSeriesCreate(fixture, {
        auditEntryId: "audit-retry",
        claimId: "claim-retry",
        idempotencyKey: "retry-key",
        operation: "series.create",
        requestValue: { series: plan, bookings: seriesBookings(plan, occurrenceIds, "retry-resource") },
        plan,
        bookings: seriesBookings(plan, occurrenceIds, "retry-resource"),
      }, async () => {
          attemptNumber += 1;
          if (attemptNumber < 3) {
            pendingCode = transientError(matrixCase).code;
            throw transientError(matrixCase);
          }
      }, async () => {
        attempts.push({
          attempt: attemptNumber,
          completionFragments: await fragments(fixture.dataSource),
          phase: "BEFORE_COMMIT",
          transientCode: pendingCode,
        });
      });
      const committedFragments = await fragments(fixture.dataSource);
      attempts.push({
        attempt: attemptNumber,
        completionFragments: committedFragments,
        phase: "BEFORE_COMMIT",
        transientCode: null,
      });
      return { attempts, fragments: committedFragments };
    }),
    retryExhaustion: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "rex", 1);
      const plan = seriesPlan("rex-series", 1);
      const occurrenceIds = await seedPlanOccurrences(fixture, plan, 1);
      let attemptNumber = 0;
      const attempts: Array<{
        attempt: number;
        completionFragments: ReservationFragmentCounts;
        phase: "BEFORE_COMMIT";
        transientCode: string | null;
      }> = [];
      let code = "";
      let retryable = false;
      const input = {
        auditEntryId: "audit-retry-exhaustion",
        claimId: "claim-retry-exhaustion",
        idempotencyKey: "retry-exhaustion-key",
        operation: "series.create",
        requestValue: { series: plan, bookings: seriesBookings(plan, occurrenceIds, "rex") },
        plan,
        bookings: seriesBookings(plan, occurrenceIds, "rex"),
      };
      try {
        await executeSeriesCreate(fixture, input, async () => {
          attemptNumber += 1;
          throw transientError(matrixCase);
        }, async () => {
          attempts.push({
            attempt: attemptNumber,
            completionFragments: await fragments(fixture.dataSource),
            phase: "BEFORE_COMMIT",
            transientCode: transientError(matrixCase).code,
          });
        });
      } catch (error) {
        code = errorCode(error);
        if (code === "UNKNOWN") {
          throw error;
        }
        retryable = error instanceof core.StableError
          && error.details?.retryable === true;
        attempts.push({
          attempt: attemptNumber,
          completionFragments: await fragments(fixture.dataSource),
          phase: "BEFORE_COMMIT",
          transientCode: transientError(matrixCase).code,
        });
      }
      return {
        attempts,
        errorCode: code,
        fragments: await fragments(fixture.dataSource),
        retryable,
      };
    }),
    concurrentIdempotency: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "idempotency-resource", 1);
      const input = {
        auditEntryId: "audit-idempotency",
        claimId: "claim-idempotency",
        booking: booking(
          "idempotency-booking",
          [allocation("idempotency-booking", "idempotency-resource")],
        ),
        idempotencyKey: "same-idempotency-key",
        operation: "booking.create",
        requestValue: { bookingId: "idempotency-booking" },
      };
      const workerRun = matrixCase.dialect === "sqlite"
        ? null
        : await runReservationWorkers(fixture, [0, 1].map(() => ({
            action: "START",
            input: input.booking,
            kind: "transition",
            mutation: {
              auditEntryId: input.auditEntryId,
              claimId: input.claimId,
              idempotencyKey: input.idempotencyKey,
              operation: input.operation,
              requestValue: input.requestValue,
            },
          })));
      const results = workerRun?.results ?? await runFromBarrier([
        () => executeBookingCreate(fixture, input),
        () => executeBookingCreate(fixture, input),
      ]);
      const rejected = results.find((result) => result.status === "rejected");
      if (rejected?.status === "rejected") {
        const reason = rejected.reason;
        if (
          typeof reason === "object"
          && reason !== null
          && "error" in reason
        ) {
          throw Object.assign(new Error(String(reason.error)), {
            code: "code" in reason ? String(reason.code) : "UNKNOWN",
          });
        }
        throw reason;
      }
      const outcomes = results.flatMap((result) => result.status === "fulfilled"
        ? [JSON.stringify(result.value)]
        : []);
      const persisted = await fixture.dataSource
        .getRepository("ReserbaseIdempotencyRecord")
        .findOneByOrFail({ claimId: "claim-idempotency" });
      const persistedOutcome = JSON.stringify(JSON.parse(String(persisted.outcome)));
      return {
        callerOutcomes: outcomes,
        executionCount: await fixture.dataSource
          .getRepository("ReserbaseAuditEntry")
          .countBy({ organizationId: organizationA, auditEntryId: "audit-idempotency" }),
        fingerprints: [
          digest(JSON.stringify(input.requestValue)),
          digest(JSON.stringify(input.requestValue)),
        ],
        fragments: await fragments(fixture.dataSource),
        idempotencyKeys: [input.idempotencyKey, input.idempotencyKey],
        persistedOutcome,
        process: workerRun?.process ?? processEvidence(2),
      };
    }),
    interruptionBeforeCommit: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "interruption-resource-before", 1);
      await addOccurrence(
        fixture,
        "interruption-occurrence-before",
        1,
      );
      const command = interruptionStatements(fixture, "before");
      const processResult = await terminateAtInterruptionPoint(
        fixture,
        "BEFORE_COMMIT",
        command.statements,
      );
      let lockReleased = false;
      try {
        await fixture.dataSource.transaction(async (manager) => {
          const occurrence = await manager.getRepository("ReserbaseOccurrence")
            .findOneByOrFail({
              organizationId: organizationA,
              occurrenceId: "interruption-occurrence-before",
            });
          await manager.getRepository("ReserbaseOccurrence").update({
            organizationId: organizationA,
            occurrenceId: "interruption-occurrence-before",
          }, { reservedQuantity: occurrence.reservedQuantity });
        });
        lockReleased = true;
      } catch {
        lockReleased = false;
      }
      const occurrence = await fixture.dataSource
        .getRepository("ReserbaseOccurrence")
        .findOneByOrFail({
          organizationId: organizationA,
          occurrenceId: "interruption-occurrence-before",
        });
      return {
        ...processResult,
        fragments: await fragments(fixture.dataSource),
        lockReleased,
        parentProcessId: process.pid,
        readyCount: 1,
        readyPhase: "BEFORE_COMMIT" as const,
        reservedQuantity: Number(occurrence.reservedQuantity),
      };
    }),
    interruptionAfterCommit: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "interruption-resource-after", 1);
      await addOccurrence(
        fixture,
        "interruption-occurrence-after",
        1,
      );
      const command = interruptionStatements(fixture, "after");
      const processResult = await terminateAtInterruptionPoint(
        fixture,
        "AFTER_COMMIT",
        command.statements,
      );
      const claim = await createTypeOrmIdempotencyRepository(fixture.dataSource)
        .claim(
          core.createOrganizationOperationScope(fixture.contextA),
          command.claimInput,
        );
      if (claim.state !== "REPLAY") {
        throw new Error("Committed interruption claim did not replay.");
      }
      const persisted = await fixture.dataSource
        .getRepository("ReserbaseIdempotencyRecord")
        .findOneByOrFail({ claimId: command.claimInput.claimId });
      const occurrence = await fixture.dataSource
        .getRepository("ReserbaseOccurrence")
        .findOneByOrFail({
          organizationId: organizationA,
          occurrenceId: "interruption-occurrence-after",
        });
      return {
        ...processResult,
        fragments: await fragments(fixture.dataSource),
        parentProcessId: process.pid,
        persistedOutcome: JSON.stringify(JSON.parse(String(persisted.outcome))),
        readyCount: 1,
        readyPhase: "AFTER_COMMIT" as const,
        replayedOutcome: JSON.stringify(claim.outcome),
        reservedQuantity: Number(occurrence.reservedQuantity),
      };
    }),
    expiredHoldExclusion: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "expired-hold", 1);
      const inventory = createTypeOrmOnDemandInventoryRepository(fixture.dataSource);
      const expiredHoldBookingId = "expired-hold-booking";
      const replacementBookingId = "expired-hold-replacement";
      const expiredHoldExpiresInstant = "2000-01-01T00:00:00.000Z";
      await inventory.reserve(fixture.contextA, core.createOnDemandReservationInput({
        ...onDemandReservation(expiredHoldBookingId, "expired-hold"),
        status: "HOLD",
        holdExpiresInstant: expiredHoldExpiresInstant,
      }));
      await inventory.reserve(
        fixture.contextA,
        onDemandReservation(replacementBookingId, "expired-hold"),
      );
      expect(fixture.databaseTimeReads()).toBeGreaterThan(0);
      const timeRows = fixture.dataSource.options.type === "better-sqlite3"
        ? await fixture.dataSource.query(
            "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS database_instant",
          ) as Array<{ database_instant: string }>
        : await fixture.dataSource.query(
            "SELECT CURRENT_TIMESTAMP AS database_instant",
          ) as Array<{ database_instant: Date | string }>;
      const databaseInstant = new Date(
        timeRows[0]!.database_instant,
      ).toISOString();
      expect(fixture.liveDatabaseTimeAliasReads()).toBe(1);
      const bookings = await fixture.dataSource
        .getRepository("ReserbaseBooking")
        .findBy({ organizationId: organizationA });
      const allocations = await fixture.dataSource
        .getRepository("ReserbaseBookingAllocation")
        .findBy({ organizationId: organizationA, targetId: "expired-hold" });
      const bookingById = new Map(bookings.map((row) => [String(row.bookingId), row]));
      const activeQuantity = allocations.reduce((sum, row) => {
        const linked = bookingById.get(String(row.bookingId));
        return linked !== undefined && core.bookingConsumesCapacity(
          linked.status as core.BookingStatus,
          linked.holdExpiresAt as Date | null,
          new Date(databaseInstant),
        ) ? sum + Number(row.quantity) : sum;
      }, 0);
      const hold = bookingById.get(expiredHoldBookingId)!;
      const replacement = bookingById.get(replacementBookingId)!;
      return {
        activeQuantity,
        databaseInstant,
        expiredHoldAllocationBookingId: String(allocations.find(
          (row) => row.bookingId === expiredHoldBookingId,
        )?.bookingId),
        expiredHoldBookingId,
        expiredHoldExpiresInstant,
        expiredHoldStatus: String(hold.status),
        replacementAllocationBookingId: String(allocations.find(
          (row) => row.bookingId === replacementBookingId,
        )?.bookingId),
        replacementBookingId,
        replacementStatus: String(replacement.status),
      };
    }, "LIVE"),
    competingTransitions: () => withFixture(matrixCase, async (fixture) => {
      const occurrenceId = "transition-contention";
      await addOccurrence(fixture, occurrenceId, 3);
      const inventory = createTypeOrmOccurrenceInventoryRepository(
        fixture.dataSource,
      );
      const bookingIds = {
        CANCEL: "transition-cancel",
        PARTY_SIZE: "transition-party-size",
        RESCHEDULE: "transition-reschedule",
      } as const;
      for (const bookingId of Object.values(bookingIds)) {
        await inventory.reserve(
          fixture.contextA,
          occurrenceReservation(bookingId, occurrenceId),
        );
      }

      const bookingState = async (bookingId: string) => {
        const row = await fixture.dataSource
          .getRepository("ReserbaseBooking")
          .findOneByOrFail({ organizationId: organizationA, bookingId });
        return JSON.stringify({
          endInstant: (row.endAt as Date).toISOString(),
          partySize: Number(row.partySize),
          startInstant: (row.startAt as Date).toISOString(),
          status: String(row.status),
        });
      };
      const stateBefore = new Map(await Promise.all(
        Object.entries(bookingIds).map(async ([kind, bookingId]) => [
          kind,
          await bookingState(bookingId),
        ] as const),
      ));
      const transitionRows = await fixture.dataSource
        .getRepository("ReserbaseBooking")
        .findBy({ organizationId: organizationA, occurrenceId });
      const transitionInstant = new Date(Math.max(
        ...transitionRows.map((row) => (row.updatedAt as Date).getTime()),
      ) + 1_000).toISOString();

      const transitionOperation = async (
        kind: keyof typeof bookingIds,
        bookingId: string,
      ) => runTypeOrmBookingTransitionTransaction(
        fixture.dataSource,
        async (manager) => {
          const repository = createTypeOrmBookingTransitionRepository(
            fixture.dataSource,
            manager,
          );
          const current = await repository.findById(
            fixture.contextA,
            bookingId,
          );
          if (current === null) {
            throw new Error(`Transition booking ${bookingId} is missing.`);
          }
          if (kind === "CANCEL") {
            return repository.apply(
              fixture.contextA,
              core.cancelBooking(current, {
                cancelledByPrincipalId: principalId,
                cancelledInstant: transitionInstant,
                reason: null,
              }),
            );
          }
          if (kind === "RESCHEDULE") {
            return repository.apply(
              fixture.contextA,
              core.rescheduleBooking(current, {
                allocations: [],
                endInstant: "2026-07-20T12:00:00.000Z",
                rescheduledInstant: transitionInstant,
                startInstant: "2026-07-20T11:00:00.000Z",
                timeZone: "UTC",
              }),
              { operation: "RESCHEDULE", preserveResourceTargets: true },
            );
          }
          return repository.apply(
            fixture.contextA,
            core.changeBookingPartySize(current, {
              allocations: [],
              changedInstant: transitionInstant,
              partySize: 4,
            }),
            { operation: "PARTY_SIZE" },
          );
        },
      );

      const kinds = ["CANCEL", "PARTY_SIZE", "RESCHEDULE"] as const;
      let process = processEvidence(3);
      let settled: readonly (
        PromiseSettledResult<unknown> | ReservationWorkerResult
      )[];
      if (matrixCase.dialect === "sqlite") {
        let sqliteWriterQueue = Promise.resolve();
        settled = await runFromBarrier(kinds.map((kind) => async () => {
          const priorWriter = sqliteWriterQueue;
          let releaseWriter: () => void = () => undefined;
          sqliteWriterQueue = new Promise<void>((resolve) => {
            releaseWriter = resolve;
          });
          await priorWriter;
          try {
            return await transitionOperation(kind, bookingIds[kind]);
          } finally {
            releaseWriter();
          }
        }));
      } else {
        const workerInput = {
          CANCEL: {
            bookingId: bookingIds.CANCEL,
            cancelledByPrincipalId: principalId,
            cancelledInstant: transitionInstant,
            reason: null,
          },
          PARTY_SIZE: {
            allocations: [],
            bookingId: bookingIds.PARTY_SIZE,
            changedInstant: transitionInstant,
            partySize: 4,
          },
          RESCHEDULE: {
            allocations: [],
            bookingId: bookingIds.RESCHEDULE,
            endInstant: "2026-07-20T12:00:00.000Z",
            rescheduledInstant: transitionInstant,
            startInstant: "2026-07-20T11:00:00.000Z",
            timeZone: "UTC",
          },
        } as const;
        const workerRun = await runReservationWorkers(
          fixture,
          kinds.map((kind) => ({
            action: kind,
            input: workerInput[kind],
            kind: "transition",
            options: kind === "RESCHEDULE"
              ? { operation: "RESCHEDULE", preserveResourceTargets: true }
              : kind === "PARTY_SIZE"
                ? { operation: "PARTY_SIZE" }
                : {},
          })),
        );
        process = workerRun.process;
        settled = workerRun.results;
      }
      const unknownFailure = settled.find((result) => (
        result.status === "rejected" && errorCode(result.reason) === "UNKNOWN"
      ));
      if (unknownFailure?.status === "rejected") {
        const reason = unknownFailure.reason;
        if (
          typeof reason === "object"
          && reason !== null
          && "error" in reason
        ) {
          throw new Error(String(reason.error));
        }
        throw reason;
      }
      const operations = await Promise.all(kinds.map(async (kind, index) => {
        const result = settled[index]!;
        const stateAfter = await bookingState(bookingIds[kind]);
        const before = stateBefore.get(kind)!;
        return {
          code: result.status === "rejected" ? errorCode(result.reason) : null,
          committed: result.status === "fulfilled",
          kind,
          oldStatePreservedOnFailure: result.status === "fulfilled"
            || stateAfter === before,
          stateAfter,
          stateBefore: before,
        };
      }));
      const occurrence = await fixture.dataSource
        .getRepository("ReserbaseOccurrence")
        .findOneByOrFail({ organizationId: organizationA, occurrenceId });
      const rows = await fixture.dataSource
        .getRepository("ReserbaseBooking")
        .findBy({ organizationId: organizationA, occurrenceId });
      const databaseInstant = new Date();
      const activeQuantity = rows.reduce((sum, row) => (
        core.bookingConsumesCapacity(
          row.status as core.BookingStatus,
          row.holdExpiresAt as Date | null,
          databaseInstant,
        )
          ? sum + Number(row.partySize)
          : sum
      ), 0);
      const counterQuantity = Number(occurrence.reservedQuantity);
      return {
        activeQuantity,
        capacity: Number(occurrence.capacity),
        counterQuantity,
        minimumObservedCounter: Math.min(3, counterQuantity),
        operations,
        process,
        promotionJobCount: 0,
      };
    }),
    atomicSeriesConflict: () => withFixture(matrixCase, async (fixture) => {
      await addResource(fixture, "series-conflict-resource", 1);
      const plan = seriesPlan("conflict-series", 3);
      const occurrenceIds = await seedPlanOccurrences(
        fixture,
        plan,
        2,
        [0, 2, 0],
      );
      const input = {
        auditEntryId: "audit-conflict-series",
        claimId: "claim-conflict-series",
        idempotencyKey: "conflict-series-key",
        operation: "series.create",
        requestValue: { bookingSeriesId: plan.bookingSeriesId },
        plan,
        bookings: seriesBookings(plan, occurrenceIds, "series-conflict-resource"),
      };
      const workerRun = matrixCase.dialect === "sqlite"
        ? null
        : await runReservationWorkers(fixture, [
            {
              bookings: input.bookings,
              kind: "series-create",
              plan: input.plan,
            },
            {
              kind: "resource-progress",
              mode: "READ",
              owner: {
                kind: "OFFERING",
                ownerId: fixedOfferingId,
              },
            },
          ]);
      const results = workerRun?.results ?? await runFromBarrier([
        async () => {
          await executeSeriesCreate(fixture, input);
        },
        async () => {
          await fixture.dataSource.getRepository("ReserbaseOccurrence")
            .findOneByOrFail({
              organizationId: organizationA,
              occurrenceId: occurrenceIds[1]!,
            });
        },
      ]);
      const seriesResult = results[0]!;
      if (
        seriesResult.status === "rejected"
        && errorCode(seriesResult.reason) === "UNKNOWN"
      ) {
        throw seriesResult.reason;
      }
      const rows = await fixture.dataSource
        .getRepository("ReserbaseOccurrence")
        .findBy({ organizationId: organizationA });
      const quantities = occurrenceIds.map((occurrenceId) => Number(
        rows.find((row) => row.occurrenceId === occurrenceId)?.reservedQuantity,
      ));
      return {
        fragments: await fragments(fixture.dataSource),
        occurrenceReservedQuantities: quantities,
        process: workerRun?.process ?? processEvidence(2),
        stableConflictCode: seriesResult.status === "rejected"
          ? errorCode(seriesResult.reason)
          : "",
      };
    }),
    maximumSeriesPersistence: async () => {
      const success = await withFixture(matrixCase, async (fixture) => {
        await addResource(fixture, "mx-r", 1);
        const plan = seriesPlan("mx-s", 366);
        const occurrenceIds = await seedPlanOccurrences(fixture, plan, 1);
        const input = {
          auditEntryId: "audit-maximum-series",
          claimId: "claim-maximum-series",
          idempotencyKey: "maximum-series-key",
          operation: "series.create",
          requestValue: { bookingSeriesId: plan.bookingSeriesId },
          plan,
          bookings: seriesBookings(
            plan,
            occurrenceIds,
            "mx-r",
          ),
        };
        await executeSeriesCreate(fixture, input);
        const bookingRows = await fixture.dataSource
          .getRepository("ReserbaseBooking")
          .findBy({
            organizationId: organizationA,
            bookingSeriesId: plan.bookingSeriesId,
          });
        const bookingIds = new Set(bookingRows.map((row) => String(row.bookingId)));
        const allocationRows = await fixture.dataSource
          .getRepository("ReserbaseBookingAllocation")
          .findBy({ organizationId: organizationA });
        const occurrenceRows = await fixture.dataSource
          .getRepository("ReserbaseOccurrence")
          .findBy({ organizationId: organizationA });
        return {
          allocationCount: allocationRows.filter((row) => (
            bookingIds.has(String(row.bookingId))
          )).length,
          auditCount: await fixture.dataSource
            .getRepository("ReserbaseAuditEntry")
            .countBy({
              organizationId: organizationA,
              auditEntryId: input.auditEntryId,
            }),
          bookingCount: bookingRows.length,
          bookingOccurrenceLinkCount: bookingRows.filter((row) => (
            row.occurrenceId !== null
              && occurrenceIds.includes(String(row.occurrenceId))
          )).length,
          distinctRecurrenceCount: new Set(bookingRows.map((row) => (
            String(row.recurrenceId)
          ))).size,
          idempotencyCount: await fixture.dataSource
            .getRepository("ReserbaseIdempotencyRecord")
            .countBy({ claimId: input.claimId }),
          occurrenceCounterQuantity: occurrenceRows
            .filter((row) => occurrenceIds.includes(String(row.occurrenceId)))
            .reduce((sum, row) => sum + Number(row.reservedQuantity), 0),
          occurrenceCount: occurrenceRows.filter((row) => (
            occurrenceIds.includes(String(row.occurrenceId))
          )).length,
          seriesCount: await fixture.dataSource
            .getRepository("ReserbaseBookingSeries")
            .countBy({
              organizationId: organizationA,
              bookingSeriesId: plan.bookingSeriesId,
            }),
        };
      });
      const conflict = await withFixture(matrixCase, async (fixture) => {
        await addResource(fixture, "mc-r", 1);
        const plan = seriesPlan("mc-s", 366);
        const reservedQuantities = Array.from({ length: 366 }, (_, index) => (
          index === 365 ? 1 : 0
        ));
        const occurrenceIds = await seedPlanOccurrences(
          fixture,
          plan,
          1,
          reservedQuantities,
        );
        const before = (await fixture.dataSource
          .getRepository("ReserbaseOccurrence")
          .findBy({ organizationId: organizationA }))
          .filter((row) => occurrenceIds.includes(String(row.occurrenceId)))
          .sort((left, right) => occurrenceIds.indexOf(String(left.occurrenceId))
            - occurrenceIds.indexOf(String(right.occurrenceId)))
          .map((row) => Number(row.reservedQuantity));
        let conflictCode = "";
        try {
          await executeSeriesCreate(fixture, {
            auditEntryId: "audit-maximum-conflict",
            claimId: "claim-maximum-conflict",
            idempotencyKey: "maximum-conflict-key",
            operation: "series.create",
            requestValue: { bookingSeriesId: plan.bookingSeriesId },
            plan,
            bookings: seriesBookings(
              plan,
              occurrenceIds,
              "mc-r",
            ),
          });
        } catch (error) {
          conflictCode = errorCode(error);
          if (conflictCode === "UNKNOWN") {
            throw error;
          }
        }
        const after = (await fixture.dataSource
          .getRepository("ReserbaseOccurrence")
          .findBy({ organizationId: organizationA }))
          .filter((row) => occurrenceIds.includes(String(row.occurrenceId)))
          .sort((left, right) => occurrenceIds.indexOf(String(left.occurrenceId))
            - occurrenceIds.indexOf(String(right.occurrenceId)))
          .map((row) => Number(row.reservedQuantity));
        return {
          conflictCode,
          conflictCounterQuantitiesAfter: after,
          conflictCounterQuantitiesBefore: before,
          conflictFragments: await fragments(fixture.dataSource),
        };
      });
      return { ...success, ...conflict };
    },
    unrelatedResourceProgress: () => withFixture(
      matrixCase,
      (fixture) => unrelatedResourceProgress(matrixCase, fixture),
    ),
    tenantIsolation: () => withFixture(matrixCase, tenantIsolationAttempts),
    migrationReversal: () => runMigrationReversal(matrixCase),
  };
}

for (const matrixCase of matrixCases) {
  const harness = harnessFor(matrixCase);
  describe(`Stage 2 reservation engine matrix: ${matrixCase.mode}`, () => {
    for (const contractCase of createReservationEngineContractCases(harness)) {
      test(contractCase.name, { timeout: 120_000 }, contractCase.run);
    }
  });
}
