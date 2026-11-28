import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createDatabaseNamespace, createReserbaseMigrations } from "@reserbase/typeorm";

import { migrate } from "../src/commands/migrate.js";
import { createInstallationDataSource } from "../src/config/data-source.js";
import { createInstallationDiagnostics } from "../src/config/diagnostics.js";
import { loadConfig } from "../src/config/load-config.js";

const roots: string[] = [];
const env = { BOOKING_DB_FILE: "booking.sqlite" };
const packageMigrations = createReserbaseMigrations(createDatabaseNamespace({
  dialect: "sqlite", tablePrefix: "booking_",
})).length;

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true })));
});

async function fixture(adapterSource: string) {
  const root = await mkdtemp(join(tmpdir(), "reserbase-cli-migrate-"));
  roots.push(root);
  await writeFile(join(root, "reserbase.config.json"), JSON.stringify({
    version: 1,
    mounts: {
      apiPath: "/api/booking/v1",
      administrationPath: "/admin/calendar",
      caldavPath: "/calendar/dav",
    },
    database: {
      namespace: { dialect: "sqlite", tablePrefix: "booking_" },
      connectionEnv: "BOOKING_DB_FILE",
    },
    adapters: { server: "./reserbase.server.js", database: "./host-database.mjs" },
  }));
  await writeFile(join(root, "host-database.mjs"), adapterSource);
  return root;
}

