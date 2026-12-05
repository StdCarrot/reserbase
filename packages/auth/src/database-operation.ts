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

export function runBoundDatabaseTransaction<T>(
  dataSource: DataSource,
  manager: EntityManager | undefined,
  operation: (manager: EntityManager) => Promise<T>,
  isolation?: "REPEATABLE READ" | "SERIALIZABLE",
): Promise<T> {
  if (manager === undefined) return runDatabaseTransaction(dataSource, operation, isolation);
  if (manager.connection !== dataSource || !manager.queryRunner?.isTransactionActive || manager.queryRunner.isReleased) {
    throw new TypeError("Account storage requires an active transaction on its DataSource.");
  }
  return operation(manager);
}
