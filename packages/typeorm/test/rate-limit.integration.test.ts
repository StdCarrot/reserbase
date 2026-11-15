import { createDatabaseFixture } from "@reserbase/testing";
import { DataSource } from "typeorm";
import { expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmRateLimitRepository,
} from "../src/index.js";
import { createMysqlRateLimitsMigration } from "../src/migrations/mysql/0000000000012-rate-limits.js";

test("serializes concurrent SQLite rate-limit writes", async () => {
  const dataSource = new DataSource({
    ...createReserbaseDataSourceConfiguration(createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "rate_limit_test_",
    })),
    type: "better-sqlite3",
    database: ":memory:",
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    const rateLimit = createTypeOrmRateLimitRepository(dataSource);
    const input = { bucketKey: "a".repeat(64), limit: 3, windowSeconds: 60 };
    const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => rateLimit.consume(input)));
    const fulfilled = outcomes.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value] : []);
    expect(fulfilled).toHaveLength(5);
    expect(fulfilled.filter(({ allowed }) => allowed).map(({ remaining }) => remaining).sort()).toEqual([0, 1, 2]);
    expect(fulfilled.filter(({ allowed }) => !allowed)).toHaveLength(2);
    expect(new Set(fulfilled.map(({ resetAt }) => resetAt)).size).toBe(1);
  } finally {
    await dataSource.destroy();
  }
});

test.runIf(process.env.RESERBASE_MYSQL_PORT !== undefined)(
  "serializes requests competing to initialize a fresh MySQL rate-limit bucket",
  async () => {
    const fixture = await createDatabaseFixture("mysql");
    const namespace = createDatabaseNamespace({ dialect: "mysql", tablePrefix: "rate_limit_test_" });
    if (namespace.dialect !== "mysql") throw new TypeError("The test requires the MySQL namespace.");
    const dataSource = fixture.createDataSource({
      ...createReserbaseDataSourceConfiguration(namespace),
      migrations: [createMysqlRateLimitsMigration(namespace)],
    });
    try {
      await dataSource.initialize();
      await dataSource.runMigrations();
      const rateLimit = createTypeOrmRateLimitRepository(dataSource);
      for (let trial = 0; trial < 8; trial += 1) {
        const input = { bucketKey: trial.toString(16).padStart(64, "0"), limit: 3, windowSeconds: 60 };
        const outcomes = await Promise.allSettled(Array.from({ length: 4 }, () => rateLimit.consume(input)));
        const results = outcomes.map((outcome) => {
          if (outcome.status === "rejected") throw outcome.reason;
          return outcome.value;
        });
        expect(results.filter(({ allowed }) => allowed).map(({ remaining }) => remaining).sort()).toEqual([0, 1, 2]);
        expect(results.filter(({ allowed }) => !allowed)).toHaveLength(1);
        expect(new Set(results.map(({ resetAt }) => resetAt)).size).toBe(1);
        const subsequent = await Promise.all(Array.from({ length: 2 }, () => rateLimit.consume(input)));
        expect(subsequent).toEqual([results.find(({ allowed }) => !allowed), results.find(({ allowed }) => !allowed)]);
      }
      const independent = await Promise.all(["a", "b", "c"].map((digit) => rateLimit.consume({
        bucketKey: digit.repeat(64), limit: 2, windowSeconds: 30,
      })));
      expect(independent.every(({ allowed, remaining }) => allowed && remaining === 1)).toBe(true);
    } finally {
      if (dataSource.isInitialized) await dataSource.destroy();
      await fixture.dispose();
    }
  },
  60_000,
);
