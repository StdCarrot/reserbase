import { stat } from "node:fs/promises";
import { createConnection, Socket } from "node:net";

import type { MigrationDiagnosticsConfig } from "@reserbase/server";
import { IncompatibleReserbaseSchemaError, inspectReserbaseSchema } from "@reserbase/typeorm";
import { DataSource } from "typeorm";

import { installationNamespace } from "./data-source.js";

const diagnosticTimeout = 1_500;

async function openDiagnosticConnection(source: DataSource, signal: AbortSignal, trackSocket: (socket: Socket) => Socket) {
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
    if (!(await stat(options.database)).isFile()) {
      throw new Error("Reserbase database is unavailable.");
    }
    return new DataSource({
      ...options,
      ...readOnlyOptions,
      readonly: true,
      fileMustExist: true,
      enableWAL: false,
      timeout: 500,
      prepareDatabase: undefined,
    });
  }
  if (options.type === "postgres") {
    return new DataSource({
      ...options,
      ...readOnlyOptions,
      installExtensions: false,
      poolSize: 1,
      connectTimeoutMS: diagnosticTimeout,
      extra: {
        statement_timeout: diagnosticTimeout,
        query_timeout: diagnosticTimeout,
        stream() {
          signal.throwIfAborted();
          return trackSocket(new Socket());
        },
      },
    });
  }
  if (options.type === "mysql") {
    return new DataSource({
      ...options,
      ...readOnlyOptions,
      poolSize: 1,
      connectTimeout: diagnosticTimeout,
      extra: {
        stream({ config }: { config: { host: string; port: number; socketPath?: string } }) {
          signal.throwIfAborted();
          return trackSocket(createConnection(config.socketPath
            ? { path: config.socketPath } : { host: config.host, port: config.port }));
        },
      },
    });
  }
  throw new TypeError("Reserbase diagnostic database driver is unsupported.");
}

async function readMigrationCounts(source: DataSource, requestSignal?: AbortSignal) {
  const localDeadline = new AbortController();
  const signal = requestSignal === undefined ? localDeadline.signal : AbortSignal.any([requestSignal, localDeadline.signal]);
  const sockets = new Set<Socket>();
  function trackSocket(socket: Socket) {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  }
  const stop = () => {
    for (const socket of sockets) socket.destroy(new Error("Reserbase diagnostic database deadline expired."));
  };
  const timer = setTimeout(() => localDeadline.abort(), diagnosticTimeout);
  timer.unref();
  signal.addEventListener("abort", stop, { once: true });
  let probe: DataSource | undefined;
  try {
    signal.throwIfAborted();
    const inMemory = source.options.type === "better-sqlite3" && source.options.database === ":memory:";
    if (inMemory && !source.isInitialized) throw new Error("Reserbase database is unavailable.");
    probe = inMemory ? undefined : await openDiagnosticConnection(source, signal, trackSocket);
    signal.throwIfAborted();
    if (probe !== undefined) await probe.initialize();
    signal.throwIfAborted();
    const runner = (probe ?? source).createQueryRunner("master");
    try {
      const counts = await inspectReserbaseSchema(runner, installationNamespace(source));
      signal.throwIfAborted();
      return counts;
    } finally {
      await runner.release();
    }
  } finally {
    try {
      if (probe?.isInitialized) await probe.destroy();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      for (const socket of sockets) socket.destroy();
    }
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
        } catch (error) {
          errorCode = error instanceof IncompatibleReserbaseSchemaError
            ? "DATABASE_SCHEMA_INCOMPATIBLE" : "DATABASE_UNREACHABLE";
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
