import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { resolve } from "node:path";

import { createReserbaseDataSourceConfiguration, type DatabaseNamespace } from "@reserbase/typeorm";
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

const installationNamespaces = new WeakMap<DataSource, DatabaseNamespace>();

export function installationNamespace(source: DataSource) {
  const namespace = installationNamespaces.get(source);
  if (namespace === undefined) throw new TypeError("Expected an installation database connection.");
  return namespace;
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
    return openableSource(namespace, {
      ...common,
      type: "better-sqlite3",
      database: connection === ":memory:" ? connection : resolve(root, connection),
    });
  }
  let endpoint: URL;
  try {
    endpoint = new URL(connection);
    const { protocol } = endpoint;
    if (namespace.dialect === "postgres"
      ? protocol !== "postgres:" && protocol !== "postgresql:"
      : protocol !== "mysql:") {
      throw new Error();
    }
  } catch {
    throw new TypeError("Reserbase database connection URL is invalid.");
  }
  if (namespace.dialect === "postgres") {
    return openableSource(namespace, { ...common, type: "postgres", url: connection, installExtensions: false });
  }
  const mysqlTls = config.database.mysqlTls;
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname.toLowerCase());
  const ssl = mysqlTls !== undefined || !loopback ? verifiedMysqlTls(endpoint, mysqlTls?.caEnv, env) : undefined;
  if (endpoint.hostname.startsWith("[")) {
    // TypeORM's MySQL URL parser splits the host and port at the first colon.
    let credentials: { username: string; password: string; database?: string };
    try {
      credentials = {
        username: decodeURIComponent(endpoint.username),
        password: decodeURIComponent(endpoint.password),
        database: decodeURIComponent(endpoint.pathname.slice(1)) || undefined,
      };
    } catch {
      throw new TypeError("Reserbase database connection URL is invalid.");
    }
    return openableSource(namespace, {
      ...common, type: "mysql", ssl,
      host: endpoint.hostname.slice(1, -1),
      port: endpoint.port === "" ? undefined : Number(endpoint.port),
      ...credentials,
    });
  }
  return openableSource(namespace, { ...common, type: "mysql", url: connection, ssl });
}

function verifiedMysqlTls(endpoint: URL, caEnv: string | undefined, env: NodeJS.ProcessEnv) {
  // mysql2 verifies the peer name using the configured DNS host.
  if (!/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/iu.test(endpoint.hostname) || isIP(endpoint.hostname)) {
    throw new TypeError("Verified MySQL TLS requires a DNS hostname.");
  }
  const ca = caEnv === undefined ? undefined : env[caEnv];
  if (caEnv !== undefined) {
    try {
      if (!ca || ca.length > 128 * 1024) throw new Error();
      const blocks = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu) ?? [];
      if (!blocks.length || blocks.join("").replace(/\s/gu, "") !== ca.replace(/\s/gu, "")) throw new Error();
      for (const block of blocks) new X509Certificate(block);
    } catch {
      throw new TypeError("MySQL TLS certificate authority is missing or invalid.");
    }
  }
  return { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2", ...(ca === undefined ? {} : { ca }) };
}

function openableSource(namespace: DatabaseNamespace, options: DataSourceOptions) {
  try {
    const source = new DataSource(options);
    installationNamespaces.set(source, namespace);
    return source;
  } catch {
    throw new Error("Reserbase database connection could not be configured.");
  }
}
