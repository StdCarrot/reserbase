import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { DataSource, MigrationExecutor, type DataSourceOptions } from "typeorm";
import { prepareReferenceDatabase } from "./support/prepare-reference-database.js";

const probeToken = randomBytes(32).toString("base64url");

let directory: string;
let databasePath: string;
let dataSources: typeof import("../src/data-source.js");
let routes: typeof import("../app/api/reserbase/[[...path]]/route.js");

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "reserbase-probes-"));
  databasePath = join(directory, "database.sqlite");
  vi.stubEnv("RESERBASE_DATABASE_PATH", databasePath);
  vi.stubEnv("RESERBASE_CREDENTIAL_PROTECTION_KEY", randomBytes(32).toString("base64url"));
  vi.stubEnv("RESERBASE_OPERATIONAL_PROBE_TOKEN", probeToken);
  dataSources = await import("../src/data-source.js");
  routes = await import("../app/api/reserbase/[[...path]]/route.js");
});

afterEach(async () => {
  await dataSources.destroyReferenceDataSource();
  await rm(databasePath, { force: true });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { force: true, recursive: true });
});

const readiness = "/api/reserbase/readiness";
const liveness = "/api/reserbase/liveness";
const migrationStatus = "/api/reserbase/health/migrations";

function probeRequest(path: string, method = "GET") {
  return new Request(`https://example.test${path}`, {
    method,
    headers: { authorization: `Bearer ${probeToken}` },
  });
}

test("reports aggregate migrations and SQLite's single-node limit without initializing the primary", async () => {
  const observer = new DataSource({ ...dataSources.referenceDataSource.options, fileMustExist: false } as DataSourceOptions);
  await observer.initialize();
  try {
    const pending = await routes.GET(probeRequest(migrationStatus));
    expect(pending.status).toBe(503);
    await expect(pending.json()).resolves.toEqual({
      status: "pending",
      dialect: "sqlite",
      applied: 0,
      pending: observer.migrations.length,
      warnings: ["SQLITE_SINGLE_NODE_ONLY"],
    });
    expect(await observer.query("SELECT name FROM sqlite_master")).toEqual([]);

    await observer.runMigrations();
    const current = await routes.GET(probeRequest("/api/reserbase/v1/migrations"));
    expect(current.status).toBe(200);
    expect(current.headers.get("cache-control")).toBe("no-store");
    await expect(current.json()).resolves.toEqual({
      status: "current",
      dialect: "sqlite",
      applied: observer.migrations.length,
      pending: 0,
      warnings: ["SQLITE_SINGLE_NODE_ONLY"],
    });
    expect(dataSources.referenceDataSource.isInitialized).toBe(false);
  } finally {
    await observer.destroy();
  }
});