test("previews without importing adapters or creating a database", async () => {
  const root = await fixture('throw new Error("private-runtime-must-not-execute");');
  await expect(migrate(root, { env })).resolves.toMatchObject({
    mode: "preview", dialect: "sqlite", namespaceStrategy: "prefix",
    packageMigrationCount: packageMigrations,
  });
  await expect(access(join(root, env.BOOKING_DB_FILE))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(migrate(root, { apply: true, env }))
    .rejects.toThrow("Reserbase database adapter could not be loaded.");
});

test("applies shipped, extension, and host migrations in one ledger and reruns idempotently", async () => {
  const root = await fixture(`
    class Extension1900000000000 {
      async up(runner) {
        await runner.query("CREATE TABLE extensions (id INTEGER PRIMARY KEY)");
        await runner.query("INSERT INTO extensions (id) SELECT 1 FROM booking_outbox_record LIMIT 0");
      }
      async down() { throw new Error("forward only"); }
    }
    class Host1900000000001 {
      async up(runner) {
        await runner.query("CREATE TABLE host_record (id INTEGER PRIMARY KEY)");
        await runner.query("INSERT INTO extensions (id) VALUES (1)");
      }
      async down() { throw new Error("forward only"); }
    }
    export const databaseOptions = {
      migrations: [Host1900000000001],
      extensionMigrations: [Extension1900000000000],
      migrationsTableName: "host_history",
    };
  `);
  await expect(migrate(root, { apply: true, env })).resolves.toMatchObject({
    mode: "apply", packageMigrationCount: packageMigrations, appliedMigrationCount: packageMigrations + 2,
  });
  await expect(migrate(root, { apply: true, env })).resolves.toMatchObject({
    mode: "apply", packageMigrationCount: packageMigrations, appliedMigrationCount: 0,
  });
  const dataSource = createInstallationDataSource(await loadConfig(root), {}, { root, env });
  await dataSource.initialize();
  try {
    const ledger = await dataSource.query("SELECT name FROM host_history ORDER BY id");
    expect(ledger.map(({ name }: { name: string }) => name).slice(-2)).toEqual([
      "Extension1900000000000",
      "Host1900000000001",
    ]);
    await expect(dataSource.query("SELECT id FROM extensions")).resolves.toEqual([{ id: 1 }]);
  } finally {
    await dataSource.destroy();
  }
});

test("rejects in-memory SQLite before applying installation migrations", async () => {
  const root = await fixture("export const databaseOptions = {};");
  await expect(migrate(root, { apply: true, env: { BOOKING_DB_FILE: ":memory:" } }))
    .rejects.toThrow("Reserbase installation migrations require a persistent SQLite file.");
});

test("accepts a reviewed transaction mode for host migrations", async () => {
  const root = await fixture(`
    class Host1900000000000 {
      transaction = false;
      async up(runner) { await runner.query("CREATE TABLE host_record (id INTEGER PRIMARY KEY)"); }
      async down() { throw new Error("forward only"); }
    }
    export const databaseOptions = { migrations: [Host1900000000000], migrationsTransactionMode: "each" };
  `);
  await expect(migrate(root, { apply: true, env })).resolves.toMatchObject({
    appliedMigrationCount: packageMigrations + 1,
  });
  await expect(migrate(root, { apply: true, env })).resolves.toMatchObject({ appliedMigrationCount: 0 });
});

test("rejects a destructive adapter option before opening its database", async () => {
  const root = await fixture("export const databaseOptions = { synchronize: true };");
  await expect(migrate(root, { apply: true, env }))
    .rejects.toThrow("Reserbase database adapter options are invalid.");
  await expect(access(join(root, env.BOOKING_DB_FILE))).rejects.toMatchObject({ code: "ENOENT" });
});

test("resolves host migration files relative to the selected application", async () => {
  const root = await fixture('export const databaseOptions = { migrations: ["./migrations/*.mjs"] };');
  await mkdir(join(root, "migrations"));
  await writeFile(join(root, "migrations", "host-record.mjs"), `
    export class Host1900000000000 {
      async up(runner) { await runner.query("CREATE TABLE host_record (id INTEGER PRIMARY KEY)"); }
      async down() { throw new Error("forward only"); }
    }
  `);
  await expect(migrate(root, { apply: true, env })).resolves.toMatchObject({
    appliedMigrationCount: packageMigrations + 1,
  });
});

test("omits migration failure details from both the error and TypeORM logs", async () => {
  const root = await fixture(`
    class Host1900000000000 {
      async up() { throw new Error("private-migration-detail"); }
      async down() { throw new Error("forward only"); }
    }
    export const databaseOptions = { migrations: [Host1900000000000] };
  `);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(migrate(root, { apply: true, env }))
      .rejects.toThrow("Reserbase migrations could not be applied.");
    expect(JSON.stringify([...log.mock.calls, ...error.mock.calls])).not.toContain("private-migration-detail");
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

test("refuses namespace drift in the existing migration ledger", async () => {
  const root = await fixture("export const databaseOptions = {};");
  await migrate(root, { apply: true, env });
  const configurationPath = join(root, "reserbase.config.json");
  const configuration = JSON.parse(await readFile(configurationPath, "utf8"));
  configuration.database.namespace.tablePrefix = "replacement_";
  await writeFile(configurationPath, JSON.stringify(configuration));
  await expect(migrate(root, { apply: true, env }))
    .rejects.toThrow("Reserbase migrations could not be applied.");
  const dataSource = createInstallationDataSource(await loadConfig(root), {}, { root, env });
  await dataSource.initialize();
  try {
    await expect(dataSource.query(
      "SELECT name FROM sqlite_master WHERE name LIKE 'replacement_%'",
    )).resolves.toEqual([]);
    await expect(dataSource.query("SELECT COUNT(*) AS count FROM migrations"))
      .resolves.toEqual([{ count: packageMigrations }]);
  } finally {
    await dataSource.destroy();
  }
});

test("readiness and migration diagnostics check a cold SQLite database without creating it", async () => {
  const root = await fixture("export const databaseOptions = {};");
  const source = createInstallationDataSource(await loadConfig(root), {}, { root, env });
  const { readinessProbe, migrationDiagnostics } = createInstallationDiagnostics(source);
  const path = join(root, env.BOOKING_DB_FILE);
  await expect(readinessProbe.check()).resolves.toEqual({
    components: [{ name: "database", status: "unavailable", errorCode: "DATABASE_UNREACHABLE" }],
  });
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });

  await writeFile(path, "");
  await expect(migrationDiagnostics.check(new AbortController().signal)).resolves
    .toEqual({ applied: 0, pending: packageMigrations });
  await expect(readinessProbe.check()).resolves.toEqual({
    components: [{ name: "database", status: "unavailable", errorCode: "DATABASE_MIGRATIONS_PENDING" }],
  });
  expect(await readFile(path)).toHaveLength(0);
  expect(source.isInitialized).toBe(false);

  await migrate(root, { apply: true, env });
  await expect(migrationDiagnostics.check(new AbortController().signal)).resolves
    .toEqual({ applied: packageMigrations, pending: 0 });
  await expect(readinessProbe.check()).resolves.toEqual({
    components: [{ name: "database", status: "available" }],
  });
  expect(source.isInitialized).toBe(false);
});
