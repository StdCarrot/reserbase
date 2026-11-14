import { stat } from "node:fs/promises";

import type { ProbeResult } from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import { DataSource, MigrationExecutor } from "typeorm";

const dataSourceKey = Symbol.for(
  "@reserbase/reference-next/data-source/0.0.0",
);
const dataSourceInitializationKey = Symbol.for(
  "@reserbase/reference-next/data-source-initialization/0.0.0",
);
const dataSourceMigrationKey = Symbol.for(
  "@reserbase/reference-next/data-source-migration/0.0.0",
);
const dataSourceDestructionKey = Symbol.for(
  "@reserbase/reference-next/data-source-destruction/0.0.0",
);
const databaseInspectionKey = Symbol.for(
  "@reserbase/reference-next/database-inspection/0.0.0",
);
const globalDataSources = globalThis as typeof globalThis & {
  [key: symbol]: unknown;
};

function createReferenceDataSource() {
  const namespace = createDatabaseNamespace({ dialect: "sqlite" });
  const configuration = createReserbaseDataSourceConfiguration(namespace);

  return new DataSource({
    type: "better-sqlite3",
    database: process.env.RESERBASE_DATABASE_PATH ?? ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: configuration.synchronize,
  });
}

export function getReferenceDataSource(): DataSource {
  const existing = globalDataSources[dataSourceKey];

  if (existing !== undefined) {
    return existing as DataSource;
  }

  const dataSource = createReferenceDataSource();
  globalDataSources[dataSourceKey] = dataSource;
  return dataSource;
}

export function initializeReferenceDataSource(): Promise<DataSource> {
  const dataSource = getReferenceDataSource();
  const destruction = globalDataSources[dataSourceDestructionKey];
  if (destruction !== undefined) {
    return (destruction as Promise<void>).then(
      initializeReferenceDataSource,
    );
  }
  if (
    !dataSource.isInitialized
    && globalDataSources[dataSourceMigrationKey] === dataSource
  ) {
    delete globalDataSources[dataSourceMigrationKey];
  }

  const existing = globalDataSources[dataSourceInitializationKey];
  if (existing !== undefined) {
    return existing as Promise<DataSource>;
  }

  if (
    dataSource.isInitialized
    && globalDataSources[dataSourceMigrationKey] === dataSource
  ) {
    return Promise.resolve(dataSource);
  }

  const initialization = (async () => {
    const initializedHere = !dataSource.isInitialized;

    try {
      if (initializedHere) {
        await dataSource.initialize();
      }
      await dataSource.runMigrations();
      globalDataSources[dataSourceMigrationKey] = dataSource;
      return dataSource;
    } catch (error) {
      delete globalDataSources[dataSourceMigrationKey];
      if (initializedHere && dataSource.isInitialized) {
        await dataSource.destroy();
      }
      throw error;
    }
  })();
  const ownedInitialization = initialization.finally(() => {
    if (globalDataSources[dataSourceInitializationKey] === ownedInitialization) {
      delete globalDataSources[dataSourceInitializationKey];
    }
  });
  globalDataSources[dataSourceInitializationKey] = ownedInitialization;

  return ownedInitialization;
}

export function destroyReferenceDataSource(): Promise<void> {
  const existing = globalDataSources[dataSourceDestructionKey];
  if (existing !== undefined) {
    return existing as Promise<void>;
  }

  const dataSource = getReferenceDataSource();
  const destruction = (async () => {
    const initialization = globalDataSources[dataSourceInitializationKey];
    if (initialization !== undefined) {
      try {
        await initialization as Promise<DataSource>;
      } catch {
        // Initialization owns its rollback; cleanup still clears local state.
      }
    }

    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
    delete globalDataSources[dataSourceMigrationKey];
  })();
  const ownedDestruction = destruction.finally(() => {
    if (globalDataSources[dataSourceDestructionKey] === ownedDestruction) {
      delete globalDataSources[dataSourceDestructionKey];
    }
  });
  globalDataSources[dataSourceDestructionKey] = ownedDestruction;

  return ownedDestruction;
}

function databaseReadiness(errorCode?: string): ProbeResult {
  return {
    components: [errorCode === undefined
      ? { name: "reference-database", status: "available" }
      : { name: "reference-database", status: "unavailable", errorCode }],
  };
}

function databaseLifecycleInProgress() {
  return globalDataSources[dataSourceInitializationKey] !== undefined
    || globalDataSources[dataSourceDestructionKey] !== undefined;
}

type DatabaseInspection =
  | Readonly<{ applied: number; pending: number }>
  | Readonly<{ errorCode: "DATABASE_NOT_INITIALIZED" | "DATABASE_UNREACHABLE" }>;

async function runDatabaseInspection(signal?: AbortSignal): Promise<DatabaseInspection> {
  signal?.throwIfAborted();
  if (databaseLifecycleInProgress()) {
    return { errorCode: "DATABASE_NOT_INITIALIZED" };
  }

  const primary = getReferenceDataSource();
  let readOnly: DataSource | undefined;
  try {
    if (!primary.isInitialized) {
      const options = primary.options;
      if (options.type !== "better-sqlite3" || options.database === ":memory:") {
        return { errorCode: "DATABASE_NOT_INITIALIZED" };
      }
      if (!(await stat(options.database)).isFile()) {
        return { errorCode: "DATABASE_UNREACHABLE" };
      }
      signal?.throwIfAborted();

      // A cold probe opens an existing database without becoming its runtime owner.
      readOnly = new DataSource({
        ...options,
        readonly: true,
        synchronize: false,
        migrationsRun: false,
        dropSchema: false,
      });
      await readOnly.initialize();
    }

    signal?.throwIfAborted();
    const connection = readOnly ?? primary;
    await connection.query("SELECT 1");
    signal?.throwIfAborted();
    const pending = await new MigrationExecutor(connection).getPendingMigrations();
    if (databaseLifecycleInProgress()) {
      return { errorCode: "DATABASE_NOT_INITIALIZED" };
    }
    return {
      applied: connection.migrations.length - pending.length,
      pending: pending.length,
    };
  } finally {
    if (readOnly?.isInitialized) await readOnly.destroy();
  }
}

function inspectReferenceDatabase(signal?: AbortSignal): Promise<DatabaseInspection> {
  const inFlight = globalDataSources[databaseInspectionKey];
  if (inFlight !== undefined) return inFlight as Promise<DatabaseInspection>;

  const check = runDatabaseInspection(signal)
    .catch((): DatabaseInspection => ({ errorCode: "DATABASE_UNREACHABLE" }))
    .finally(() => {
      delete globalDataSources[databaseInspectionKey];
    });
  globalDataSources[databaseInspectionKey] = check;
  return check;
}

export async function checkReferenceDatabaseReadiness(signal?: AbortSignal): Promise<ProbeResult> {
  const result = await inspectReferenceDatabase(signal);
  return databaseReadiness("errorCode" in result ? result.errorCode
    : result.pending > 0 ? "DATABASE_MIGRATIONS_PENDING" : undefined);
}

export async function checkReferenceMigrationCounts(signal?: AbortSignal) {
  const result = await inspectReferenceDatabase(signal);
  if ("errorCode" in result) throw new Error(result.errorCode);
  return result;
}

export const referenceDataSource = getReferenceDataSource();
