import type { DataSource, EntityManager, QueryRunner } from "typeorm";

import { startInventoryLockMeasurement } from "../diagnostics.js";

type TransactionIsolation =
  | "READ COMMITTED"
  | "REPEATABLE READ"
  | "SERIALIZABLE";

const sqliteTransactionTails = new WeakMap<DataSource, Promise<void>>();
const sqliteTransactionOwners = new WeakMap<QueryRunner, {
  manager: EntityManager;
  immediate: boolean;
}>();

export function requireActiveTransactionManager(
  dataSource: DataSource,
  manager: EntityManager,
): EntityManager {
  const queryRunner = manager.queryRunner;
  const owner = queryRunner === undefined ? undefined : sqliteTransactionOwners.get(queryRunner);
  if (
    manager.connection !== dataSource
    || queryRunner === undefined
    || (owner?.manager ?? queryRunner.manager) !== manager
    || queryRunner.isReleased
    || (!queryRunner.isTransactionActive && owner?.immediate !== true)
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
  const run = dataSource.options.type === "better-sqlite3"
    ? async (manager: EntityManager) => {
      // BetterSqlite3 shares a query runner and resets its manager on every
      // standalone read. The transaction callback retains its original owner.
      const queryRunner = manager.queryRunner;
      if (queryRunner === undefined) {
        throw new TypeError("The SQLite transaction manager must have a query runner.");
      }
      const owner = { manager, immediate: false };
      sqliteTransactionOwners.set(queryRunner, owner);
      try {
        return await operation(manager);
      } finally {
        if (sqliteTransactionOwners.get(queryRunner) === owner) {
          sqliteTransactionOwners.delete(queryRunner);
        }
      }
    }
    : operation;
  return runDatabaseOperation(dataSource, () => isolation === undefined
    ? dataSource.transaction(run)
    : dataSource.transaction(isolation, run));
}

export function runInventoryInTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  if (dataSource.options.type === "mysql") {
    // A pre-lock source read must not pin the snapshot used by the final
    // capacity decision after the transaction acquires its inventory guards.
    return runInTransaction(dataSource, operation, "READ COMMITTED");
  }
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
    const manager = queryRunner.manager;
    const owner = { manager, immediate: true };
    await queryRunner.connect();
    try {
      try {
        await queryRunner.query("BEGIN IMMEDIATE");
        sqliteTransactionOwners.set(queryRunner, owner);
      } finally {
        finish?.();
      }
      const result = await operation(manager);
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
      if (sqliteTransactionOwners.get(queryRunner) === owner) {
        sqliteTransactionOwners.delete(queryRunner);
      }
      await queryRunner.release();
    }
  });
}
