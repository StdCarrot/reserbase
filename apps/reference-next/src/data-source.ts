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

  if (dataSource.isInitialized) {
    return Promise.resolve(dataSource);
  }

  const existing = globalDataSources[dataSourceInitializationKey];
  if (existing !== undefined) {
    return existing as Promise<DataSource>;
  }

  const initialization = dataSource.initialize().then(() => dataSource);
  const ownedInitialization = initialization.finally(() => {
    if (globalDataSources[dataSourceInitializationKey] === ownedInitialization) {
      delete globalDataSources[dataSourceInitializationKey];
    }
  });
  globalDataSources[dataSourceInitializationKey] = ownedInitialization;

  return ownedInitialization;
}

export const referenceDataSource = getReferenceDataSource();
