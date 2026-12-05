import { stat } from "node:fs/promises";

import type { ProbeResult } from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  IncompatibleReserbaseSchemaError,
  inspectReserbaseSchema,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";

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

const namespace = createDatabaseNamespace({ dialect: "sqlite" });

function createReferenceDataSource() {
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const database = process.env.RESERBASE_DATABASE_PATH ?? ":memory:";

  return new DataSource({
    type: "better-sqlite3",
    database,
    fileMustExist: database !== ":memory:",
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
      if (dataSource.options.type === "better-sqlite3" && dataSource.options.database === ":memory:") {
        await dataSource.runMigrations();
      } else {
        const runner = dataSource.createQueryRunner();
        try {
          if ((await inspectReserbaseSchema(runner, namespace)).pending > 0) {
            throw new Error("Apply reference database migrations before starting the application.");
          }
        } finally {
          await runner.release();
        }
      }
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
  | Readonly<{ errorCode: "DATABASE_NOT_INITIALIZED" | "DATABASE_UNREACHABLE" | "DATABASE_SCHEMA_INCOMPATIBLE" }>;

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
        timeout: 500,
        synchronize: false,
        migrationsRun: false,
        dropSchema: false,
      });
      await readOnly.initialize();
    }

    signal?.throwIfAborted();
    const connection = readOnly ?? primary;
    const runner = connection.createQueryRunner();
    try {
      const counts = await inspectReserbaseSchema(runner, namespace);
      signal?.throwIfAborted();
      return databaseLifecycleInProgress() ? { errorCode: "DATABASE_NOT_INITIALIZED" } : counts;
    } finally {
      await runner.release();
    }
  } finally {
    if (readOnly?.isInitialized) await readOnly.destroy();
  }
}

function inspectReferenceDatabase(signal?: AbortSignal): Promise<DatabaseInspection> {
  const inFlight = globalDataSources[databaseInspectionKey];
  if (inFlight !== undefined) return inFlight as Promise<DatabaseInspection>;

  const check = runDatabaseInspection(signal)
    .catch((error): DatabaseInspection => ({
      errorCode: error instanceof IncompatibleReserbaseSchemaError
        ? "DATABASE_SCHEMA_INCOMPATIBLE" : "DATABASE_UNREACHABLE",
    }))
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
