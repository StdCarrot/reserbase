import { createDatabaseFixture } from "@reserbase/testing";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  type DatabaseNamespace,
} from "../src/index.js";
import type { MigrationConstructor } from "../src/migrations/migration-constructor.js";
import { namespaceTableName } from "../src/namespace.js";

type MatrixVariant = "postgres" | "mysql-database" | "mysql-prefix" | "sqlite";

const supported = [
  "postgres",
  "mysql-database",
  "mysql-prefix",
  "sqlite",
] as const;
const requested = process.env.RESERBASE_STAGE5_DIALECT;
if (requested !== undefined && !supported.includes(requested as MatrixVariant)) {
  throw new TypeError(
    "RESERBASE_STAGE5_DIALECT must identify one Stage 5 namespace variant.",
  );
}
const variants: readonly MatrixVariant[] = requested === undefined
  ? supported
  : [requested as MatrixVariant];

function fixtureDialect(variant: MatrixVariant) {
  return variant === "postgres"
    ? "postgres" as const
    : variant === "sqlite" ? "sqlite" as const : "mysql" as const;
}

function namespace(variant: MatrixVariant, namespaceDatabaseName: string) {
  if (variant === "postgres") {
    return createDatabaseNamespace({
      dialect: "postgres",
      schema: "stage_five_payment",
    });
  }
  if (variant === "mysql-database") {
    return createDatabaseNamespace({
      dialect: "mysql",
      database: namespaceDatabaseName,
    });
  }
  if (variant === "mysql-prefix") {
    return createDatabaseNamespace({ dialect: "mysql", tablePrefix: "s5p_" });
  }
  return createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "s5p_" });
}

function migrationsThroughOrdinal(
  migrations: readonly MigrationConstructor[],
  targetOrdinal: string,
) {
  return migrations.filter((Migration) => {
    const name = new Migration().name ?? "";
    return (/_([0-9]{13})$/u.exec(name)?.[1] ?? name) <= targetOrdinal;
  });
}

async function namespacedTableNames(
  dataSource: DataSource,
  databaseNamespace: DatabaseNamespace,
) {
  if (databaseNamespace.dialect === "postgres") {
    const rows = await dataSource.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name",
      [databaseNamespace.schema],
    ) as Array<{ table_name: string }>;
    return rows.map(({ table_name }) => table_name);
  }
  if (databaseNamespace.dialect === "mysql") {
    const database = databaseNamespace.strategy === "database"
      ? databaseNamespace.database
      : dataSource.options.database;
    const rows = await dataSource.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name",
      [database],
    ) as Array<Record<string, unknown>>;
    const prefix = databaseNamespace.strategy === "prefix"
      ? databaseNamespace.tablePrefix
      : "";
    return rows.map((row) => row.table_name ?? row.TABLE_NAME)
      .filter((name): name is string => (
        typeof name === "string" && name.startsWith(prefix)
      ));
  }
  const rows = await dataSource.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ) as Array<{ name: string }>;
  return rows.map(({ name }) => name)
    .filter((name) => name.startsWith(databaseNamespace.tablePrefix));
}

describe("migration 21 payment persistence", () => {
  test.each<MatrixVariant>(variants)(
    "creates and reverses exactly payment and refund intents on %s",
    async (variant) => {
      const fixture = await createDatabaseFixture(fixtureDialect(variant));
      const databaseNamespace = namespace(
        variant,
        fixture.namespaceDatabaseName,
      );
      const configuration = createReserbaseDataSourceConfiguration(
        databaseNamespace,
      );
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...configuration,
          migrations: migrationsThroughOrdinal(
            configuration.migrations,
            "0000000000020",
          ),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        const before = await namespacedTableNames(dataSource, databaseNamespace);
        await dataSource.destroy();

        dataSource = fixture.createDataSource({
          ...configuration,
          migrations: migrationsThroughOrdinal(
            configuration.migrations,
            "0000000000021",
          ),
        });
        await dataSource.initialize();
        await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
        const after = await namespacedTableNames(dataSource, databaseNamespace);
        expect(after.filter((name) => !before.includes(name))).toEqual([
          namespaceTableName(databaseNamespace, "payment_intent"),
          namespaceTableName(databaseNamespace, "refund_intent"),
        ].sort());

        const queryRunner = dataSource.createQueryRunner();
        try {
          const payment = await queryRunner.getTable(
            dataSource.getMetadata("ReserbasePaymentIntent").tablePath,
          );
          const refund = await queryRunner.getTable(
            dataSource.getMetadata("ReserbaseRefundIntent").tablePath,
          );
          expect(payment?.columns.map(({ name }) => name)).toContain(
            "last_provider_sequence",
          );
          expect(payment?.foreignKeys).toHaveLength(2);
          expect((payment?.uniques.length ?? 0) + (payment?.indices.filter(
            ({ isUnique }) => isUnique,
          ).length ?? 0)).toBe(1);
          expect(refund?.columns.map(({ name }) => name)).toContain(
            "last_provider_event_id",
          );
          expect(refund?.foreignKeys).toHaveLength(3);
          expect([
            ...payment?.columns ?? [],
            ...refund?.columns ?? [],
          ].map(({ name }) => name)).not.toEqual(expect.arrayContaining([
            "secret",
            "authorization",
            "card_number",
          ]));
        } finally {
          await queryRunner.release();
        }

        await dataSource.undoLastMigration();
        await expect(namespacedTableNames(dataSource, databaseNamespace))
          .resolves.toEqual(before);
      } finally {
        try {
          if (dataSource?.isInitialized) await dataSource.destroy();
        } finally {
          await fixture.dispose();
        }
      }
    },
    60_000,
  );
});
