import { createHash } from "node:crypto";

import {
  createSystemOperationScope,
  type SystemOperationScope,
} from "@reserbase/core";
import {
  createDatabaseFixture,
  type DatabaseFixture,
} from "@reserbase/testing";
import { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  MAX_SYSTEM_OPERATION_OUTCOME_LENGTH,
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmSystemAuditRepository,
  createTypeOrmSystemIdempotencyRepository,
  type DatabaseNamespace,
} from "../src/index.js";

type Mode = "PostgreSQL schema" | "MySQL database" | "MySQL prefix"
  | "SQLite prefix";

const modes = [
  "PostgreSQL schema",
  "MySQL database",
  "MySQL prefix",
  "SQLite prefix",
] as const satisfies readonly Mode[];

function fixtureDialect(mode: Mode) {
  if (mode === "PostgreSQL schema") {
    return "postgres" as const;
  }
  if (mode.startsWith("MySQL")) {
    return "mysql" as const;
  }
  return "sqlite" as const;
}

function namespaceFor(
  mode: Mode,
  fixture: DatabaseFixture,
): DatabaseNamespace {
  if (mode === "PostgreSQL schema") {
    return createDatabaseNamespace({
      dialect: "postgres",
      schema: "system_records",
    });
  }
  if (mode === "MySQL database") {
    return createDatabaseNamespace({
      dialect: "mysql",
      database: fixture.namespaceDatabaseName,
    });
  }
  if (mode === "MySQL prefix") {
    return createDatabaseNamespace({
      dialect: "mysql",
      tablePrefix: "system_records_",
    });
  }
  return createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "system_records_",
  });
}

async function createFixture(mode: Mode) {
  const fixture = await createDatabaseFixture(fixtureDialect(mode));
  const namespace = namespaceFor(mode, fixture);
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = fixture.createDataSource(configuration);
  try {
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.getRepository("ReserbasePrincipal").insert([
      { principalId: "system-admin", kind: "principal" },
      { principalId: "other-admin", kind: "principal" },
    ]);
    return { configuration, dataSource, fixture, namespace };
  } catch (error) {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
    await fixture.dispose();
    throw error;
  }
}

async function dispose(dataSource: DataSource, fixture: DatabaseFixture) {
  try {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  } finally {
    await fixture.dispose();
  }
}

