import { DataSource, type EntityManager } from "typeorm";
import { expect, test } from "vitest";

import {
  requireActiveTransactionManager,
  runInTransaction,
  runInventoryInTransaction,
  runSqliteImmediateTransaction,
} from "../src/repositories/transaction.js";

test.each([
  { name: "TypeORM transaction", runTransaction: runInTransaction },
  { name: "BEGIN IMMEDIATE", runTransaction: runSqliteImmediateTransaction },
])(
  "preserves SQLite transaction ownership across an unscoped read with $name",
  async ({ runTransaction }) => {
    const dataSource = new DataSource({ type: "better-sqlite3", database: ":memory:" });
    const otherDataSource = new DataSource({ type: "better-sqlite3", database: ":memory:" });
    await dataSource.initialize();
    try {
      let capturedManager: EntityManager | undefined;
      await runTransaction(dataSource, async (manager) => {
        capturedManager = manager;
        expect(await dataSource.query("SELECT 1 AS value")).toEqual([{ value: 1 }]);
        const readManager = manager.queryRunner?.manager;
        expect(readManager).toBeDefined();
        expect(readManager).not.toBe(manager);
        expect(() => requireActiveTransactionManager(dataSource, readManager!)).toThrow(TypeError);
        expect(() => requireActiveTransactionManager(otherDataSource, manager)).toThrow(TypeError);
        expect(requireActiveTransactionManager(dataSource, manager)).toBe(manager);
      });
      expect(capturedManager).toBeDefined();
      expect(() => requireActiveTransactionManager(dataSource, capturedManager!)).toThrow(TypeError);
      await runTransaction(dataSource, async (manager) => {
        expect(() => requireActiveTransactionManager(dataSource, capturedManager!)).toThrow(TypeError);
        expect(requireActiveTransactionManager(dataSource, manager)).toBe(manager);
      });
    } finally {
      await dataSource.destroy();
    }
  },
);

test("starts SQLite inventory writes immediately and retains nested savepoints", async () => {
  const queries: string[] = [];
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    logging: ["query"],
    logger: {
      logQuery(query) { queries.push(query); },
      logQueryError() {},
      logQuerySlow() {},
      logSchemaBuild() {},
      logMigration() {},
      log() {},
    },
  });
  await dataSource.initialize();
  try {
    await dataSource.query("CREATE TABLE inventory_test (quantity INTEGER NOT NULL)");
    await runInventoryInTransaction(dataSource, async (manager) => {
      await expect(manager.transaction(async (nested) => {
        expect(requireActiveTransactionManager(dataSource, nested)).toBe(nested);
        await nested.query("INSERT INTO inventory_test VALUES (1)");
        throw new Error("Roll back candidate.");
      })).rejects.toThrow("Roll back candidate.");
      await manager.query("INSERT INTO inventory_test VALUES (2)");
    });
    expect(queries.filter((query) => query.startsWith("BEGIN"))).toEqual([
      "BEGIN IMMEDIATE",
    ]);
    expect(await dataSource.query("SELECT quantity FROM inventory_test")).toEqual([
      { quantity: 2 },
    ]);
  } finally {
    await dataSource.destroy();
  }
});
