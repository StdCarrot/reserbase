import { createHash } from "node:crypto";

import {
  createOrganizationOperationScope,
  requireOrganizationContext,
  type AuditAppendInput,
  type ReserbaseRequestContext,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmAuditRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import { createTenantIsolationContractCases } from "@reserbase/testing";
import { DataSource, type EntityManager } from "typeorm";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  createAuditService,
  createIdempotencyService,
} from "../src/index.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
  openDataSources.clear();
});

function context(
  organizationId: string,
  principalId: string | null,
): TrustedOrganizationContext {
  const requestContext: ReserbaseRequestContext = Object.freeze({
    principal: principalId === null
      ? Object.freeze({ kind: "anonymous" as const })
      : Object.freeze({ kind: "principal" as const, principalId }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `request-${organizationId}-${principalId ?? "anonymous"}`,
  });
  return requireOrganizationContext(requestContext);
}

function createOrganizationIdempotencyService(
  config: Parameters<typeof createIdempotencyService>[0],
) {
  const service = createIdempotencyService(config);
  return Object.freeze({
    claim(activeContext: TrustedOrganizationContext, input: Parameters<
      typeof service.claim
    >[1]) {
      return service.claim(createOrganizationOperationScope(activeContext), input);
    },
    complete(
      activeContext: TrustedOrganizationContext,
      claimId: string,
      outcome: Parameters<typeof service.complete>[2],
    ) {
      return service.complete(
        createOrganizationOperationScope(activeContext),
        claimId,
        outcome,
      );
    },
  });
}

async function createDataSource(tablePrefix = "audit_idempotency_") {
  const namespace = createDatabaseNamespace({ dialect: "sqlite", tablePrefix });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const stageOneMigrations = configuration.migrations.slice(0, 4);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...stageOneMigrations],
    synchronize: configuration.synchronize,
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  return dataSource;
}

async function createFixture() {
  const dataSource = await createDataSource();
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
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
    { principalId: "principal-one", kind: "principal" },
    { principalId: "principal-two", kind: "principal" },
  ]);
  const auditRepository = createTypeOrmAuditRepository(dataSource);
  const idempotencyRepository = createTypeOrmIdempotencyRepository(dataSource);
  return {
    audit: createAuditService({ store: auditRepository }),
    auditRepository,
    contextA: context("organization-a", "principal-one"),
    contextAOther: context("organization-a", "principal-two"),
    contextAnonymous: context("organization-a", null),
    contextB: context("organization-b", "principal-one"),
    dataSource,
    idempotency: createOrganizationIdempotencyService({
      store: idempotencyRepository,
    }),
    idempotencyRepository,
    tenancy,
  };
}

function auditInput(
  auditEntryId: string,
  changeSummary: Readonly<Record<string, unknown>> = { roles: ["MANAGER"] },
): AuditAppendInput {
  return {
    auditEntryId,
    action: "membership.roles.changed",
    target: { type: "membership", id: "membership-one" },
    changeSummary,
  };
}

function claimInput(overrides: Partial<Readonly<{
  operationId: string;
  key: string;
  requestValue: unknown;
}>> = {}) {
  return {
    operationId: "booking.create",
    key: "  Request-Key  ",
    requestValue: { quantity: 2, resourceId: "resource-one" },
    ...overrides,
  };
}

async function expectStableCode(operation: Promise<unknown>, code: string) {
  await expect(operation).rejects.toMatchObject({ name: "StableError", code });
}

