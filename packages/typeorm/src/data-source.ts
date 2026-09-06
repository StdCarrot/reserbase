import type { EntitySchema } from "typeorm";

import { createReserbaseEntities } from "./entities/index.js";
import { createReserbaseMigrations } from "./migrations/index.js";
import type { MigrationConstructor } from "./migrations/migration-constructor.js";
import type { DatabaseNamespace } from "./namespace.js";

export interface ReserbaseExtensionDataSourceConfiguration {
  readonly extensionEntities?: readonly EntitySchema[];
  readonly extensionMigrations?: readonly MigrationConstructor[];
}

export function createReserbaseDataSourceConfiguration(
  namespace: DatabaseNamespace,
  extensions: ReserbaseExtensionDataSourceConfiguration = {},
) {
  const extensionEntities = extensions.extensionEntities ?? [];
  const extensionMigrations = extensions.extensionMigrations ?? [];
  if (
    !Array.isArray(extensionEntities)
    || !Array.isArray(extensionMigrations)
    || extensionEntities.some((entity) => entity === null || entity === undefined)
    || extensionMigrations.some((migration) => typeof migration !== "function")
    || new Set(extensionEntities).size !== extensionEntities.length
    || new Set(extensionMigrations).size !== extensionMigrations.length
  ) {
    throw new TypeError("Extension DataSource configuration is invalid.");
  }
  const entities = Object.freeze([
    ...createReserbaseEntities(namespace),
    ...extensionEntities,
  ]) as unknown as EntitySchema[];
  const migrations = Object.freeze([
    ...createReserbaseMigrations(namespace),
    ...extensionMigrations,
  ]) as unknown as MigrationConstructor[];
  return Object.freeze({
    entities,
    migrations,
    migrationsTransactionMode: "all" as const,
    synchronize: false as const,
  });
}
