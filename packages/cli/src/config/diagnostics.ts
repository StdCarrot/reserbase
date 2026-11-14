import { stat } from "node:fs/promises";

import type { MigrationDiagnosticsConfig } from "@reserbase/server";
import { DataSource, MigrationExecutor } from "typeorm";

async function openDiagnosticConnection(source: DataSource) {
  const options = source.options;
  const readOnlyOptions = {
    entities: [],
    subscribers: [],
    cache: false,
    synchronize: false,
    dropSchema: false,
    migrationsRun: false,
    logging: false as const,
  };
  if (options.type === "better-sqlite3") {
    if (options.database === ":memory:" || !(await stat(options.database)).isFile()) {
      throw new Error("Reserbase database is unavailable.");
    }
    return new DataSource({
      ...options,
      ...readOnlyOptions,
      readonly: true,
      fileMustExist: true,
      enableWAL: false,
      prepareDatabase: undefined,
    });
  }
  if (options.type === "postgres") {
    return new DataSource({ ...options, ...readOnlyOptions, installExtensions: false });
  }
  if (options.type === "mysql") {
    return new DataSource({ ...options, ...readOnlyOptions });
  }
  throw new TypeError("Reserbase diagnostic database driver is unsupported.");
}

async function readMigrationCounts(source: DataSource, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const probe = source.isInitialized ? undefined : await openDiagnosticConnection(source);
  const connection = probe ?? source;
  try {
    signal?.throwIfAborted();
    if (probe !== undefined) await probe.initialize();
    signal?.throwIfAborted();
    const runner = connection.createQueryRunner("master");
    try {
      await runner.query("SELECT 1");
      signal?.throwIfAborted();
      // Unlike showMigrations, getPendingMigrations does not create the ledger.
      const migrations = await new MigrationExecutor(connection, runner).getPendingMigrations();
      signal?.throwIfAborted();
      return { applied: connection.migrations.length - migrations.length, pending: migrations.length };
    } finally {
      await runner.release();
    }
  } finally {
    if (probe?.isInitialized === true) await probe.destroy();
  }
}

export function createInstallationDiagnostics(source: DataSource) {
  const driver = source.options.type;
  if (driver !== "postgres" && driver !== "mysql" && driver !== "better-sqlite3") {
    throw new TypeError("Reserbase diagnostic database driver is unsupported.");
  }
  const migrationDiagnostics: MigrationDiagnosticsConfig = Object.freeze({
    dialect: driver === "better-sqlite3" ? "sqlite" : driver,
    async check(signal: AbortSignal) {
      try {
        return await readMigrationCounts(source, signal);
      } catch {
        throw new Error("Reserbase migration status could not be checked.");
      }
    },
  });
  return Object.freeze({
    migrationDiagnostics,
    readinessProbe: Object.freeze({
      async check(signal?: AbortSignal) {
        let errorCode: string | undefined;
        try {
          const { pending } = await readMigrationCounts(source, signal);
          if (pending > 0) errorCode = "DATABASE_MIGRATIONS_PENDING";
        } catch {
          errorCode = "DATABASE_UNREACHABLE";
        }
        return {
          components: [errorCode === undefined
            ? { name: "database", status: "available" as const }
            : { name: "database", status: "unavailable" as const, errorCode }],
        };
      },
    }),
  });
}
