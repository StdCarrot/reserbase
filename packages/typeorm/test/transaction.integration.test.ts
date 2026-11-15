import { DataSource, type EntityManager } from "typeorm";
import { expect, test } from "vitest";

import {
  requireActiveTransactionManager,
  runInTransaction,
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