test("liveness reports process availability without opening the database", async () => {
  const response = await routes.GET(new Request(`https://example.test${liveness}`));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-reserbase-reference-composition")).toBeTruthy();
  await expect(response.json()).resolves.toEqual({
    components: [{ name: "process", status: "available" }],
  });
  expect(dataSources.referenceDataSource.isInitialized).toBe(false);
  await expect(stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
});

test("anonymous detailed probes leave a cold database untouched", async () => {
  for (const path of ["/api/reserbase/health", readiness, migrationStatus]) {
    const response = await routes.GET(new Request(`https://example.test${path}`));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(dataSources.referenceDataSource.isInitialized).toBe(false);
  await expect(stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
});

test("readiness checks an already migrated database on a cold application instance", async () => {
  const migrated = new DataSource({ ...dataSources.referenceDataSource.options, fileMustExist: false } as DataSourceOptions);
  await migrated.initialize();
  try {
    await migrated.runMigrations();
  } finally {
    await migrated.destroy();
  }

  const responses = await Promise.all([
    routes.GET(probeRequest(readiness)),
    routes.HEAD(probeRequest("/api/reserbase/health/ready", "HEAD")),
  ]);
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
  }
  await expect(responses[0]!.json()).resolves.toEqual({
    components: [{ name: "reference-database", status: "available" }],
  });
  await expect(responses[1]!.text()).resolves.toBe("");
  expect(dataSources.referenceDataSource.isInitialized).toBe(false);
});

test("readiness does not create a missing database or migration ledger", async () => {
  expect((await routes.GET(probeRequest(readiness))).status).toBe(503);
  const head = await routes.HEAD(probeRequest(readiness, "HEAD"));
  expect(head.status).toBe(503);
  expect(head.headers.get("cache-control")).toBe("no-store");
  await expect(head.text()).resolves.toBe("");
  await expect(stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
  const failedMigrations = await routes.GET(probeRequest(migrationStatus));
  expect(failedMigrations.status).toBe(503);
  await expect(failedMigrations.json()).resolves.toEqual({
    status: "unavailable",
    dialect: "sqlite",
    warnings: ["SQLITE_SINGLE_NODE_ONLY"],
    errorCode: "MIGRATION_CHECK_FAILED",
  });
  const migrationHead = await routes.HEAD(probeRequest(migrationStatus, "HEAD"));
  expect(migrationHead.status).toBe(503);
  await expect(migrationHead.text()).resolves.toBe("");
  await expect(stat(databasePath)).rejects.toMatchObject({ code: "ENOENT" });

  const unmigrated = new DataSource({ ...dataSources.referenceDataSource.options, fileMustExist: false } as DataSourceOptions);
  await unmigrated.initialize();
  try {
    const response = await routes.GET(probeRequest(readiness));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      components: [{
        name: "reference-database",
        status: "unavailable",
        errorCode: "DATABASE_MIGRATIONS_PENDING",
      }],
    });
    expect(await unmigrated.query("SELECT name FROM sqlite_master")).toEqual([]);
    await expect(dataSources.initializeReferenceDataSource()).rejects.toThrow("Apply reference database migrations");
    expect(dataSources.referenceDataSource.isInitialized).toBe(false);
    expect(await unmigrated.query("SELECT name FROM sqlite_master")).toEqual([]);
  } finally {
    await unmigrated.destroy();
  }
});

test("readiness detects a pending migration until its ledger entry is restored", async () => {
  await prepareReferenceDatabase(databasePath);
  const dataSource = await dataSources.initializeReferenceDataSource();
  const migrations = new MigrationExecutor(dataSource);
  const [lastMigration] = await migrations.getExecutedMigrations();
  expect(lastMigration).toBeDefined();
  await migrations.deleteMigration(lastMigration!);

  const response = await routes.GET(probeRequest(readiness));
  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toEqual({
    components: [{
      name: "reference-database",
      status: "unavailable",
      errorCode: "DATABASE_MIGRATIONS_PENDING",
    }],
  });
  expect(await migrations.getPendingMigrations()).toHaveLength(1);

  await migrations.insertMigration(lastMigration!);
  expect((await routes.GET(probeRequest(readiness))).status).toBe(200);
});

test("readiness recovers when the initialized database can answer queries again", async () => {
  await prepareReferenceDatabase(databasePath);
  const dataSource = await dataSources.initializeReferenceDataSource();
  await dataSource.driver.disconnect();
  try {
    expect(dataSource.isInitialized).toBe(true);
    await expect(dataSource.query("SELECT 1")).rejects.toThrow();
    const response = await routes.GET(probeRequest(readiness));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      components: [{
        name: "reference-database",
        status: "unavailable",
        errorCode: "DATABASE_UNREACHABLE",
      }],
    });
    const live = await routes.HEAD(new Request("https://example.test/api/reserbase/health/live", { method: "HEAD" }));
    expect(live.status).toBe(200);
    await expect(live.text()).resolves.toBe("");
  } finally {
    await dataSource.driver.connect();
  }

  expect((await routes.GET(probeRequest(readiness))).status).toBe(200);
});
