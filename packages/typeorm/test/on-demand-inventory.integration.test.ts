import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  StableError,
  createBookingLifecyclePolicySnapshot,
  createInventoryGuardKeys,
  createOfferingAssignmentPolicy,
  createOnDemandReservationInput,
  createOrganizationOperationScope,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
  startBooking,
  type ReserbaseRequestContext,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import {
  DataSource,
  type Logger,
} from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOnDemandInventoryRepository,
  createTypeOrmBookingTransitionRepository,
  createTypeOrmPublicScheduleAvailabilityRepository,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  retryInventoryTransaction,
  readDatabaseTime,
  runTypeOrmBookingTransitionTransaction,
  withTypeOrmDiagnostics,
  type TypeOrmMetric,
} from "../src/index.js";
import { namespaceTableName } from "../src/namespace.js";
import { FixedHoldReclamationRace } from "../src/repositories/inventory-retry.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
  openDataSources.clear();
});

function context(organizationId: string): TrustedOrganizationContext {
  const requestContext: ReserbaseRequestContext = Object.freeze({
    principal: Object.freeze({
      kind: "principal",
      principalId: "principal-shared",
    }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `request-${organizationId}`,
  });
  return requireOrganizationContext(requestContext);
}

function scheduleOwner(kind: "RESOURCE" | "OFFERING", ownerId: string) {
  return createScheduleOwnerReference({ kind, ownerId });
}

function resourceInput(resourceId: string, capacity: number) {
  return {
    resourceId,
    primaryScopeNodeId: "location",
    additionalScopeNodeIds: [] as string[],
    displayName: resourceId,
    capacity: { state: "VALUE" as const, value: capacity },
    ownership: { kind: "ORGANIZATION" as const },
    state: "ACTIVE" as const,
  };
}

function offeringInput(serviceOfferingId: string, serviceId: string) {
  return {
    serviceOfferingId,
    serviceId,
    scopeNodeId: "location",
    displayName: serviceOfferingId,
    inventoryMode: "ON_DEMAND" as const,
    ownership: { kind: "ORGANIZATION" as const },
    visibility: "ORGANIZATION" as const,
    priceDefinition: null,
    state: "ACTIVE" as const,
  };
}

function resourceSchedule(timeZone: string) {
  return createSchedule({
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

function replacementSchedule(marker: "first" | "second") {
  return createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "08:00", endTime: "18:00" }],
    }],
    exceptions: [{
      localDate: "2026-07-20",
      intervals: marker === "first"
        ? [{ startTime: "09:00", endTime: "10:00" }]
        : [{ startTime: "14:00", endTime: "16:00" }],
    }],
    startIncrementMinutes: 15,
    duration: { kind: "FIXED", minutes: marker === "first" ? 30 : 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

type ReservationOptions = Readonly<{
  allocationEndInstant?: string;
  allocationStartInstant?: string;
  endInstant?: string;
  holdExpiresInstant?: string | null;
  quantity?: number;
  scopeNodeId?: string;
  serviceOfferingId?: string;
  startInstant?: string;
  status?: "HOLD" | "PENDING" | "CONFIRMED";
  timeZone?: string;
}>;

function reservationInput(
  bookingId: string,
  resourceId: string,
  options: ReservationOptions = {},
) {
  const timeZone = options.timeZone ?? "UTC";
  return {
    bookingId,
    serviceOfferingId: options.serviceOfferingId ?? "offering-shared",
    scopeNodeId: options.scopeNodeId ?? "location",
    startInstant: options.startInstant ?? "2026-07-20T10:00:00.000Z",
    endInstant: options.endInstant ?? "2026-07-20T11:00:00.000Z",
    timeZone,
    partySize: 1,
    participantIds: [`participant-${bookingId}`],
    status: options.status ?? "CONFIRMED",
    policySnapshot: { approval: "NONE", cancellationMinutes: 60 },
    priceSnapshot: { amountMinor: 5_000, currency: "USD" },
    unmetRequirements: [],
    holdExpiresInstant: options.holdExpiresInstant ?? null,
    externalIdentifiers: { customerReference: `customer-${bookingId}` },
    metadata: { source: "integration-test" },
    allocations: [{
      bookingAllocationId: `allocation-${bookingId}`,
      resourceRequirementId: null,
      targetKind: "RESOURCE" as const,
      targetId: resourceId,
      quantity: options.quantity ?? 1,
      allocationStartInstant: options.allocationStartInstant
        ?? "2026-07-20T09:50:00.000Z",
      allocationEndInstant: options.allocationEndInstant
        ?? "2026-07-20T11:10:00.000Z",
      timeZone,
    }],
  };
}

async function sqliteColumns(dataSource: DataSource, tableName: string) {
  const rows = await dataSource.query(
    `PRAGMA table_info("${tableName}")`,
  ) as Array<{ name: string }>;
  return rows.map(({ name }) => name);
}

async function sqliteTableSql(dataSource: DataSource, tableName: string) {
  const rows = await dataSource.query(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
    [tableName],
  ) as Array<{ sql: string }>;
  return rows[0]?.sql ?? "";
}

function pauseAfterQuery(
  dataSource: DataSource,
  matches: (query: string) => boolean,
) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  let observed: () => void = () => undefined;
  const observedPromise = new Promise<void>((resolve) => {
    observed = resolve;
  });
  let resume: () => void = () => undefined;
  const resumePromise = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let armed = true;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      const result = await originalQuery(...arguments_);
      if (armed && matches(arguments_[0])) {
        armed = false;
        observed();
        await resumePromise;
      }
      return result;
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return Object.freeze({
    observed: observedPromise,
    resume,
  });
}

async function createExternalReservationFixture(
  dialect: "postgres" | "mysql",
  namespaceName: string,
  mysqlNamespaceMode: "prefix" | "database" = "prefix",
) {
  const databaseFixture = await createDatabaseFixture(dialect);
  const namespace = dialect === "postgres"
    ? createDatabaseNamespace({ dialect, schema: namespaceName })
    : mysqlNamespaceMode === "database"
      ? createDatabaseNamespace({ dialect, database: databaseFixture.namespaceDatabaseName })
      : createDatabaseNamespace({ dialect, tablePrefix: `${namespaceName}_` });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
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
  const dataSource = databaseFixture.createDataSource(configuration);
  dataSource.setOptions({ logging: ["query"], logger });
  await dataSource.initialize();
  await dataSource.runMigrations();
  const activeContext = context("organization-concurrency");
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId: activeContext.organizationId,
    displayName: "Concurrency",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "principal-shared",
    kind: "principal",
  });
  await tenancy.scopeHierarchy.createScope(activeContext, {
    scopeNodeId: "location",
    kind: "LOCATION",
    displayName: "Location",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.resources.insert(
    activeContext,
    resourceInput("resource-concurrency", 1),
  );
  await tenancy.services.insert(activeContext, {
    serviceId: "service-concurrency",
    displayName: "Service",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(
    activeContext,
    offeringInput("offering-concurrency", "service-concurrency"),
  );
  const schedules = createTypeOrmScheduleRepository(dataSource);
  await schedules.replace(
    activeContext,
    scheduleOwner("RESOURCE", "resource-concurrency"),
    resourceSchedule("UTC"),
  );
  return Object.freeze({
    activeContext,
    async dispose() {
      try {
        if (dataSource.isInitialized) {
          await dataSource.destroy();
        }
      } finally {
        await databaseFixture.dispose();
      }
    },
    dataSource,
    inventory: createTypeOrmOnDemandInventoryRepository(dataSource),
    namespace,
    queries,
    schedules,
    tenancy,
  });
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
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "on_demand_",
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: configuration.synchronize,
    logging: ["query"],
    logger,
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();

  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  const contextA = context("organization-a");
  const contextB = context("organization-b");
  for (const [organizationId, displayName] of [
    ["organization-a", "Organization A"],
    ["organization-b", "Organization B"],
  ] as const) {
    await tenancy.systemOrganizations.insert({
      organizationId,
      displayName,
      state: "ACTIVE",
    });
  }
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "principal-shared",
    kind: "principal",
  });

  for (const activeContext of [contextA, contextB]) {
    await tenancy.scopeHierarchy.createScope(activeContext, {
      scopeNodeId: "location",
      kind: "LOCATION",
      displayName: "Location",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await tenancy.resources.insert(
      activeContext,
      resourceInput("resource-shared", 2),
    );
    await tenancy.services.insert(activeContext, {
      serviceId: "service-shared",
      displayName: "Service",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(
      activeContext,
      offeringInput("offering-shared", "service-shared"),
    );
  }

  for (const [resourceId, capacity] of [
    ["resource-expired", 1],
    ["resource-hold", 1],
    ["resource-overnight", 1],
    ["resource-request-total", 3],
    ["resource-time-zone", 2],
    ["resource-without-schedule", 1],
  ] as const) {
    await tenancy.resources.insert(contextA, resourceInput(resourceId, capacity));
  }
  await tenancy.resources.insert(contextB, resourceInput("resource-b-only", 1));
  await tenancy.services.insert(contextB, {
    serviceId: "service-b-only",
    displayName: "Service B",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(
    contextB,
    offeringInput("offering-b-only", "service-b-only"),
  );
  const schedules = createTypeOrmScheduleRepository(dataSource);
  for (const [resourceId, timeZone] of [
    ["resource-shared", "UTC"],
    ["resource-expired", "UTC"],
    ["resource-hold", "UTC"],
    ["resource-overnight", "UTC"],
    ["resource-request-total", "UTC"],
    ["resource-time-zone", "America/Los_Angeles"],
  ] as const) {
    await schedules.replace(
      contextA,
      scheduleOwner("RESOURCE", resourceId),
      resourceSchedule(timeZone),
    );
  }

  return {
    configuration,
    contextA,
    contextB,
    dataSource,
    inventory: createTypeOrmOnDemandInventoryRepository(dataSource, {
      delay: async () => undefined,
      random: () => 0,
    }),
    namespace,
    queries,
    schedules,
    tenancy,
  };
}

describe("TypeORM on-demand inventory", () => {
  test.each(["prefix", "database"] as const)("rechecks current MySQL capacity after a writer's pre-lock source read (%s)", async (mode) => {
    const fixture = await createExternalReservationFixture("mysql", "inventory_current", mode);
    const { dataSource, activeContext } = fixture;
    let ready!: () => void;
    let release!: () => void;
    const snapshotRead = new Promise<void>((resolve) => { ready = resolve; });
    const winnerCommitted = new Promise<void>((resolve) => { release = resolve; });
    let contender: Promise<unknown> | undefined;
    try {
      const now = await readDatabaseTime(dataSource.manager);
      const start = new Date(now);
      start.setUTCDate(start.getUTCDate() + 7);
      start.setUTCHours(10, 0, 0, 0);
      const end = new Date(start.getTime() + 3_600_000);
      const reservation = (bookingId: string) => reservationInput(bookingId, "resource-concurrency", {
        serviceOfferingId: "offering-concurrency",
        startInstant: start.toISOString(),
        endInstant: end.toISOString(),
        allocationStartInstant: start.toISOString(),
        allocationEndInstant: end.toISOString(),
      });
      contender = runTypeOrmBookingTransitionTransaction(dataSource, async (manager) => {
        await expect(manager.getRepository("ReserbaseBookingAllocation").count()).resolves.toBe(0);
        ready();
        await winnerCommitted;
        const input = reservation("contender");
        const transition = startBooking({
          bookingId: input.bookingId,
          organizationId: activeContext.organizationId,
          serviceOfferingId: input.serviceOfferingId,
          scopeNodeId: input.scopeNodeId,
          createdByPrincipalId: "principal-shared",
          occurrenceId: null,
          bookingSeriesId: null,
          recurrenceId: null,
          startInstant: input.startInstant,
          endInstant: input.endInstant,
          timeZone: input.timeZone,
          partySize: 1,
          participantIds: [],
          policySnapshot: createBookingLifecyclePolicySnapshot({
            approvalRequirementId: null, paymentRequirementId: null, paymentTiming: null,
            assignmentRequirementIds: [], cancellationCutoffMinutes: 0, reschedulingCutoffMinutes: 0,
          }),
          priceSnapshot: null,
          unmetRequirements: [],
          holdExpiresInstant: null,
          externalIdentifiers: {},
          metadata: {},
          createdInstant: now.toISOString(),
          allocations: input.allocations,
        });
        return createTypeOrmBookingTransitionRepository(dataSource, manager).apply(activeContext, transition);
      });
      await Promise.race([
        snapshotRead,
        contender.then(() => { throw new Error("Contender finished before reading source state"); }),
      ]);
      await expect(fixture.inventory.reserve(activeContext, reservation("winner")))
        .resolves.toMatchObject({ bookingId: "winner" });
      release();
      await expect(contender).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
      const allocations = await dataSource.getRepository("ReserbaseBookingAllocation").find();
      expect(allocations.map(({ bookingId }) => bookingId)).toEqual(["winner"]);
    } finally {
      release();
      await contender?.catch(() => undefined);
      await fixture.dispose();
    }
  }, 30_000);

  test.each(["postgres", "mysql"] as const)(
    "reports a queued acquisition when the %s primary pool is full",
    async (dialect) => {
      const fixture = await createDatabaseFixture(dialect);
      const configured = fixture.createDataSource({
        entities: [],
        migrations: [],
        synchronize: false,
      });
      const options = configured.options;
      if (options.type !== "postgres" && options.type !== "mysql") {
        throw new TypeError("The pool test requires PostgreSQL or MySQL.");
      }
      const dataSource = new DataSource({ ...options, poolSize: 1 });
      try {
        await dataSource.initialize();
        const sharedPoolSource = new DataSource({ ...options, poolSize: 1 });
        const poolKey = dialect === "postgres" ? "master" : "pool";
        // Keep lifetime ownership with the initialized source while the second
        // source represents another observer of the same native connection pool.
        Object.assign(sharedPoolSource.driver, {
          [poolKey]: Reflect.get(dataSource.driver, poolKey),
        });
        const first = dataSource.createQueryRunner("master");
        const second = dataSource.createQueryRunner("master");
        const metrics: TypeOrmMetric[] = [];
        const outerMetrics: TypeOrmMetric[] = [];
        const idleMetrics: TypeOrmMetric[] = [];
        const idle = dataSource.createQueryRunner("master");
        await withTypeOrmDiagnostics(dataSource, (metric) => {
          idleMetrics.push(metric);
        }, async () => {
          try {
            await idle.connect();
          } finally {
            await idle.release();
          }
        });
        expect(idleMetrics).toEqual([]);
        const firstAcquisition = first.connect();
        await withTypeOrmDiagnostics(dataSource, (metric) => {
          outerMetrics.push(metric);
        }, async () => {
          const acquired = withTypeOrmDiagnostics(sharedPoolSource, (metric) => {
            metrics.push(metric);
          }, async () => {
            try {
              await second.connect();
            } finally {
              await second.release();
            }
          });
          await firstAcquisition;
          await first.release();
          await acquired;
        });
        expect(outerMetrics).toEqual([]);
        expect(metrics).toEqual([{
          name: "database.pool_saturation",
          value: 1,
          unit: "count",
          attributes: { dialect },
        }]);
      } finally {
        try {
          if (dataSource.isInitialized) await dataSource.destroy();
        } finally {
          await fixture.dispose();
        }
      }
    },
    30_000,
  );

  test.each(["postgres", "mysql"] as const)(
    "serializes complete schedule replacements on %s",
    async (dialect) => {
      const databaseFixture = await createDatabaseFixture(dialect);
      const namespace = dialect === "postgres"
        ? createDatabaseNamespace({
            dialect: "postgres",
            schema: "schedule_concurrency",
          })
        : createDatabaseNamespace({
            dialect: "mysql",
            tablePrefix: "schedule_concurrency_",
          });
      const configuration = createReserbaseDataSourceConfiguration(namespace);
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
      const dataSource = databaseFixture.createDataSource(configuration);
      dataSource.setOptions({
        logging: ["query"],
        logger,
      });
      try {
        await dataSource.initialize();
        await dataSource.runMigrations();
        const activeContext = context("organization-concurrency");
        const tenancy = createTypeOrmTenancyRepositories(dataSource);
        await tenancy.systemOrganizations.insert({
          organizationId: activeContext.organizationId,
          displayName: "Concurrency",
          state: "ACTIVE",
        });
        await tenancy.scopeHierarchy.createScope(activeContext, {
          scopeNodeId: "location",
          kind: "LOCATION",
          displayName: "Location",
          parentScopeNodeId: null,
          state: "ACTIVE",
        });
        await tenancy.resources.insert(
          activeContext,
          resourceInput("resource-concurrency", 1),
        );
        const schedules = createTypeOrmScheduleRepository(dataSource);
        const owner = scheduleOwner("RESOURCE", "resource-concurrency");
        await schedules.replace(
          activeContext,
          owner,
          resourceSchedule("UTC"),
        );
        queries.length = 0;
        const first = replacementSchedule("first");
        const second = replacementSchedule("second");

        await expect(Promise.all([
          schedules.replace(activeContext, owner, first),
          schedules.replace(activeContext, owner, second),
        ])).resolves.toHaveLength(2);
        const stored = await schedules.find(activeContext, owner);
        expect([first, second]).toContainEqual(stored);

        const ownerLock = queries.findIndex((query) => (
          query.startsWith("SELECT")
          && query.includes("resource")
          && !query.includes("schedule_rule")
          && !query.includes("schedule_exception")
          && query.includes("FOR UPDATE")
        ));
        const scheduleLock = queries.findIndex((query) => (
          query.startsWith("SELECT")
          && query.includes("schedule_rule")
          && query.includes("FOR UPDATE")
        ));
        const exceptionDelete = queries.findIndex((query) => (
          query.startsWith("DELETE") && query.includes("schedule_exception")
        ));
        expect(ownerLock).toBeGreaterThanOrEqual(0);
        expect(scheduleLock).toBeGreaterThan(ownerLock);
        expect(exceptionDelete).toBeGreaterThan(scheduleLock);
      } finally {
        try {
          if (dataSource.isInitialized) {
            await dataSource.destroy();
          }
        } finally {
          await databaseFixture.dispose();
        }
      }
    },
    30_000,
  );

  test.each(["postgres", "mysql"] as const)(
    "orders offering deactivation with reservation commit on %s",
    async (dialect) => {
      const fixture = await createExternalReservationFixture(
        dialect,
        "offering_commit",
      );
      try {
        const offeringTable = namespaceTableName(
          fixture.namespace,
          "service_offering",
        );
        const pause = pauseAfterQuery(fixture.dataSource, (query) => (
          query.startsWith("SELECT")
          && query.includes(offeringTable)
          && /FOR SHARE|LOCK IN SHARE MODE/.test(query)
        ));
        const reservation = fixture.inventory.reserve(
          fixture.activeContext,
          reservationInput("offering-linearized-first", "resource-concurrency", {
            serviceOfferingId: "offering-concurrency",
          }),
        );
        await pause.observed;
        const deactivation = fixture.tenancy.serviceOfferings.deactivate(
          fixture.activeContext,
          "offering-concurrency",
        );
        const earlyDeactivation = await Promise.race([
          deactivation.then(() => "COMMITTED" as const),
          new Promise<"BLOCKED">((resolve) => {
            setTimeout(() => resolve("BLOCKED"), 500);
          }),
        ]);
        pause.resume();

        await expect(reservation).resolves.toMatchObject({
          bookingId: "offering-linearized-first",
          status: "CONFIRMED",
        });
        await expect(deactivation).resolves.toMatchObject({ state: "INACTIVE" });
        expect(earlyDeactivation).toBe("BLOCKED");
        await expect(fixture.inventory.reserve(
          fixture.activeContext,
          reservationInput("offering-deactivated-first", "resource-concurrency", {
            serviceOfferingId: "offering-concurrency",
          }),
        )).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
        await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({
          organizationId: fixture.activeContext.organizationId,
        })).resolves.toBe(1);
      } finally {
        await fixture.dispose();
      }
    },
    30_000,
  );

  test.each(["postgres", "mysql"] as const)(
    "reads public schedule rules and exceptions from one snapshot on %s",
    async (dialect) => {
      const fixture = await createExternalReservationFixture(
        dialect,
        "schedule_snapshot",
      );
      try {
        const owner = scheduleOwner("RESOURCE", "resource-concurrency");
        const oldSchedule = replacementSchedule("first");
        const newSchedule = replacementSchedule("second");
        await fixture.schedules.replace(
          fixture.activeContext,
          owner,
          oldSchedule,
        );
        fixture.queries.length = 0;
        const scheduleRuleTable = namespaceTableName(
          fixture.namespace,
          "schedule_rule",
        );
        const pause = pauseAfterQuery(fixture.dataSource, (query) => (
          query.startsWith("SELECT") && query.includes(scheduleRuleTable)
        ));
        const schedules = createTypeOrmPublicScheduleAvailabilityRepository(fixture.dataSource);
        const found = schedules.readSchedule(
          createOrganizationOperationScope(fixture.activeContext),
          owner,
        );
        await pause.observed;
        await fixture.schedules.replace(
          fixture.activeContext,
          owner,
          newSchedule,
        );
        pause.resume();

        await expect(found).resolves.toEqual(oldSchedule);
        expect(fixture.queries.some((query) => (
          query.includes("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        ))).toBe(true);
        await expect(fixture.schedules.find(fixture.activeContext, owner)).resolves.toEqual(newSchedule);
      } finally {
        await fixture.dispose();
      }
    },
    30_000,
  );

  test("migrates the complete booking projection and inventory constraints", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "on_demand_projection_",
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace);

    expect(configuration.migrations.at(4)?.name).toMatch(/0000000000005$/);
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...configuration.migrations.slice(0, 5)],
      synchronize: false,
    });
    openDataSources.add(dataSource);
    await dataSource.initialize();
    await dataSource.runMigrations();
    const bookingTable = namespaceTableName(namespace, "booking");
    await expect(sqliteColumns(dataSource, bookingTable)).resolves.toEqual([
      "organization_id",
      "booking_id",
      "service_offering_id",
      "scope_node_id",
      "created_by_principal_id",
      "occurrence_id",
      "booking_series_id",
      "recurrence_id",
      "start_at",
      "end_at",
      "time_zone",
      "party_size",
      "participant_ids",
      "status",
      "policy_snapshot",
      "price_snapshot",
      "unmet_requirements",
      "hold_expires_at",
      "cancelled_at",
      "cancelled_by_principal_id",
      "cancellation_reason",
      "completed_at",
      "completed_by_principal_id",
      "external_identifiers",
      "metadata",
      "created_at",
      "updated_at",
    ]);

    const bookingSql = await sqliteTableSql(dataSource, bookingTable);
    expect(bookingSql).toContain(
      "CHECK (\"status\" IN ('HOLD', 'PENDING', 'CONFIRMED', 'REJECTED', "
        + "'CANCELLED', 'EXPIRED', 'COMPLETED', 'NO_SHOW'))",
    );
    expect(bookingSql).toContain("CHECK (typeof(\"party_size\") = 'integer'");
    const allocationSql = await sqliteTableSql(
      dataSource,
      namespaceTableName(namespace, "booking_allocation"),
    );
    expect(allocationSql).toContain(
      "CHECK (\"target_kind\" IN ('RESOURCE', 'RESOURCE_POOL'))",
    );
    expect(allocationSql).toContain("CHECK (\"allocation_start_at\" < \"allocation_end_at\")");
    const guardSql = await sqliteTableSql(
      dataSource,
      namespaceTableName(namespace, "inventory_guard"),
    );
    expect(guardSql).toContain(
      "PRIMARY KEY (\"organization_id\", \"target_kind\", \"target_id\", \"local_date\")",
    );
  });

  test("round-trips recurring schedules and date exceptions by tenant owner", async () => {
    const { contextA, schedules } = await createFixture();
    const schedule = createSchedule({
      timeZone: "America/New_York",
      rules: [{
        weekdays: [1, 3, 5],
        intervals: [{ startTime: "09:10", endTime: "17:10" }],
      }],
      exceptions: [
        { localDate: "2026-07-20", intervals: [] },
        {
          localDate: "2026-07-21",
          intervals: [{ startTime: "11:00", endTime: "13:00" }],
        },
      ],
      startIncrementMinutes: 30,
      duration: {
        kind: "RANGE",
        minimumMinutes: 30,
        maximumMinutes: 120,
        incrementMinutes: 30,
      },
      setupBufferMinutes: 10,
      cleanupBufferMinutes: 15,
      leadTimeMinutes: 60,
      bookingHorizonMinutes: 43_200,
    });
    const owner = scheduleOwner("OFFERING", "offering-shared");

    await expect(schedules.replace(contextA, owner, schedule)).resolves.toEqual(
      schedule,
    );
    const reloaded = await schedules.find(contextA, owner);
    expect(reloaded).toEqual(schedule);
    expect(Object.isFrozen(reloaded)).toBe(true);
    expect(Object.isFrozen(reloaded?.exceptions)).toBe(true);

    await expect(schedules.find(
      contextA,
      scheduleOwner("OFFERING", "offering-b-only"),
    )).resolves.toBeNull();
    await expect(schedules.replace(
      contextA,
      scheduleOwner("RESOURCE", "resource-b-only"),
      schedule,
    )).rejects.toMatchObject({
      code: "TENANT_RECORD_NOT_FOUND",
    });
  });

  test("rejects unauthenticated schedule owners before property access", async () => {
    const { contextA, schedules } = await createFixture();
    const message =
      "Schedule owner reference must be created by createScheduleOwnerReference.";
    let accessorReads = 0;
    const accessorOwner = Object.defineProperties({}, {
      kind: {
        enumerable: true,
        get() {
          accessorReads += 1;
          return "RESOURCE";
        },
      },
      ownerId: {
        enumerable: true,
        get() {
          accessorReads += 1;
          return "resource-shared";
        },
      },
    });
    let proxyReads = 0;
    const proxyOwner = new Proxy({
      kind: "RESOURCE",
      ownerId: "resource-shared",
    }, {
      get(target, property, receiver) {
        proxyReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(schedules.find(contextA, accessorOwner as never))
      .rejects.toThrow(message);
    await expect(schedules.replace(
      contextA,
      proxyOwner as never,
      resourceSchedule("UTC"),
    )).rejects.toThrow(message);
    expect(accessorReads).toBe(0);
    expect(proxyReads).toBe(0);
  });

  test("rejects unauthenticated guard allocations before property access", () => {
    const message =
      "Inventory allocations must be created by createOnDemandReservationInput.";
    const created = createOnDemandReservationInput(
      reservationInput("guard-authenticity", "resource-shared"),
    );
    expect(() => createInventoryGuardKeys(
      "organization-a",
      [...created.allocations],
    )).toThrow(message);

    let reads = 0;
    const accessorAllocation = Object.defineProperties({}, {
      allocationStartInstant: {
        enumerable: true,
        get() {
          reads += 1;
          return "2026-07-20T10:00:00.000Z";
        },
      },
      allocationEndInstant: {
        enumerable: true,
        get() {
          reads += 1;
          return "2026-07-20T11:00:00.000Z";
        },
      },
      targetKind: {
        enumerable: true,
        get() {
          reads += 1;
          return "RESOURCE";
        },
      },
      targetId: {
        enumerable: true,
        get() {
          reads += 1;
          return "resource-shared";
        },
      },
      timeZone: {
        enumerable: true,
        get() {
          reads += 1;
          return "UTC";
        },
      },
    });
    expect(() => createInventoryGuardKeys(
      "organization-a",
      [accessorAllocation] as never,
    )).toThrow(message);
    expect(reads).toBe(0);
  });

  test("sums active half-open overlaps and accepts an effective boundary", async () => {
    const { contextA, dataSource, inventory, queries } = await createFixture();
    queries.length = 0;

    await expect(inventory.reserve(
      contextA,
      reservationInput("confirmed", "resource-shared"),
    )).resolves.toMatchObject({
      bookingId: "confirmed",
      status: "CONFIRMED",
    });
    await expect(inventory.reserve(
      contextA,
      reservationInput("pending", "resource-shared", { status: "PENDING" }),
    )).resolves.toMatchObject({ bookingId: "pending", status: "PENDING" });
    await expect(inventory.reserve(
      contextA,
      reservationInput("over-capacity", "resource-shared"),
    )).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(inventory.reserve(contextA, reservationInput(
      "half-open-boundary",
      "resource-shared",
      {
        startInstant: "2026-07-20T11:20:00.000Z",
        endInstant: "2026-07-20T12:20:00.000Z",
        allocationStartInstant: "2026-07-20T11:10:00.000Z",
        allocationEndInstant: "2026-07-20T12:30:00.000Z",
      },
    ))).resolves.toMatchObject({ bookingId: "half-open-boundary" });

    await expect(dataSource.getRepository("ReserbaseBooking").count())
      .resolves.toBe(3);
    await expect(dataSource.getRepository("ReserbaseBookingAllocation").count())
      .resolves.toBe(3);
    const beginImmediate = queries.findIndex((query) => (
      query.toUpperCase().includes("BEGIN IMMEDIATE")
    ));
    const overlapRead = queries.findIndex((query) => (
      query.startsWith("SELECT")
      && query.includes("booking_allocation")
      && query.includes("allocation_start_at")
    ));
    expect(beginImmediate).toBeGreaterThanOrEqual(0);
    expect(overlapRead).toBeGreaterThan(beginImmediate);
  });

  test("rejects overlapping allocations whose combined request exceeds capacity", async () => {
    const { contextA, dataSource, inventory } = await createFixture();
    const input = reservationInput(
      "combined-request",
      "resource-request-total",
      { quantity: 2 },
    );
    const firstAllocation = input.allocations[0];

    await expect(inventory.reserve(contextA, {
      ...input,
      allocations: [
        firstAllocation,
        {
          ...firstAllocation,
          bookingAllocationId: "allocation-combined-request-second",
        },
      ],
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "combined-request",
    })).resolves.toBe(0);
    await expect(dataSource.getRepository("ReserbaseBookingAllocation").countBy({
      organizationId: "organization-a",
      bookingId: "combined-request",
    })).resolves.toBe(0);
  });

  test("accepts chain overlaps whose half-open concurrent maximum fits", async () => {
    const { contextA, dataSource, inventory } = await createFixture();
    const input = reservationInput("chain-overlap", "resource-shared", {
      startInstant: "2026-07-20T09:00:00.000Z",
      endInstant: "2026-07-20T11:00:00.000Z",
      allocationStartInstant: "2026-07-20T09:00:00.000Z",
      allocationEndInstant: "2026-07-20T10:00:00.000Z",
    });
    const firstAllocation = input.allocations[0];

    await expect(inventory.reserve(contextA, {
      ...input,
      allocations: [
        firstAllocation,
        {
          ...firstAllocation,
          bookingAllocationId: "allocation-chain-overlap-b",
          allocationStartInstant: "2026-07-20T09:30:00.000Z",
          allocationEndInstant: "2026-07-20T10:30:00.000Z",
        },
        {
          ...firstAllocation,
          bookingAllocationId: "allocation-chain-overlap-c",
          allocationStartInstant: "2026-07-20T10:00:00.000Z",
          allocationEndInstant: "2026-07-20T11:00:00.000Z",
        },
      ],
    })).resolves.toMatchObject({ bookingId: "chain-overlap" });
    await expect(dataSource.getRepository("ReserbaseBookingAllocation").countBy({
      organizationId: "organization-a",
      bookingId: "chain-overlap",
    })).resolves.toBe(3);
  });

  test("orders Unicode guard identifiers by a locale-independent total order", () => {
    const input = reservationInput("guard-order", "e\u0301");
    const firstAllocation = input.allocations[0];
    const allocations = createOnDemandReservationInput({
      ...input,
      allocations: [
        { ...firstAllocation, targetId: "한" },
        { ...firstAllocation, bookingAllocationId: "guard-composed", targetId: "é" },
        {
          ...firstAllocation,
          bookingAllocationId: "guard-decomposed",
          targetId: "e\u0301",
        },
      ],
    }).allocations;
    const originalLocaleCompare = String.prototype.localeCompare;
    String.prototype.localeCompare = () => {
      throw new Error("Guard ordering must not use localeCompare.");
    };

    try {
      const ordered = createInventoryGuardKeys(
        "organization-a",
        allocations,
      ).map(({ targetId }) => targetId);
      const reversedAllocations = createOnDemandReservationInput({
        ...input,
        allocations: [...allocations].reverse(),
      }).allocations;
      const reverseOrdered = createInventoryGuardKeys(
        "organization-a",
        reversedAllocations,
      ).map(({ targetId }) => targetId);

      expect(ordered).toEqual(["e\u0301", "é", "한"]);
      expect(reverseOrdered).toEqual(ordered);
      expect(ordered.indexOf("e\u0301")).not.toBe(ordered.indexOf("é"));
    } finally {
      String.prototype.localeCompare = originalLocaleCompare;
    }
  });

  test("uses database time for active and expired holds", async () => {
    const { contextA, inventory } = await createFixture();

    await inventory.reserve(contextA, reservationInput(
      "expired-hold",
      "resource-expired",
      { status: "HOLD", holdExpiresInstant: "2000-01-01T00:00:00.000Z" },
    ));
    await expect(inventory.reserve(contextA, reservationInput(
      "after-expired-hold",
      "resource-expired",
    ))).resolves.toMatchObject({ bookingId: "after-expired-hold" });

    await inventory.reserve(contextA, reservationInput(
      "active-hold",
      "resource-hold",
      { status: "HOLD", holdExpiresInstant: "2999-01-01T00:00:00.000Z" },
    ));
    await expect(inventory.reserve(contextA, reservationInput(
      "blocked-by-hold",
      "resource-hold",
    ))).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
  });

  test.each(["explicit", "configured"] as const)(
    "observes hold expiry after acquiring %s allocation guards",
    async (kind) => {
      const { contextA, dataSource, inventory, namespace, schedules } = await createFixture();
      const expiry = "2026-07-16T00:01:00.000Z";
      await inventory.reserve(contextA, reservationInput("expiring-during-lock", "resource-hold", {
        status: "HOLD", holdExpiresInstant: expiry,
      }));
      const request = reservationInput("after-guard-expiry", "resource-hold");
      if (kind === "configured") {
        await schedules.replace(contextA, scheduleOwner("RESOURCE", "resource-hold"), createSchedule({
          ...resourceSchedule("UTC"), setupBufferMinutes: 15,
        }));
        await createTypeOrmResourceRequirementRepository(dataSource).replace(contextA, createOfferingAssignmentPolicy({
          organizationId: contextA.organizationId, serviceOfferingId: request.serviceOfferingId,
          assignmentPolicy: "ASSIGN_AT_HOLD",
        }), [createResourceRequirement({
          organizationId: contextA.organizationId, serviceOfferingId: request.serviceOfferingId,
          resourceRequirementId: "hold-resource", targetKind: "RESOURCE", targetId: "resource-hold",
          resourceCount: 1, capacityUnitsPerResource: 1, customerSelectionAllowed: true,
          deferredPoolCapacity: null, eligibleResourceIds: [],
        })]);
      }
      const guardTable = namespaceTableName(namespace, "inventory_guard");
      const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
      let guardAcquired = false;
      dataSource.createQueryRunner = ((mode) => {
        const runner = originalCreateQueryRunner(mode);
        const query = runner.query.bind(runner);
        runner.query = (async (...parameters: Parameters<typeof runner.query>) => {
          if (parameters[0] === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time") {
            return [{ current_time: guardAcquired ? expiry : "2026-07-16T00:00:00.000Z" }];
          }
          const result = await query(...parameters);
          if (parameters[0].startsWith("INSERT") && parameters[0].includes(guardTable)) guardAcquired = true;
          return result;
        }) as typeof runner.query;
        return runner;
      }) as typeof dataSource.createQueryRunner;

      await expect(inventory.reserve(contextA, kind === "explicit" ? request : {
        ...request,
        allocations: request.allocations.map((allocation) => ({
          ...allocation, resourceRequirementId: "hold-resource",
          allocationStartInstant: request.startInstant, allocationEndInstant: request.endInstant,
        })),
      })).resolves.toMatchObject({ bookingId: request.bookingId });
      await expect(dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
        bookingId: "expiring-during-lock",
      })).resolves.toMatchObject({ status: "HOLD" });
      await expect(dataSource.getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        bookingId: request.bookingId,
      })).resolves.toMatchObject({
        allocationStartAt: new Date(kind === "configured" ? "2026-07-20T09:45:00.000Z" : request.allocations[0]!.allocationStartInstant),
      });
    },
  );

  test("derives every local guard date from the effective buffered range", async () => {
    const { contextA, dataSource, inventory } = await createFixture();

    await inventory.reserve(contextA, reservationInput(
      "cross-local-date",
      "resource-overnight",
      {
        startInstant: "2026-07-21T00:00:00.000Z",
        endInstant: "2026-07-21T00:10:00.000Z",
        allocationStartInstant: "2026-07-20T23:50:00.000Z",
        allocationEndInstant: "2026-07-21T00:20:00.000Z",
      },
    ));

    const guards = await dataSource.getRepository("ReserbaseInventoryGuard")
      .find({
        where: {
          organizationId: "organization-a",
          targetKind: "RESOURCE",
          targetId: "resource-overnight",
        },
        order: { localDate: "ASC" },
      });
    expect(guards.map(({ localDate }) => localDate)).toEqual([
      "2026-07-20",
      "2026-07-21",
    ]);
  });

  test("uses the persisted resource timezone for one guard partition", async () => {
    const { contextA, dataSource, inventory } = await createFixture();
    const range = {
      startInstant: "2026-07-21T00:05:00.000Z",
      endInstant: "2026-07-21T00:25:00.000Z",
      allocationStartInstant: "2026-07-21T00:00:00.000Z",
      allocationEndInstant: "2026-07-21T00:30:00.000Z",
    } as const;

    await expect(inventory.reserve(contextA, reservationInput(
      "authoritative-zone",
      "resource-time-zone",
      { ...range, timeZone: "America/Los_Angeles" },
    ))).resolves.toMatchObject({ bookingId: "authoritative-zone" });
    await expect(inventory.reserve(contextA, reservationInput(
      "mismatched-zone",
      "resource-time-zone",
      { ...range, timeZone: "UTC" },
    ))).rejects.toThrow(
      "Inventory allocation timezone must match the resource schedule timezone.",
    );

    const guards = await dataSource.getRepository("ReserbaseInventoryGuard")
      .findBy({
        organizationId: "organization-a",
        targetKind: "RESOURCE",
        targetId: "resource-time-zone",
      });
    expect(guards.map(({ localDate }) => localDate)).toEqual(["2026-07-20"]);
  });

  test("rejects a resource without an authoritative schedule", async () => {
    const { contextA, dataSource, inventory } = await createFixture();

    await expect(inventory.reserve(contextA, reservationInput(
      "missing-resource-schedule",
      "resource-without-schedule",
    ))).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "missing-resource-schedule",
    })).resolves.toBe(0);
  });

  test("rechecks the authoritative schedule before writing inventory guards", async () => {
    const { contextA, inventory, queries } = await createFixture();
    queries.length = 0;

    await inventory.reserve(contextA, reservationInput(
      "schedule-recheck",
      "resource-time-zone",
      { timeZone: "America/Los_Angeles" },
    ));

    const begin = queries.findIndex((query) => (
      query.toUpperCase().includes("BEGIN IMMEDIATE")
    ));
    const scheduleReads = queries
      .map((query, index) => ({ index, query }))
      .filter(({ query }) => (
        query.startsWith("SELECT") && query.includes("schedule_rule")
      ))
      .map(({ index }) => index);
    const guardWrite = queries.findIndex((query) => (
      query.startsWith("INSERT") && query.includes("inventory_guard")
    ));

    expect(scheduleReads[0]).toBeLessThan(begin);
    expect(scheduleReads.some((index) => index > begin && index < guardWrite))
      .toBe(true);
  });

  test("serializes inventory and repository writers through one SQLite queue", async () => {
    const { contextA, dataSource, inventory, schedules, tenancy } =
      await createFixture();
    const replacement = replacementSchedule("first");

    await expect(Promise.all([
      inventory.reserve(
        contextA,
        reservationInput("shared-sqlite-writer", "resource-shared"),
      ),
      schedules.replace(
        contextA,
        scheduleOwner("RESOURCE", "resource-hold"),
        replacement,
      ),
      tenancy.resources.insert(
        contextA,
        resourceInput("resource-concurrent-writer", 1),
      ),
    ])).resolves.toHaveLength(3);
    await expect(dataSource.getRepository("ReserbaseBooking").countBy({
      organizationId: "organization-a",
      bookingId: "shared-sqlite-writer",
    })).resolves.toBe(1);
    await expect(schedules.find(
      contextA,
      scheduleOwner("RESOURCE", "resource-hold"),
    )).resolves.toEqual(replacement);
    await expect(tenancy.resources.findById(
      contextA,
      "resource-concurrent-writer",
    )).resolves.toMatchObject({ resourceId: "resource-concurrent-writer" });
  });

  test("bounds local-date guard work before inventory transactions", async () => {
    const base = reservationInput("guard-bounds", "guard-target-0", {
      startInstant: "2026-01-01T00:00:00.000Z",
      endInstant: "2027-01-02T00:00:00.000Z",
      allocationStartInstant: "2026-01-01T00:00:00.000Z",
      allocationEndInstant: "2027-01-02T00:00:00.000Z",
    });
    const firstAllocation = base.allocations[0];
    const acceptedAllocation = createOnDemandReservationInput(base).allocations;
    expect(createInventoryGuardKeys("organization-a", acceptedAllocation))
      .toHaveLength(366);

    const rejectedAllocation = createOnDemandReservationInput({
      ...base,
      allocations: [{
        ...firstAllocation,
        allocationEndInstant: "2027-01-03T00:00:00.000Z",
      }],
    }).allocations;
    expect(() => createInventoryGuardKeys(
      "organization-a",
      rejectedAllocation,
    )).toThrow("Inventory allocation may touch at most 366 local dates.");

    const longAllocations = Array.from({ length: 11 }, (_, index) => ({
      ...firstAllocation,
      bookingAllocationId: `guard-bound-long-${index}`,
      targetId: `guard-target-${index}`,
    }));
    const exactRequest = createOnDemandReservationInput({
      ...base,
      allocations: [
        ...longAllocations,
        {
          ...firstAllocation,
          bookingAllocationId: "guard-bound-short",
          targetId: "guard-target-short",
          allocationEndInstant: "2026-03-12T00:00:00.000Z",
        },
      ],
    });
    expect(createInventoryGuardKeys(
      "organization-a",
      exactRequest.allocations,
    )).toHaveLength(4_096);
    const oversizedRequest = createOnDemandReservationInput({
      ...base,
      allocations: [
        ...longAllocations,
        {
          ...firstAllocation,
          bookingAllocationId: "guard-bound-short",
          targetId: "guard-target-short",
          allocationEndInstant: "2026-03-13T00:00:00.000Z",
        },
      ],
    });
    expect(() => createInventoryGuardKeys(
      "organization-a",
      oversizedRequest.allocations,
    )).toThrow("Inventory request may create at most 4096 guard keys.");

    const { contextA, inventory, queries } = await createFixture();
    queries.length = 0;
    await expect(inventory.reserve(contextA, {
      ...base,
      bookingId: "guard-bound-transaction",
      serviceOfferingId: "offering-shared",
      scopeNodeId: "location",
      allocations: [{
        ...firstAllocation,
        bookingAllocationId: "guard-bound-transaction-allocation",
        targetId: "resource-shared",
        allocationEndInstant: "2027-01-03T00:00:00.000Z",
      }],
    })).rejects.toThrow(
      "Inventory allocation may touch at most 366 local dates.",
    );
    expect(queries.some((query) => (
      query.toUpperCase().includes("BEGIN IMMEDIATE")
    ))).toBe(false);
  });

  test("rejects an extreme guard range without iterating its local dates", () => {
    const script = `
      import {
        createInventoryGuardKeys,
        createOnDemandReservationInput
      } from "./packages/core/dist/index.js";
      const startedAt = performance.now();
      try {
        const input = createOnDemandReservationInput({
          bookingId: "extreme-booking",
          serviceOfferingId: "extreme-offering",
          scopeNodeId: "extreme-scope",
          startInstant: "2026-01-01T00:00:00.000Z",
          endInstant: "2026-01-01T01:00:00.000Z",
          timeZone: "UTC",
          partySize: 1,
          participantIds: [],
          status: "CONFIRMED",
          policySnapshot: {},
          priceSnapshot: {},
          unmetRequirements: [],
          holdExpiresInstant: null,
          externalIdentifiers: {},
          metadata: {},
          allocations: [{
            bookingAllocationId: "extreme-allocation",
            resourceRequirementId: null,
            targetKind: "RESOURCE",
            targetId: "extreme-resource",
            quantity: 1,
            allocationStartInstant: "0001-01-01T00:00:00.000Z",
            allocationEndInstant: "9999-12-31T23:59:59.999Z",
            timeZone: "UTC"
          }]
        });
        createInventoryGuardKeys("organization-a", input.allocations);
        process.exitCode = 2;
      } catch (error) {
        process.exitCode = error instanceof TypeError
          && error.message === "Inventory allocation may touch at most 366 local dates."
          && performance.now() - startedAt < 1_000
          ? 0
          : 3;
      }
    `;
    const result = spawnSync(process.execPath, [
      "--input-type=module",
      "--eval",
      script,
    ], {
      cwd: fileURLToPath(new URL("../../..", import.meta.url)),
      encoding: "utf8",
      timeout: 5_000,
    });

    expect(
      result.status,
      result.error?.message ?? result.stderr,
    ).toBe(0);
  });

  test("enforces the common reservation persistence instant range", async () => {
    const { contextA, inventory, queries } = await createFixture();
    const message = "Reservation persistence instant must be from "
      + "1000-01-01T00:00:00.000Z through 9999-12-31T23:59:59.999Z.";
    const invalidInputs = [
      reservationInput("persistence-booking-start", "resource-shared", {
        startInstant: "0999-12-31T23:59:59.999Z",
        endInstant: "1000-01-01T00:00:00.001Z",
      }),
      reservationInput("persistence-booking-end", "resource-shared", {
        startInstant: "0001-01-01T00:00:00.000Z",
        endInstant: "0999-12-31T23:59:59.999Z",
      }),
      reservationInput("persistence-allocation-start", "resource-shared", {
        allocationStartInstant: "0999-12-31T23:59:59.999Z",
        allocationEndInstant: "1000-01-01T00:00:00.001Z",
      }),
      reservationInput("persistence-allocation-end", "resource-shared", {
        allocationStartInstant: "0001-01-01T00:00:00.000Z",
        allocationEndInstant: "0999-12-31T23:59:59.999Z",
      }),
      reservationInput("persistence-hold", "resource-shared", {
        status: "HOLD",
        holdExpiresInstant: "0999-12-31T23:59:59.999Z",
      }),
    ];
    for (const input of invalidInputs) {
      expect(() => createOnDemandReservationInput(input)).not.toThrow();
      queries.length = 0;
      await expect(inventory.reserve(contextA, input)).rejects.toThrow(message);
      expect(queries).toEqual([]);
    }

    await expect(inventory.reserve(contextA, reservationInput(
      "persistence-minimum",
      "resource-shared",
      {
        startInstant: "1000-01-01T00:00:00.001Z",
        endInstant: "1000-01-01T00:00:00.002Z",
        allocationStartInstant: "1000-01-01T00:00:00.000Z",
        allocationEndInstant: "1000-01-01T00:00:00.003Z",
      },
    ))).resolves.toMatchObject({ bookingId: "persistence-minimum" });
    await expect(inventory.reserve(contextA, reservationInput(
      "persistence-maximum",
      "resource-shared",
      {
        startInstant: "9999-12-31T23:59:59.997Z",
        endInstant: "9999-12-31T23:59:59.998Z",
        allocationStartInstant: "9999-12-31T23:59:59.996Z",
        allocationEndInstant: "9999-12-31T23:59:59.999Z",
      },
    ))).resolves.toMatchObject({ bookingId: "persistence-maximum" });
  });

  test("does not disclose cross-organization offering or resource records", async () => {
    const { contextA, dataSource, inventory } = await createFixture();

    await expect(inventory.reserve(contextA, reservationInput(
      "foreign-offering",
      "resource-shared",
      { serviceOfferingId: "offering-b-only" },
    ))).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(inventory.reserve(contextA, reservationInput(
      "foreign-resource",
      "resource-b-only",
    ))).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(dataSource.getRepository("ReserbaseBooking").count())
      .resolves.toBe(0);
    await expect(dataSource.getRepository("ReserbaseBookingAllocation").count())
      .resolves.toBe(0);
  });

  test("retries only transient failures as complete bounded operations", async () => {
    const delays: number[] = [];
    let attempts = 0;
    await expect(retryInventoryTransaction(async () => {
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
      }
      return "committed";
    }, {
      baseDelayMilliseconds: 1,
      delay: async (milliseconds) => {
        delays.push(milliseconds);
      },
      random: () => 0,
    })).resolves.toBe("committed");
    expect(attempts).toBe(3);
    expect(delays).toEqual([1, 2]);

    attempts = 0;
    await expect(retryInventoryTransaction(async () => {
      attempts += 1;
      throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
    }, {
      baseDelayMilliseconds: 0,
      delay: async () => undefined,
      random: () => 0,
    })).rejects.toMatchObject({
      code: "INVENTORY_CONTENTION",
      details: { retryable: true },
    });
    expect(attempts).toBe(3);

    const capacityConflict = new StableError(
      "INVENTORY_CAPACITY_CONFLICT",
      "Capacity is unavailable.",
    );
    attempts = 0;
    await expect(retryInventoryTransaction(async () => {
      attempts += 1;
      throw capacityConflict;
    }, {
      baseDelayMilliseconds: 0,
      delay: async () => undefined,
      random: () => 0,
    })).rejects.toBe(capacityConflict);
    expect(attempts).toBe(1);

    attempts = 0;
    await expect(retryInventoryTransaction(async () => {
      attempts += 1;
      throw new FixedHoldReclamationRace();
    }, {
      baseDelayMilliseconds: 0,
      delay: async () => undefined,
      random: () => 0,
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    expect(attempts).toBe(2);
  });
});
