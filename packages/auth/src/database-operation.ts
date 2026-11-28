import { runExclusiveOperation } from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

export function runDatabaseOperation<T>(
  dataSource: DataSource,
  operation: () => Promise<T>,
): Promise<T> {
  return dataSource.options.type === "better-sqlite3"
    ? runExclusiveOperation(dataSource, operation)
    : operation();
}

export function runDatabaseTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
  isolation?: "REPEATABLE READ" | "SERIALIZABLE",
): Promise<T> {
  return runDatabaseOperation(dataSource, () => isolation === undefined
    ? dataSource.transaction(operation)
    : dataSource.transaction(isolation, operation));
}