function actor(
  principalId = "system-admin",
  requestId = `request-${principalId}`,
): SystemOperationScope {
  return createSystemOperationScope({
    principal: { kind: "principal", principalId },
    requestId,
  });
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function claimInput(
  claimId: string,
  overrides: Partial<Readonly<{
    operationId: string;
    keyDigest: string;
    requestFingerprint: string;
    retentionSeconds: number;
  }>> = {},
) {
  return Object.freeze({
    claimId,
    operationId: "systemOrganization.create",
    keyDigest: digest("system-key"),
    requestFingerprint: digest("system-request"),
    retentionSeconds: 86_400,
    ...overrides,
  });
}

describe("system operation record persistence", () => {
  test.each(modes)(
    "defines namespaced system tables without an organization relation in %s mode",
    async (mode) => {
      const created = await createFixture(mode);
      try {
        const audit = created.dataSource.getMetadata("ReserbaseSystemAuditEntry");
        const idempotency = created.dataSource.getMetadata(
          "ReserbaseSystemIdempotencyRecord",
        );

        expect(audit.columns.map(({ propertyName }) => propertyName))
          .not.toContain("organizationId");
        expect(idempotency.columns.map(({ propertyName }) => propertyName))
          .not.toContain("organizationId");
        expect(audit.foreignKeys).toHaveLength(1);
        expect(audit.foreignKeys[0]?.columns.map(({ propertyName }) => (
          propertyName
        ))).toEqual(["actorPrincipalId"]);
        expect(idempotency.foreignKeys).toHaveLength(1);
        expect(idempotency.foreignKeys[0]?.columns.map(({ propertyName }) => (
          propertyName
        ))).toEqual(["principalId"]);
        expect([
          ...idempotency.uniques.map(({ columns }) => (
            columns.map(({ propertyName }) => propertyName)
          )),
          ...idempotency.indices.filter(({ isUnique }) => isUnique)
            .map(({ columns }) => (
              columns.map(({ propertyName }) => propertyName)
            )),
        ]).toContainEqual(["principalId", "operationId", "keyDigest"]);
        expect(audit.indices.map(({ columns }) => (
          columns.map(({ propertyName }) => propertyName)
        ))).toContainEqual(["timestamp", "auditEntryId"]);
        expect(idempotency.indices.map(({ columns }) => (
          columns.map(({ propertyName }) => propertyName)
        ))).toContainEqual(["expiresAt", "claimId"]);
        expect(idempotency.findColumnWithPropertyName("outcome")?.type)
          .toBe(mode.startsWith("MySQL") ? "longtext" : "text");
        if (mode.startsWith("MySQL")) {
          expect(
            idempotency.findColumnWithPropertyName("operationId")?.collation,
          ).toBe("utf8mb4_0900_as_cs");
        }
      } finally {
        await dispose(created.dataSource, created.fixture);
      }
    },
    30_000,
  );

  test.each(modes)(
    "appends immutable audit entries and claims bounded outcomes in %s mode",
    async (mode) => {
      const created = await createFixture(mode);
      try {
        const audit = createTypeOrmSystemAuditRepository(created.dataSource);
        const idempotency = createTypeOrmSystemIdempotencyRepository(
          created.dataSource,
        );
        const activeActor = actor();
        const appended = await audit.append(activeActor, {
          auditEntryId: "system-audit-one",
          action: "system-organization.created",
          target: { type: "organization", id: "organization-new" },
          changeSummary: { state: "ACTIVE" },
        });

        expect(appended).toMatchObject({
          auditEntryId: "system-audit-one",
          actorPrincipalId: "system-admin",
          requestId: "request-system-admin",
          action: "system-organization.created",
          target: { type: "organization", id: "organization-new" },
          changeSummary: { state: "ACTIVE" },
        });
        expect(typeof appended.timestamp).toBe("string");
        expect(await audit.findById("system-audit-one")).toEqual(appended);
        expect(await audit.list({ limit: 50 })).toEqual([appended]);

        const started = await idempotency.claim(
          activeActor,
          claimInput("system-claim-one"),
        );
        expect(started).toEqual({ state: "STARTED", claimId: "system-claim-one" });
        const outcome = Object.freeze({
          category: "CREATED" as const,
          payload: Object.freeze({ organizationId: "organization-new" }),
        });
        await expect(idempotency.complete(activeActor, {
          claimId: "system-claim-one",
          outcome,
        })).resolves.toEqual(outcome);
        await expect(idempotency.claim(
          activeActor,
          claimInput("ignored-on-replay"),
        )).resolves.toEqual({ state: "REPLAY", outcome });
      } finally {
        await dispose(created.dataSource, created.fixture);
      }
    },
    30_000,
  );

  test("scopes keys by actor and case-sensitive operation identifier", async () => {
    const created = await createFixture("SQLite prefix");
    try {
      const repository = createTypeOrmSystemIdempotencyRepository(
        created.dataSource,
      );
      await expect(repository.claim(
        actor(),
        claimInput("claim-upper"),
      )).resolves.toMatchObject({ state: "STARTED" });
      await expect(repository.claim(
        actor(),
        claimInput("claim-lower", {
          operationId: "systemorganization.create",
        }),
      )).resolves.toMatchObject({ state: "STARTED" });
      await expect(repository.claim(
        actor("other-admin"),
        claimInput("claim-other-actor"),
      )).resolves.toMatchObject({ state: "STARTED" });
      await expect(repository.claim(
        actor(),
        claimInput("claim-conflict", {
          requestFingerprint: digest("different-request"),
        }),
      )).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    } finally {
      await dispose(created.dataSource, created.fixture);
    }
  });

  test("uses database expiry and admits only one concurrent claim", async () => {
    const created = await createFixture("SQLite prefix");
    try {
      const repository = createTypeOrmSystemIdempotencyRepository(
        created.dataSource,
      );
      const claims = await Promise.allSettled([
        repository.claim(actor(), claimInput("concurrent-one")),
        repository.claim(actor(), claimInput("concurrent-two")),
      ]);
      expect(claims.filter((result) => (
        result.status === "fulfilled" && result.value.state === "STARTED"
      ))).toHaveLength(1);
      expect(claims.filter((result) => (
        result.status === "rejected"
        && (result.reason as { code?: unknown }).code === "IDEMPOTENCY_IN_PROGRESS"
      ))).toHaveLength(1);

      await created.dataSource.getRepository(
        "ReserbaseSystemIdempotencyRecord",
      ).update(
        { principalId: "system-admin" },
        { expiresAt: new Date("2000-01-01T00:00:00.000Z") },
      );
      await expect(repository.claim(
        actor(),
        claimInput("replacement-after-expiry"),
      )).resolves.toEqual({
        state: "STARTED",
        claimId: "replacement-after-expiry",
      });
    } finally {
      await dispose(created.dataSource, created.fixture);
    }
  });

  test("rejects an unknown actor and an oversized outcome", async () => {
    const created = await createFixture("SQLite prefix");
    try {
      const audit = createTypeOrmSystemAuditRepository(created.dataSource);
      const idempotency = createTypeOrmSystemIdempotencyRepository(
        created.dataSource,
      );
      await expect(audit.append(actor("missing-principal"), {
        auditEntryId: "unknown-actor",
        action: "system-organization.created",
        target: { type: "organization", id: "organization-new" },
        changeSummary: {},
      })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });

      await idempotency.claim(actor(), claimInput("bounded-outcome"));
      await expect(idempotency.complete(actor(), {
        claimId: "bounded-outcome",
        outcome: {
          category: "CREATED",
          payload: "x".repeat(MAX_SYSTEM_OPERATION_OUTCOME_LENGTH + 1),
        },
      })).rejects.toBeInstanceOf(TypeError);
    } finally {
      await dispose(created.dataSource, created.fixture);
    }
  });
});
