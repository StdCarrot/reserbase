import type { DataSource, EntityManager } from "typeorm";

import { startInventoryLockMeasurement } from "../diagnostics.js";

type TransactionIsolation =
  | "READ COMMITTED"
  | "REPEATABLE READ"
  | "SERIALIZABLE";

const sqliteTransactionTails = new WeakMap<DataSource, Promise<void>>();

export function requireActiveTransactionManager(
  dataSource: DataSource,
  manager: EntityManager,
): EntityManager {
  const queryRunner = manager.queryRunner;
  if (
    manager.connection !== dataSource
    || queryRunner === undefined
    || queryRunner.manager !== manager
    || queryRunner.isReleased
    || !queryRunner.isTransactionActive
  ) {
    throw new TypeError(
      "The EntityManager must belong to an active transaction on the supplied DataSource.",
    );
  }
  return manager;
}

export function runDatabaseOperation<T>(
  dataSource: DataSource,
  operation: () => Promise<T>,
): Promise<T> {
  if (dataSource.options.type !== "better-sqlite3") {
    return operation();
  }

  const previous = sqliteTransactionTails.get(dataSource) ?? Promise.resolve();
  const current = previous.then(operation);
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  sqliteTransactionTails.set(dataSource, tail);

  return current.finally(() => {
    if (sqliteTransactionTails.get(dataSource) === tail) {
      sqliteTransactionTails.delete(dataSource);
    }
  });
}

export function runInTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
  isolation?: TransactionIsolation,
): Promise<T> {
  return runDatabaseOperation(dataSource, () => isolation === undefined
    ? dataSource.transaction(operation)
    : dataSource.transaction(isolation, operation));
}

export function runInventoryInTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  const finish = dataSource.options.type === "better-sqlite3"
    ? startInventoryLockMeasurement(dataSource)
    : undefined;
  if (finish === undefined) return runInTransaction(dataSource, operation);
  return runInTransaction(dataSource, (manager) => {
    finish();
    return operation(manager);
  });
}

export function runSqliteImmediateTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  if (dataSource.options.type !== "better-sqlite3") {
    throw new TypeError("BEGIN IMMEDIATE is available only for SQLite.");
  }
  const finish = startInventoryLockMeasurement(dataSource);
  return runDatabaseOperation(dataSource, async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      try {
        await queryRunner.query("BEGIN IMMEDIATE");
      } finally {
        finish?.();
      }
      const result = await operation(queryRunner.manager);
      await queryRunner.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await queryRunner.query("ROLLBACK");
      } catch {
        // Preserve the operation error when rollback is no longer possible.
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  });
}
