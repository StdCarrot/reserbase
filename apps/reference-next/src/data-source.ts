import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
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

export const referenceDataSource = getReferenceDataSource();
