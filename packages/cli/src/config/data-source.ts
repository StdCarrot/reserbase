import { resolve } from "node:path";

import { createReserbaseDataSourceConfiguration } from "@reserbase/typeorm";
import { DataSource, type DataSourceOptions } from "typeorm";

import type { InstallationConfig } from "./load-config.js";

type HostEntity = NonNullable<Extract<DataSourceOptions["entities"], readonly unknown[]>>[number];
type HostMigration = NonNullable<Extract<DataSourceOptions["migrations"], readonly unknown[]>>[number];
type ExtensionOptions = NonNullable<Parameters<typeof createReserbaseDataSourceConfiguration>[1]>;

export interface InstallationDatabaseOptions extends ExtensionOptions {
  readonly entities?: readonly HostEntity[];
  readonly migrations?: readonly HostMigration[];
  readonly migrationsTableName?: string;
  readonly migrationsTransactionMode?: "all" | "each";
}

export interface InstallationDatabaseEnvironment {
  readonly root?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export function createInstallationDataSource(
  config: InstallationConfig,
  supplied: InstallationDatabaseOptions = {},
  { root = process.cwd(), env = process.env }: InstallationDatabaseEnvironment = {},
): DataSource {
  const allowed = [
    "entities", "migrations", "extensionEntities", "extensionMigrations",
    "migrationsTableName", "migrationsTransactionMode",
  ];
  if (
    typeof supplied !== "object" || supplied === null
    || Object.getPrototypeOf(supplied) !== Object.prototype
    || Reflect.ownKeys(supplied).some((key) => (
      typeof key !== "string" || !allowed.includes(key)
      || !("value" in Object.getOwnPropertyDescriptor(supplied, key)!)
    ))
    || (supplied.migrationsTableName !== undefined
      && (typeof supplied.migrationsTableName !== "string"
        || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/u.test(supplied.migrationsTableName)))
    || (supplied.migrationsTransactionMode !== undefined
      && supplied.migrationsTransactionMode !== "all" && supplied.migrationsTransactionMode !== "each")
    || (supplied.entities !== undefined && !Array.isArray(supplied.entities))
    || (supplied.migrations !== undefined && !Array.isArray(supplied.migrations))
  ) {
    throw new TypeError("Reserbase database adapter options are invalid.");
  }
  const { namespace, connectionEnv } = config.database;
  const migrations = createReserbaseDataSourceConfiguration(namespace, supplied);
  const common = {
    ...migrations,
    migrationsTransactionMode: supplied.migrationsTransactionMode ?? migrations.migrationsTransactionMode,
    entities: [
      ...migrations.entities,
      ...(supplied.entities ?? []).map((entity) => typeof entity === "string" ? resolve(root, entity) : entity),
    ],
    migrations: [
      ...migrations.migrations,
      ...(supplied.migrations ?? []).map((migration) => typeof migration === "string" ? resolve(root, migration) : migration),
    ],
    ...(supplied.migrationsTableName === undefined
      ? {}
      : { migrationsTableName: supplied.migrationsTableName }),
    dropSchema: false,
    migrationsRun: false,
    logging: false as const,
  };
  const connection = env[connectionEnv];
  if (typeof connection !== "string" || connection.trim().length === 0) {
    throw new TypeError("Reserbase database connection environment variable is missing.");
  }
  if (namespace.dialect === "sqlite") {
    return openableSource({
      ...common,
      type: "better-sqlite3",
      database: connection === ":memory:" ? connection : resolve(root, connection),
    });
  }
  try {
    const { protocol } = new URL(connection);
    if (namespace.dialect === "postgres"
      ? protocol !== "postgres:" && protocol !== "postgresql:"
      : protocol !== "mysql:") {
      throw new Error();
    }
  } catch {
    throw new TypeError("Reserbase database connection URL is invalid.");
  }
  return namespace.dialect === "postgres"
    ? openableSource({ ...common, type: "postgres", url: connection, installExtensions: false })
    : openableSource({ ...common, type: "mysql", url: connection });
}

function openableSource(options: DataSourceOptions) {
  try {
    return new DataSource(options);
  } catch {
    throw new Error("Reserbase database connection could not be configured.");
  }
}
