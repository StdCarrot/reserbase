import { createReserbaseEntities } from "./entities/index.js";
import { createReserbaseMigrations } from "./migrations/index.js";
import type { DatabaseNamespace } from "./namespace.js";

export function createReserbaseDataSourceConfiguration(
  namespace: DatabaseNamespace,
) {
  return Object.freeze({
    entities: createReserbaseEntities(namespace),
    migrations: createReserbaseMigrations(namespace),
    migrationsTransactionMode: "all" as const,
    synchronize: false as const,
  });
}
