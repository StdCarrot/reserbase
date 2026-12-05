import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";

import { createPublicMountPaths, type PublicMountPaths } from "@reserbase/server";
import {
  createDatabaseNamespace,
  createReserbaseEntities,
  type DatabaseNamespace,
} from "@reserbase/typeorm";

export const installationConfigFile = "reserbase.config.json";
const maxConfigBytes = 32 * 1024;
const invalidConfig = "Reserbase installation configuration is invalid.";

export interface InstallationConfig {
  readonly version: 1;
  readonly mounts: PublicMountPaths;
  readonly database: Readonly<{
    namespace: DatabaseNamespace;
    connectionEnv: string;
    mysqlTls?: Readonly<{ caEnv?: string }>;
  }>;
  readonly adapters: Readonly<{ server: string; database?: string }>;
  readonly requiredEnv: readonly string[];
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (
    typeof value !== "object"
    || value === null
    || Object.getPrototypeOf(value) !== Object.prototype
    || Reflect.ownKeys(value).some((key) => typeof key !== "string" || !keys.includes(key))
  ) {
    throw new TypeError(invalidConfig);
  }
  return value as Record<string, unknown>;
}

function environmentName(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z_][A-Z0-9_]{0,127}$/u.test(value)) {
    throw new TypeError(invalidConfig);
  }
  return value;
}

function adapterPath(value: unknown): string {
  if (
    typeof value !== "string"
    || value.length > 256
    || !/^\.\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:js|mjs|cjs|ts|mts|cts)$/u.test(value)
    || value.slice(2).split("/").some((part) => part === "." || part === "..")
  ) {
    throw new TypeError(invalidConfig);
  }
  return value;
}

function optionalIdentifier(value: unknown): string | undefined {
  if (value === undefined) return value;
  if (typeof value !== "string" || value.length > 64) throw new TypeError(invalidConfig);
  return value;
}

function resolveNamespace(input: unknown): DatabaseNamespace {
  const value = record(input, ["dialect", "schema", "database", "tablePrefix"]);
  switch (value.dialect) {
    case "postgres":
      record(value, ["dialect", "schema"]);
      return createDatabaseNamespace({ dialect: "postgres", schema: optionalIdentifier(value.schema) });
    case "mysql": {
      record(value, ["dialect", "database", "tablePrefix"]);
      const namespace = createDatabaseNamespace({
        dialect: "mysql",
        database: optionalIdentifier(value.database),
        tablePrefix: optionalIdentifier(value.tablePrefix),
      });
      if (namespace.strategy === "prefix") {
        createReserbaseEntities(namespace);
      }
      return namespace;
    }
    case "sqlite":
      record(value, ["dialect", "tablePrefix"]);
      return createDatabaseNamespace({ dialect: "sqlite", tablePrefix: optionalIdentifier(value.tablePrefix) });
    default:
      throw new TypeError(invalidConfig);
  }
}

export function resolveInstallationConfig(input: unknown): InstallationConfig {
  try {
    const value = record(input, ["version", "mounts", "database", "adapters", "requiredEnv"]);
    if (value.version !== 1) throw new TypeError(invalidConfig);
    const mounts = record(value.mounts, ["apiPath", "administrationPath", "caldavPath"]);
    const database = record(value.database, ["namespace", "connectionEnv", "mysqlTls"]);
    const namespace = resolveNamespace(database.namespace);
    const mysqlTls = database.mysqlTls === undefined ? undefined : record(database.mysqlTls, ["caEnv"]);
    if (mysqlTls !== undefined && namespace.dialect !== "mysql") throw new TypeError(invalidConfig);
    const adapters = record(value.adapters, ["server", "database"]);
    const requiredEnv = value.requiredEnv === undefined ? [] : value.requiredEnv;
    if (
      !Array.isArray(requiredEnv)
      || requiredEnv.length > 32
      || Object.values(mounts).some((path) => typeof path !== "string" || path.length > 256)
    ) {
      throw new TypeError(invalidConfig);
    }
    return Object.freeze({
      version: 1,
      mounts: createPublicMountPaths(mounts),
      database: Object.freeze({
        namespace,
        connectionEnv: environmentName(database.connectionEnv),
        ...(mysqlTls === undefined ? {} : {
          mysqlTls: Object.freeze(mysqlTls.caEnv === undefined ? {} : { caEnv: environmentName(mysqlTls.caEnv) }),
        }),
      }),
      adapters: Object.freeze({
        server: adapterPath(adapters.server),
        ...(adapters.database === undefined ? {} : { database: adapterPath(adapters.database) }),
      }),
      requiredEnv: Object.freeze([...new Set(requiredEnv.map(environmentName))]),
    });
  } catch {
    throw new TypeError(invalidConfig);
  }
}

export async function loadConfig(root: string): Promise<InstallationConfig> {
  let raw: string;
  try {
    const file = await open(
      resolve(root, installationConfigFile),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > maxConfigBytes) throw new Error();
      const buffer = Buffer.alloc(maxConfigBytes + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const read = await file.read(buffer, bytes, buffer.length - bytes, bytes);
        if (read.bytesRead === 0) break;
        bytes += read.bytesRead;
      }
      if (bytes > maxConfigBytes) throw new Error();
      raw = buffer.toString("utf8", 0, bytes);
    } finally {
      await file.close();
    }
  } catch {
    throw new Error("Reserbase installation configuration could not be read.");
  }
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new TypeError(invalidConfig);
  }
  return resolveInstallationConfig(config);
}
