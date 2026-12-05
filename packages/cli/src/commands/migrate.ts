import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, rmdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { createReserbaseMigrations, inspectReserbaseSchema } from "@reserbase/typeorm";
import { MigrationExecutor, type DataSource, type Logger, type QueryRunner } from "typeorm";

import { createInstallationDataSource, type InstallationDatabaseOptions } from "../config/data-source.js";
import { loadConfig } from "../config/load-config.js";
import { missing } from "../files/proposed-change.js";

export interface MigrationReport {
  readonly mode: "preview" | "apply";
  readonly dialect: "postgres" | "mysql" | "sqlite";
  readonly namespaceStrategy: "schema" | "database" | "prefix";
  readonly packageMigrationCount: number;
  readonly appliedMigrationCount?: number;
}

const migrationLogger: Logger = {
  logQuery() {},
  logQueryError() {},
  logQuerySlow() {},
  logSchemaBuild() {},
  logMigration() {},
  log() {},
};

class MigrationLockError extends Error {
  constructor() {
    super("Reserbase migration lock is held. Check the deployment before retrying.");
  }
}

async function loadDatabaseOptions(root: string, configured: string): Promise<InstallationDatabaseOptions> {
  try {
    const project = await realpath(root);
    const path = await realpath(resolve(project, configured));
    const entry = relative(project, path);
    if (entry === ".." || entry.startsWith(`..${sep}`) || isAbsolute(entry) || !(await stat(path)).isFile()) {
      throw new Error();
    }
    const module = await import(pathToFileURL(path).href) as { databaseOptions?: InstallationDatabaseOptions };
    if (module.databaseOptions === undefined) throw new Error();
    return module.databaseOptions;
  } catch {
    throw new Error("Reserbase database adapter could not be loaded.");
  }
}

async function lockSqliteFile(file: string) {
  const parent = dirname(file);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const canonical = join(await realpath(parent), basename(file));
  const existing = await lstat(canonical).catch((error) => {
    if (!missing(error)) throw error;
  });
  if (existing !== undefined && (!existing.isFile() || existing.nlink !== 1)) {
    throw new Error("A SQLite migration requires a regular database file with one path.");
  }
  const lock = canonical + ".migration-lock";
  await mkdir(lock, { mode: 0o700 }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new MigrationLockError();
    throw error;
  });
  return () => rmdir(lock);
}

async function lockNetworkLedger(source: DataSource, runner: QueryRunner) {
  const ledger = source.options.migrationsTableName ?? "migrations";
  if (source.options.type === "postgres") {
    const [{ schema }] = await runner.query("SELECT current_schema() AS schema");
    const key = createHash("sha256").update(JSON.stringify([source.driver.schema ?? schema, ledger])).digest().readBigInt64BE().toString();
    const [{ acquired }] = await runner.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [key]);
    if (acquired !== true) throw new MigrationLockError();
    return () => runner.query("SELECT pg_advisory_unlock($1::bigint)", [key]);
  }
  if (source.options.type === "mysql") {
    const [{ databaseName, caseMode }] = await runner.query(
      "SELECT DATABASE() AS databaseName, @@lower_case_table_names AS caseMode",
    );
    if (typeof databaseName !== "string") throw new Error("A migration database is required.");
    const target = Number(caseMode) === 0 ? [databaseName, ledger] : [databaseName.toLowerCase(), ledger.toLowerCase()];
    const key = createHash("sha256").update(JSON.stringify(target)).digest("hex");
    const [{ acquired }] = await runner.query("SELECT GET_LOCK(?, 0) AS acquired", [key]);
    if (Number(acquired) !== 1) throw new MigrationLockError();
    return () => runner.query("SELECT RELEASE_LOCK(?)", [key]);
  }
}

export async function migrate(
  root: string,
  { apply = false, env = process.env }: Readonly<{ apply?: boolean; env?: NodeJS.ProcessEnv }> = {},
): Promise<MigrationReport> {
  const config = await loadConfig(root);
  const { namespace } = config.database;
  const report = {
    dialect: namespace.dialect,
    namespaceStrategy: namespace.strategy,
    packageMigrationCount: createReserbaseMigrations(namespace).length,
  };
  if (apply !== true) {
    return Object.freeze({ mode: "preview", ...report });
  }
  const supplied = config.adapters.database === undefined
    ? {}
    : await loadDatabaseOptions(root, config.adapters.database);
  const source = createInstallationDataSource(config, supplied, { root, env });
  if (source.options.type === "better-sqlite3" && source.options.database === ":memory:") {
    throw new TypeError("Reserbase installation migrations require a persistent SQLite file.");
  }
  // TypeORM publishes migration errors even when its logging option is false.
  source.setOptions({ logger: migrationLogger });
  let appliedMigrationCount: number;
  let releaseFileLock: (() => Promise<void>) | undefined;
  try {
    if (source.options.type === "better-sqlite3") releaseFileLock = await lockSqliteFile(source.options.database);
    await source.initialize();
    const runner = source.createQueryRunner("master");
    try {
      const releaseLedgerLock = await lockNetworkLedger(source, runner);
      try {
        await inspectReserbaseSchema(runner, namespace);
        const executor = new MigrationExecutor(source, runner);
        executor.transaction = source.options.migrationsTransactionMode ?? "all";
        appliedMigrationCount = (await executor.executePendingMigrations()).length;
      } finally {
        await releaseLedgerLock?.();
      }
    } finally {
      await runner.release();
    }
  } catch (error) {
    if (error instanceof MigrationLockError) throw error;
    throw new Error("Reserbase migrations could not be applied.");
  } finally {
    try {
      if (source.isInitialized) await source.destroy();
    } catch {
      throw new Error("Reserbase migration connection could not be closed.");
    } finally {
      await releaseFileLock?.().catch(() => {
        throw new Error("Reserbase migration lock could not be released.");
      });
    }
  }
  return Object.freeze({ mode: "apply", ...report, appliedMigrationCount });
}
