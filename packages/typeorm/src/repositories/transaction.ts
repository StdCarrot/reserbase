import { runExclusiveOperation } from "@reserbase/core";
import type { DataSource, EntityManager, QueryRunner } from "typeorm";

import { startInventoryLockMeasurement } from "../diagnostics.js";

type TransactionIsolation =
  | "READ COMMITTED"
  | "REPEATABLE READ"
  | "SERIALIZABLE";

const sqliteTransactionOwners = new WeakMap<QueryRunner, EntityManager>();

export function repositoryTransactionAccess(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
) {
  return {
    read<T>(operation: (manager: EntityManager) => Promise<T>): Promise<T> {
      return suppliedManager === undefined
        ? runDatabaseOperation(dataSource, () => operation(dataSource.manager))
        : operation(requireActiveTransactionManager(dataSource, suppliedManager));
    },
    write<T>(
      operation: (manager: EntityManager) => Promise<T>,
      isolation?: TransactionIsolation,
    ): Promise<T> {
      return suppliedManager === undefined
        ? runInTransaction(dataSource, operation, isolation)
        : operation(requireActiveTransactionManager(dataSource, suppliedManager));
    },
  };
}

export function requireActiveTransactionManager(
  dataSource: DataSource,
  manager: EntityManager,
): EntityManager {
  const queryRunner = manager.queryRunner;
  const owner = queryRunner === undefined ? undefined : sqliteTransactionOwners.get(queryRunner);
  if (
    manager.connection !== dataSource
    || queryRunner === undefined
    || (owner ?? queryRunner.manager) !== manager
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

  return runExclusiveOperation(dataSource, operation);
}

export function runInTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
  isolation?: TransactionIsolation,
): Promise<T> {
  const run = dataSource.options.type === "better-sqlite3"
    ? (manager: EntityManager) => withSqliteTransactionOwner(manager, operation)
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
  return dataSource.options.type === "better-sqlite3"
    ? runSqliteImmediateTransaction(dataSource, operation)
    : runInTransaction(dataSource, operation);
}

async function withSqliteTransactionOwner<T>(
  manager: EntityManager,
  operation: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  // A standalone SQLite read can reset the shared runner's manager.
  const queryRunner = manager.queryRunner;
  if (queryRunner === undefined) {
    throw new TypeError("The SQLite transaction manager must have a query runner.");
  }
  sqliteTransactionOwners.set(queryRunner, manager);
  try {
    return await operation(manager);
  } finally {
    sqliteTransactionOwners.delete(queryRunner);
  }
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
    const query = queryRunner.query;
    let acquiredWriteLock = false;
    // Preserve TypeORM's transaction state and nested savepoints while
    // acquiring the SQLite write lock before the first transactional read.
    queryRunner.query = (async (sql: string, ...arguments_: unknown[]) => {
      if (sql !== "BEGIN TRANSACTION") {
        return Reflect.apply(query, queryRunner, [sql, ...arguments_]);
      }
      queryRunner.query = query;
      try {
        const result = await Reflect.apply(query, queryRunner, ["BEGIN IMMEDIATE", ...arguments_]);
        acquiredWriteLock = true;
        return result;
      } catch (error) {
        // TypeORM marks the transaction active before BEGIN reaches SQLite.
        Reflect.set(queryRunner, "isTransactionActive", false);
        throw error;
      } finally {
        finish?.();
      }
    }) as QueryRunner["query"];
    try {
      return await manager.transaction((activeManager) => {
        if (!acquiredWriteLock) {
          throw new TypeError("SQLite transaction did not start with BEGIN IMMEDIATE.");
        }
        return withSqliteTransactionOwner(activeManager, operation);
      });
    } finally {
      queryRunner.query = query;
      await queryRunner.release();
    }
  });
}