function interposeUniqueClaimCollision(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  winner: Readonly<Record<string, unknown>>,
) {
  const originalTransaction = fixture.dataSource.transaction.bind(
    fixture.dataSource,
  );
  const transaction = vi.spyOn(fixture.dataSource, "transaction");
  let transactionCount = 0;
  let attemptedRow: Record<string, unknown> | undefined;
  transaction.mockImplementation((async (...arguments_: unknown[]) => {
    const operation = arguments_.at(-1) as (
      manager: EntityManager,
    ) => Promise<unknown>;
    transactionCount += 1;
    if (transactionCount === 1) {
      return originalTransaction(async (manager) => {
        const repository = manager.getRepository(
          "ReserbaseIdempotencyRecord",
        );
        vi.spyOn(repository, "insert").mockImplementationOnce(async (row) => {
          attemptedRow = { ...(row as Record<string, unknown>) };
          throw Object.assign(new Error("unique collision"), {
            code: "SQLITE_CONSTRAINT_UNIQUE",
          });
        });
        return operation(manager);
      });
    }
    if (attemptedRow === undefined) {
      throw new Error("Expected the first claim insert attempt.");
    }
    await fixture.dataSource.manager.getRepository(
      "ReserbaseIdempotencyRecord",
    ).insert({
      ...attemptedRow,
      claimId: "collision-winner",
      ...winner,
    });
    return originalTransaction(operation);
  }) as typeof fixture.dataSource.transaction);
  return transaction;
}

function interposeSuppliedManagerUniqueClaimCollision(
  manager: EntityManager,
  collisionError: Error,
  winner: Readonly<Record<string, unknown>>,
) {
  const repository = manager.getRepository("ReserbaseIdempotencyRecord");
  let attemptedRow: Record<string, unknown> | undefined;
  vi.spyOn(repository, "insert").mockImplementationOnce(async (row) => {
    attemptedRow = { ...(row as Record<string, unknown>) };
    throw collisionError;
  });

  const originalTransaction = manager.transaction.bind(manager);
  let winnerInserted = false;
  const transaction = vi.spyOn(manager, "transaction");
  transaction.mockImplementation((async (...arguments_: unknown[]) => {
    const operation = arguments_.at(-1) as (
      activeManager: EntityManager,
    ) => Promise<unknown>;
    try {
      return await originalTransaction(operation);
    } catch (error) {
      if (!winnerInserted && error === collisionError) {
        if (attemptedRow === undefined) {
          throw new Error("Expected the supplied-manager claim insert attempt.");
        }
        winnerInserted = true;
        await repository.insert({
          ...attemptedRow,
          claimId: "supplied-collision-winner",
          ...winner,
        });
      }
      throw error;
    }
  }) as typeof manager.transaction);
  return transaction;
}

const tenantIsolationCases = createTenantIsolationContractCases({
  name: "server SQLite",
  createFixture,
  contexts: ({ contextA, contextB }) => ({
    first: contextA,
    second: contextB,
    absent: context("organization-absent", "principal-one"),
  }),
  organizations: {
    organizationIds: ["organization-a", "organization-b"],
    currentAdapter: ({ tenancy }) => tenancy.currentOrganization,
    findCurrent: ({ tenancy }, activeContext) => (
      tenancy.currentOrganization.findCurrent(activeContext)
    ),
    findSystem: ({ tenancy }, organizationId) => (
      tenancy.systemOrganizations.findById(organizationId)
    ),
  },
  childFamilies: [
    {
      name: "audit",
      sharedIdentifier: "audit-shared",
      prepare: async ({ audit, contextA, contextB }) => {
        await audit.append(contextA, auditInput("audit-shared", { marker: "a" }));
        await audit.append(contextB, auditInput("audit-shared", { marker: "b" }));
      },
      read: async ({ audit }, activeContext) => {
        const entry = (await audit.list(activeContext)).find(
          ({ auditEntryId }) => auditEntryId === "audit-shared",
        );
        return entry === undefined
          ? null
          : {
              organizationId: entry.organizationId,
              identifier: entry.auditEntryId,
              marker: String(entry.changeSummary.marker),
            };
      },
      expectedMarkers: ["a", "b"],
    },
    {
      name: "idempotency",
      sharedIdentifier: "idempotency-shared",
      expectedMarkers: ["a", "b"],
      prepare: async ({ contextA, contextB, idempotency }) => {
        for (const [activeContext, marker] of [
          [contextA, "a"],
          [contextB, "b"],
        ] as const) {
          const claim = await idempotency.claim(activeContext, claimInput({
            key: "idempotency-shared",
          }));
          if (claim.state !== "STARTED") {
            throw new Error("Expected a new tenant-scoped idempotency claim.");
          }
          await idempotency.complete(activeContext, claim.claimId, {
            category: "CREATED",
            payload: { marker },
          });
        }
      },
      read: async ({ idempotency }, activeContext) => {
        const claim = await idempotency.claim(activeContext, claimInput({
          key: "idempotency-shared",
        }));
        if (claim.state !== "REPLAY") {
          return null;
        }
        const body = claim.outcome.payload as Readonly<{ marker?: unknown }>;
        return {
          organizationId: activeContext.organizationId,
          identifier: "idempotency-shared",
          marker: String(body.marker),
        };
      },
    },
  ],
});

