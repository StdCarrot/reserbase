import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { createReserbaseMigrations } from "@reserbase/typeorm";
import type { Logger } from "typeorm";

import { createInstallationDataSource, type InstallationDatabaseOptions } from "../config/data-source.js";
import { loadConfig } from "../config/load-config.js";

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
  try {
    await source.initialize();
    const applied = await source.runMigrations();
    appliedMigrationCount = applied.length;
  } catch {
    throw new Error("Reserbase migrations could not be applied.");
  } finally {
    if (source.isInitialized) {
      await source.destroy().catch(() => {
        throw new Error("Reserbase migration connection could not be closed.");
      });
    }
  }
  return Object.freeze({ mode: "apply", ...report, appliedMigrationCount });
}