describe("audit and idempotency services", () => {
  test.each(tenantIsolationCases)("$name", async ({ run }) => {
    await run();
  });

  test("exposes the service and repository constructors", () => {
    expect(typeof createAuditService).toBe("function");
    expect(typeof createIdempotencyService).toBe("function");
    expect(typeof createTypeOrmAuditRepository).toBe("function");
    expect(typeof createTypeOrmIdempotencyRepository).toBe("function");
  });

  test("adds reversible migration 4 with append and idempotency keys", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "foundation_schema_",
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const stageOneMigrations = configuration.migrations.slice(0, 4);
    expect(stageOneMigrations.map((Migration) => new Migration().name))
      .toEqual([
        expect.stringMatching(/0000000000001$/),
        expect.stringMatching(/0000000000002$/),
        expect.stringMatching(/0000000000003$/),
        expect.stringMatching(/0000000000004$/),
      ]);
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...stageOneMigrations],
      synchronize: configuration.synchronize,
    });
    openDataSources.add(dataSource);
    await dataSource.initialize();
    await dataSource.runMigrations();

    const auditColumns = await dataSource.query(
      'PRAGMA table_info("foundation_schema_audit_entry")',
    ) as Array<{ name: string; pk: number }>;
    expect(auditColumns.map(({ name }) => name)).not.toContain("updated_at");
    expect(auditColumns.filter(({ pk }) => pk > 0)
      .sort((left, right) => left.pk - right.pk)
      .map(({ name }) => name)).toEqual(["organization_id", "audit_entry_id"]);

    const idempotencyIndices = await dataSource.query(
      'PRAGMA index_list("foundation_schema_idempotency_record")',
    ) as Array<{ name: string; unique: number }>;
    const indexedColumns = [];
    for (const index of idempotencyIndices) {
      const columns = await dataSource.query(
        `PRAGMA index_info("${index.name}")`,
      ) as Array<{ name: string; seqno: number }>;
      indexedColumns.push({
        columns: columns.sort((left, right) => left.seqno - right.seqno)
          .map(({ name }) => name),
        unique: index.unique,
      });
    }
    expect(indexedColumns).toContainEqual({
      columns: [
        "organization_id",
        "principal_id",
        "operation",
        "route",
        "key_digest",
      ],
      unique: 1,
    });
    expect(indexedColumns).toContainEqual({
      columns: ["organization_id", "expires_at"],
      unique: 0,
    });

    await dataSource.undoLastMigration();
    const tables = await dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ) as Array<{ name: string }>;
    expect(tables.map(({ name }) => name)).not.toContain(
      "foundation_schema_audit_entry",
    );
    expect(tables.map(({ name }) => name)).not.toContain(
      "foundation_schema_idempotency_record",
    );
    expect(tables.map(({ name }) => name)).toContain(
      "foundation_schema_organization",
    );
  });

  test("rejects anonymous mutations and caller-supplied identity fields", async () => {
    const fixture = await createFixture();

    await expectStableCode(
      fixture.audit.append(fixture.contextAnonymous, auditInput("audit-anonymous")),
      "AUTHENTICATED_PRINCIPAL_REQUIRED",
    );
    await expectStableCode(
      fixture.idempotency.claim(fixture.contextAnonymous, claimInput()),
      "AUTHENTICATED_PRINCIPAL_REQUIRED",
    );
    await expect(fixture.audit.append(fixture.contextA, {
      ...auditInput("audit-forged"),
      organizationId: "organization-b",
      actorPrincipalId: "principal-two",
      requestId: "forged-request",
    } as never)).rejects.toBeInstanceOf(TypeError);
    await expect(fixture.idempotency.claim(fixture.contextA, {
      ...claimInput(),
      organizationId: "organization-b",
      principalId: "principal-two",
    } as never)).rejects.toBeInstanceOf(TypeError);

    await expect(fixture.audit.list(fixture.contextA)).resolves.toEqual([]);
  });

  test("appends immutable tenant audit rows with database timestamps", async () => {
    const fixture = await createFixture();

    const first = await fixture.audit.append(
      fixture.contextA,
      auditInput("audit-one"),
    );
    const second = await fixture.audit.append(
      fixture.contextA,
      auditInput("audit-two", { state: "INACTIVE" }),
    );

    expect(first).toMatchObject({
      auditEntryId: "audit-one",
      organizationId: "organization-a",
      actorPrincipalId: "principal-one",
      requestId: "request-organization-a-principal-one",
      action: "membership.roles.changed",
      target: { type: "membership", id: "membership-one" },
      changeSummary: { roles: ["MANAGER"] },
    });
    expect(Number.isNaN(Date.parse(first.timestamp))).toBe(false);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.target)).toBe(true);
    expect(Object.isFrozen(first.changeSummary)).toBe(true);
    expect(second.auditEntryId).toBe("audit-two");
    await expect(fixture.audit.list(fixture.contextA)).resolves.toEqual([
      first,
      second,
    ]);
    await expect(fixture.audit.list(fixture.contextB)).resolves.toEqual([]);
    expect(Object.keys(fixture.auditRepository).sort()).toEqual([
      "append",
      "list",
    ]);
    expect(Object.keys(fixture.audit).sort()).toEqual(["append", "list"]);

    const [databaseClock] = await fixture.dataSource.query(
      "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time",
    ) as Array<{ current_time: string }>;
    expect(Math.abs(
      Date.parse(first.timestamp) - Date.parse(databaseClock!.current_time),
    )).toBeLessThan(2_000);

    await expect(fixture.audit.append(
      fixture.contextA,
      auditInput("audit-one", { replaced: true }),
    )).rejects.toBeDefined();
    await expect(fixture.audit.list(fixture.contextA)).resolves.toEqual([
      first,
      second,
    ]);
  });

  test("rejects sensitive or structurally unsafe audit summaries before insert", async () => {
    const fixture = await createFixture();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const accessor = {};
    let accessorReads = 0;
    Object.defineProperty(accessor, "value", {
      enumerable: true,
      get() {
        accessorReads += 1;
        return "not-read";
      },
    });
    const summaries: readonly Readonly<Record<string, unknown>>[] = [
      { password: "not-stored" },
      { accessToken: "not-stored" },
      { credential: "not-stored" },
      { sessionCookie: "not-stored" },
      { providerSecret: "not-stored" },
      { accessor },
      { proxy: new Proxy({}, {}) },
      cycle,
      { values: Array.from({ length: 65 }, () => null) },
      { value: "x".repeat(4_097) },
    ];

    for (const [index, summary] of summaries.entries()) {
      await expect(fixture.audit.append(
        fixture.contextA,
        auditInput(`audit-invalid-${index}`, summary),
      )).rejects.toBeInstanceOf(TypeError);
    }
    expect(accessorReads).toBe(0);
    await expect(fixture.audit.list(fixture.contextA)).resolves.toEqual([]);
  });

  test("stores only digests and distinguishes pending, conflict, and replay", async () => {
    const fixture = await createFixture();
    const input = claimInput();

    const started = await fixture.idempotency.claim(fixture.contextA, input);
    expect(started).toMatchObject({ state: "STARTED" });
    if (started.state !== "STARTED") {
      throw new Error("Expected a started idempotency claim.");
    }
    const rows = await fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).find();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      claimId: started.claimId,
      organizationId: "organization-a",
      principalId: "principal-one",
      operation: input.operationId,
      route: input.operationId,
      keyDigest: createHash("sha256").update("Request-Key").digest("hex"),
      status: "PENDING",
      outcome: null,
    });
    expect(JSON.stringify(rows[0])).not.toContain("Request-Key");
    expect(JSON.stringify(rows[0])).not.toContain("resource-one");

    await expectStableCode(
      fixture.idempotency.claim(fixture.contextA, claimInput({
        requestValue: { resourceId: "resource-one", quantity: 2 },
      })),
      "IDEMPOTENCY_IN_PROGRESS",
    );
    await expectStableCode(
      fixture.idempotency.claim(fixture.contextA, claimInput({
        requestValue: { quantity: 3, resourceId: "resource-one" },
      })),
      "IDEMPOTENCY_CONFLICT",
    );

    const outcome = {
      category: "CREATED",
      payload: { bookingId: "booking-one" },
    } as const;
    await expect(fixture.idempotency.complete(
      fixture.contextA,
      started.claimId,
      outcome,
    )).resolves.toEqual(outcome);
    await expect(fixture.idempotency.claim(fixture.contextA, input)).resolves
      .toEqual({ state: "REPLAY", outcome });
  });

  test("rejects sensitive outcome bodies without changing the pending row", async () => {
    const fixture = await createFixture();
    const input = claimInput({ key: "sensitive-outcome" });
    const started = await fixture.idempotency.claim(fixture.contextA, input);
    if (started.state !== "STARTED") {
      throw new Error("Expected a started idempotency claim.");
    }

    await expect(fixture.idempotency.complete(
      fixture.contextA,
      started.claimId,
      {
        category: "CREATED",
        payload: {
          bookingId: "booking-one",
          provider: { accessToken: "raw-secret", password: "pw" },
        },
      },
    )).rejects.toBeInstanceOf(TypeError);

    const rows = await fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).find();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      claimId: started.claimId,
      status: "PENDING",
      outcome: null,
    });
    expect(JSON.stringify(rows[0])).not.toContain("raw-secret");
    expect(JSON.stringify(rows[0])).not.toContain("pw");
    await expectStableCode(
      fixture.idempotency.claim(fixture.contextA, input),
      "IDEMPOTENCY_IN_PROGRESS",
    );
  });

  test("scopes the same key by tenant, principal, and operation", async () => {
    const fixture = await createFixture();
    const claims = await Promise.all([
      fixture.idempotency.claim(fixture.contextA, claimInput()),
      fixture.idempotency.claim(fixture.contextB, claimInput()),
      fixture.idempotency.claim(fixture.contextAOther, claimInput()),
      fixture.idempotency.claim(fixture.contextA, claimInput({
        operationId: "booking.reschedule",
      })),
    ]);

    expect(claims.map(({ state }) => state)).toEqual([
      "STARTED",
      "STARTED",
      "STARTED",
      "STARTED",
    ]);
    await expect(fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).count()).resolves.toBe(4);
    await expect(fixture.idempotency.claim(fixture.contextA, {
      ...claimInput(),
      route: "/api/reserbase/v1/bookings/booking-one",
    } as never)).rejects.toBeInstanceOf(TypeError);
  });

  test("serializes concurrent equivalent claims to one started result", async () => {
    const fixture = await createFixture();
    const outcomes = await Promise.allSettled([
      fixture.idempotency.claim(fixture.contextA, claimInput()),
      fixture.idempotency.claim(fixture.contextA, claimInput()),
    ]);

    expect(outcomes.filter((outcome) => (
      outcome.status === "fulfilled" && outcome.value.state === "STARTED"
    ))).toHaveLength(1);
    expect(outcomes.filter((outcome) => (
      outcome.status === "rejected"
      && typeof outcome.reason === "object"
      && outcome.reason !== null
      && outcome.reason.code === "IDEMPOTENCY_IN_PROGRESS"
    ))).toHaveLength(1);
    await expect(fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).count()).resolves.toBe(1);
  });

  test("re-enters expiry handling after a unique claim collision", async () => {
    const fixture = await createFixture();
    const transaction = interposeUniqueClaimCollision(fixture, {
      createdAt: new Date("2000-01-01T00:00:00.000Z"),
      expiresAt: new Date("2000-01-01T00:00:01.000Z"),
    });

    const result = await fixture.idempotency.claim(
      fixture.contextA,
      claimInput({ key: "expired-collision" }),
    );

    expect(result).toMatchObject({ state: "STARTED" });
    const rows = await fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).find();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.claimId).not.toBe("collision-winner");
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  test("preserves active pending and completed collision winners", async () => {
    const pendingFixture = await createFixture();
    const pendingInput = claimInput({ key: "pending-collision" });
    interposeUniqueClaimCollision(pendingFixture, {
      expiresAt: new Date("2100-01-01T00:00:00.000Z"),
    });
    await expectStableCode(
      pendingFixture.idempotency.claim(pendingFixture.contextA, pendingInput),
      "IDEMPOTENCY_IN_PROGRESS",
    );

    const completedFixture = await createFixture();
    const completedInput = claimInput({ key: "completed-collision" });
    const storedOutcome = {
      status: 201,
      headers: { "content-type": "application/json" },
      body: { bookingId: "winner" },
    } as const;
    interposeUniqueClaimCollision(completedFixture, {
      status: "COMPLETED",
      outcome: JSON.stringify(storedOutcome),
      expiresAt: new Date("2100-01-01T00:00:00.000Z"),
    });
    await expect(completedFixture.idempotency.claim(
      completedFixture.contextA,
      completedInput,
    )).resolves.toEqual({
      state: "REPLAY",
      outcome: { category: "CREATED", payload: { bookingId: "winner" } },
    });
  });

  test.each([
    {
      label: "PostgreSQL pending",
      collisionError: Object.assign(new Error("postgres unique collision"), {
        code: "23505",
      }),
      winner: { expiresAt: new Date("2100-01-01T00:00:00.000Z") },
      expected: { kind: "ERROR", code: "IDEMPOTENCY_IN_PROGRESS" },
    },
    {
      label: "MySQL completed",
      collisionError: Object.assign(new Error("mysql unique collision"), {
        errno: 1062,
      }),
      winner: {
        status: "COMPLETED",
        outcome: JSON.stringify({
          status: 201,
          headers: { "content-type": "application/json" },
          body: { bookingId: "collision-winner" },
        }),
        expiresAt: new Date("2100-01-01T00:00:00.000Z"),
      },
      expected: {
        kind: "REPLAY",
        outcome: {
          category: "CREATED",
          payload: { bookingId: "collision-winner" },
        },
      },
    },
    {
      label: "SQLite expired",
      collisionError: Object.assign(new Error("sqlite unique collision"), {
        driverError: { code: "SQLITE_CONSTRAINT_UNIQUE" },
      }),
      winner: {
        createdAt: new Date("2000-01-01T00:00:00.000Z"),
        expiresAt: new Date("2000-01-01T00:00:01.000Z"),
      },
      expected: { kind: "STARTED" },
    },
    {
      label: "SQLite conflicting",
      collisionError: Object.assign(new Error("sqlite primary collision"), {
        code: "SQLITE_CONSTRAINT_PRIMARYKEY",
      }),
      winner: {
        requestFingerprint: "f".repeat(64),
        expiresAt: new Date("2100-01-01T00:00:00.000Z"),
      },
      expected: { kind: "ERROR", code: "IDEMPOTENCY_CONFLICT" },
    },
  ] as const)(
    "recovers a $label collision inside a supplied transaction manager",
    async ({ collisionError, expected, winner }) => {
      const fixture = await createFixture();
      const rollback = new Error("rollback supplied collision");

      await expect(fixture.dataSource.transaction(async (manager) => {
        const nestedTransactions = interposeSuppliedManagerUniqueClaimCollision(
          manager,
          collisionError,
          winner,
        );
        const idempotency = createOrganizationIdempotencyService({
          store: createTypeOrmIdempotencyRepository(
            fixture.dataSource,
            manager,
          ),
        });
        const audit = createAuditService({
          store: createTypeOrmAuditRepository(fixture.dataSource, manager),
        });
        const input = claimInput({ key: `supplied-${expected.kind}` });

        if (expected.kind === "ERROR") {
          await expectStableCode(
            idempotency.claim(fixture.contextA, input),
            expected.code,
          );
        } else {
          const result = await idempotency.claim(fixture.contextA, input);
          if (expected.kind === "REPLAY") {
            expect(result).toEqual({ state: "REPLAY", outcome: expected.outcome });
          } else {
            expect(result).toMatchObject({ state: "STARTED" });
            const rows = await manager.getRepository(
              "ReserbaseIdempotencyRecord",
            ).find();
            expect(rows).toHaveLength(1);
            expect(rows[0]?.claimId).not.toBe("supplied-collision-winner");
          }
        }

        expect(nestedTransactions).toHaveBeenCalledTimes(2);
        expect(manager.queryRunner?.isTransactionActive).toBe(true);
        await audit.append(fixture.contextA, auditInput("after-collision"));
        await expect(audit.list(fixture.contextA)).resolves.toHaveLength(1);
        throw rollback;
      })).rejects.toBe(rollback);

      await expect(fixture.dataSource.getRepository(
        "ReserbaseIdempotencyRecord",
      ).count()).resolves.toBe(0);
      await expect(fixture.audit.list(fixture.contextA)).resolves.toEqual([]);
    },
  );

  test.each([
    ["equivalent", "winner", "winner"],
    ["different", "winner", "loser"],
  ])(
    "linearizes concurrent %s completion around the stored outcome",
    async (_label, firstMarker, secondMarker) => {
      const fixture = await createFixture();
      const input = claimInput({ key: `complete-${_label}` });
      const started = await fixture.idempotency.claim(fixture.contextA, input);
      if (started.state !== "STARTED") {
        throw new Error("Expected a started idempotency claim.");
      }
      const outcome = (marker: string) => ({
        category: "CREATED" as const,
        payload: { marker },
      }) as const;
      let completed: readonly unknown[] | undefined;

      await fixture.dataSource.transaction(async (manager) => {
        const repository = manager.getRepository("ReserbaseIdempotencyRecord");
        const findOneBy = repository.findOneBy.bind(repository);
        let pendingReads = 0;
        let releaseReads: (() => void) | undefined;
        const readsAligned = new Promise<void>((resolve) => {
          releaseReads = resolve;
        });
        vi.spyOn(repository, "findOneBy").mockImplementation(async (where) => {
          const row = await findOneBy(where);
          if (row?.status === "PENDING" && pendingReads < 2) {
            pendingReads += 1;
            if (pendingReads === 2) {
              releaseReads?.();
            }
            await readsAligned;
          }
          return row;
        });
        const idempotency = createOrganizationIdempotencyService({
          store: createTypeOrmIdempotencyRepository(
            fixture.dataSource,
            manager,
          ),
        });

        completed = await Promise.all([
          idempotency.complete(
            fixture.contextA,
            started.claimId,
            outcome(firstMarker),
          ),
          idempotency.complete(
            fixture.contextA,
            started.claimId,
            outcome(secondMarker),
          ),
        ]);
      });

      expect(completed).toHaveLength(2);
      expect(completed?.[0]).toEqual(completed?.[1]);
      const replay = await fixture.idempotency.claim(fixture.contextA, input);
      expect(replay).toEqual({ state: "REPLAY", outcome: completed?.[0] });
    },
  );

  test("uses database time for expiration and defaults to exactly 24 hours", async () => {
    const fixture = await createFixture();
    const first = await fixture.idempotency.claim(
      fixture.contextA,
      claimInput({ key: "default-retention" }),
    );
    expect(first.state).toBe("STARTED");
    const [defaultRow] = await fixture.dataSource.query(
      `SELECT ROUND((julianday(expires_at) - julianday(created_at)) * 86400) AS seconds
       FROM audit_idempotency_idempotency_record
       WHERE claim_id = ?`,
      [first.state === "STARTED" ? first.claimId : "unreachable"],
    ) as Array<{ seconds: number }>;
    expect(defaultRow?.seconds).toBe(86_400);

    const shortService = createOrganizationIdempotencyService({
      store: fixture.idempotencyRepository,
      retentionSeconds: 1,
    });
    const shortInput = claimInput({ key: "short-retention" });
    const shortFirst = await shortService.claim(fixture.contextA, shortInput);
    expect(shortFirst.state).toBe("STARTED");
    await fixture.dataSource.query(
      `UPDATE audit_idempotency_idempotency_record
       SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 second')
       WHERE claim_id = ?`,
      [shortFirst.state === "STARTED" ? shortFirst.claimId : "unreachable"],
    );
    const replaced = await shortService.claim(fixture.contextA, shortInput);
    expect(replaced).toMatchObject({ state: "STARTED" });
    if (shortFirst.state === "STARTED" && replaced.state === "STARTED") {
      expect(replaced.claimId).not.toBe(shortFirst.claimId);
    }
  });

  test("uses a transaction-bound manager from the supplied DataSource", async () => {
    const fixture = await createFixture();
    const rollback = new Error("rollback");

    await expect(fixture.dataSource.transaction(async (manager) => {
      const audit = createAuditService({
        store: createTypeOrmAuditRepository(fixture.dataSource, manager),
      });
      const idempotency = createOrganizationIdempotencyService({
        store: createTypeOrmIdempotencyRepository(fixture.dataSource, manager),
      });
      await audit.append(fixture.contextA, auditInput("audit-rollback"));
      await idempotency.claim(
        fixture.contextA,
        claimInput({ key: "rollback-key" }),
      );
      throw rollback;
    })).rejects.toBe(rollback);

    await expect(fixture.audit.list(fixture.contextA)).resolves.toEqual([]);
    await expect(fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).count()).resolves.toBe(0);

    const otherDataSource = await createDataSource("other_foundation_");
    await expect(otherDataSource.transaction(async (manager) => {
      expect(() => createTypeOrmAuditRepository(
        fixture.dataSource,
        manager,
      )).toThrow(TypeError);
      expect(() => createTypeOrmIdempotencyRepository(
        fixture.dataSource,
        manager,
      )).toThrow(TypeError);
    })).resolves.toBeUndefined();
  });

  test("requires a live transaction query runner for supplied managers", async () => {
    const fixture = await createFixture();

    expect(() => createTypeOrmAuditRepository(
      fixture.dataSource,
      fixture.dataSource.manager,
    )).toThrow(TypeError);
    expect(() => createTypeOrmIdempotencyRepository(
      fixture.dataSource,
      fixture.dataSource.manager,
    )).toThrow(TypeError);

    const queryRunner = fixture.dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      expect(() => createTypeOrmAuditRepository(
        fixture.dataSource,
        queryRunner.manager,
      )).toThrow(TypeError);
      expect(() => createTypeOrmIdempotencyRepository(
        fixture.dataSource,
        queryRunner.manager,
      )).toThrow(TypeError);

      await queryRunner.startTransaction();
      const audit = createAuditService({
        store: createTypeOrmAuditRepository(
          fixture.dataSource,
          queryRunner.manager,
        ),
      });
      const idempotency = createOrganizationIdempotencyService({
        store: createTypeOrmIdempotencyRepository(
          fixture.dataSource,
          queryRunner.manager,
        ),
      });
      await queryRunner.rollbackTransaction();

      await expect(audit.list(fixture.contextA)).rejects.toBeInstanceOf(
        TypeError,
      );
      await expect(idempotency.claim(
        fixture.contextA,
        claimInput({ key: "inactive-manager" }),
      )).rejects.toBeInstanceOf(TypeError);
    } finally {
      await queryRunner.release();
    }
  });
});
