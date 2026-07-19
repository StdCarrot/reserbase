import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseFixture,
  type DatabaseFixtureDialect,
} from "../../testing/src/index.js";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  type DatabaseNamespace,
} from "../src/index.js";
import { compatibilityProofBaseTableName } from "../src/entities/compatibility-proof.js";
import { namespaceTableName } from "../src/namespace.js";

type MatrixDialect = "postgres" | "mysql-database" | "mysql-prefix" | "sqlite";
type NamespaceVariant = "applied" | "changed";

async function proofTableExists(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const tableName = namespaceTableName(
    namespace,
    compatibilityProofBaseTableName,
  );

  if (namespace.dialect === "postgres") {
    const rows = (await dataSource.query(
      `SELECT EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = $2
      ) AS "exists"`,
      [namespace.schema, tableName],
    )) as Array<{ exists: boolean }>;

    return rows[0]?.exists === true;
  }

  if (namespace.dialect === "mysql") {
    const database = namespace.strategy === "database"
      ? namespace.database
      : dataSource.options.database;
    const rows = (await dataSource.query(
      `SELECT COUNT(*) AS table_count
       FROM information_schema.tables
       WHERE table_schema = ? AND table_name = ?`,
      [database, tableName],
    )) as Array<{ table_count: number | string }>;

    return Number(rows[0]?.table_count) === 1;
  }

  const rows = (await dataSource.query(
    `SELECT COUNT(*) AS table_count
     FROM sqlite_master
     WHERE type = 'table' AND name = ?`,
    [tableName],
  )) as Array<{ table_count: number }>;

  return rows[0]?.table_count === 1;
}

async function postgresSchemaExists(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  if (namespace.dialect !== "postgres") {
    return undefined;
  }

  const rows = (await dataSource.query(
    `SELECT EXISTS (
      SELECT 1
      FROM information_schema.schemata
      WHERE schema_name = $1
    ) AS "exists"`,
    [namespace.schema],
  )) as Array<{ exists: boolean }>;

  return rows[0]?.exists === true;
}

function matrixNamespace(
  dialect: MatrixDialect,
  namespaceDatabaseName: string,
  variant: NamespaceVariant,
) {
  if (dialect === "postgres") {
    return createDatabaseNamespace({
      dialect: "postgres",
      schema: variant === "applied" ? "reservation_core" : "changed_core",
    });
  }

  if (dialect === "mysql-database") {
    return createDatabaseNamespace({
      dialect: "mysql",
      database: variant === "applied"
        ? namespaceDatabaseName
        : "changed_core",
    });
  }

  if (dialect === "mysql-prefix") {
    return createDatabaseNamespace({
      dialect: "mysql",
      tablePrefix: variant === "applied" ? "rb_" : "changed_",
    });
  }

  return createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: variant === "applied" ? "rb_" : "changed_",
  });
}

function fixtureDialect(dialect: MatrixDialect): DatabaseFixtureDialect {
  return dialect === "postgres"
    ? "postgres"
    : dialect === "sqlite"
      ? "sqlite"
      : "mysql";
}

function expectedMigrationCount(dialect: MatrixDialect) {
  return dialect === "sqlite" ? 2 : 1;
}

async function namespaceMigrationNames(dataSource: DataSource) {
  const tableName = dataSource.options.migrationsTableName ?? "migrations";
  const rows = await dataSource
    .createQueryBuilder()
    .select("migration.name", "name")
    .from(tableName, "migration")
    .getRawMany<{ name: string }>();

  return rows.map(({ name }) => name);
}

async function mysqlDatabaseExists(dataSource: DataSource, database: string) {
  const rows = (await dataSource.query(
    `SELECT COUNT(*) AS database_count
     FROM information_schema.schemata
     WHERE schema_name = ?`,
    [database],
  )) as Array<{ database_count: number | string }>;

  return Number(rows[0]?.database_count) === 1;
}

describe("empty-database migration matrix", () => {
  test.each<MatrixDialect>([
    "postgres",
    "mysql-database",
    "mysql-prefix",
    "sqlite",
  ])("applies, reads, and reverts the %s proof", async (dialect) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    let dataSource: DataSource | undefined;

    try {
      const namespace = matrixNamespace(
        dialect,
        fixture.namespaceDatabaseName,
        "applied",
      );
      const configuration = createReserbaseDataSourceConfiguration(namespace);

      expect(Object.isFrozen(configuration)).toBe(true);
      expect(Object.isFrozen(configuration.entities)).toBe(true);
      expect(Object.isFrozen(configuration.migrations)).toBe(true);

      dataSource = fixture.createDataSource(configuration);

      expect(dataSource.options.synchronize).toBe(false);
      await dataSource.initialize();
      expect(await proofTableExists(dataSource, namespace)).toBe(false);
      expect(await postgresSchemaExists(dataSource, namespace)).not.toBe(true);

      const applied = await dataSource.runMigrations();

      expect(applied).toHaveLength(expectedMigrationCount(dialect));
      expect(await proofTableExists(dataSource, namespace)).toBe(true);
      expect(await postgresSchemaExists(dataSource, namespace)).not.toBe(false);

      const proofEntity = configuration.entities[0];
      const repository = dataSource.getRepository(proofEntity);
      await repository.insert({ id: "proof-row", value: dialect });

      await expect(repository.findOneByOrFail({ id: "proof-row" })).resolves
        .toMatchObject({ value: dialect });

      for (let index = 0; index < applied.length; index += 1) {
        await dataSource.undoLastMigration();
      }

      expect(await proofTableExists(dataSource, namespace)).toBe(false);
      expect(await postgresSchemaExists(dataSource, namespace)).not.toBe(true);
    } finally {
      try {
        if (dataSource?.isInitialized) {
          await dataSource.destroy();
        }
      } finally {
        await fixture.dispose();
      }
    }
  }, 30_000);

  test.each<MatrixDialect>([
    "postgres",
    "mysql-database",
    "mysql-prefix",
    "sqlite",
  ])("rejects %s namespace drift without creating the changed namespace", async (dialect) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const appliedNamespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const changedNamespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "changed",
    );
    const appliedConfiguration = createReserbaseDataSourceConfiguration(
      appliedNamespace,
    );
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource(appliedConfiguration);
      await dataSource.initialize();
      await dataSource.runMigrations();
      await dataSource.getRepository(appliedConfiguration.entities[0]).insert({
        id: "preserved-row",
        value: dialect,
      });
      await dataSource.destroy();

      const changedConfiguration = createReserbaseDataSourceConfiguration(
        changedNamespace,
      );
      dataSource = fixture.createDataSource(changedConfiguration);
      await dataSource.initialize();

      expect(await namespaceMigrationNames(dataSource)).toHaveLength(
        expectedMigrationCount(dialect),
      );
      if (
        dialect === "mysql-database"
        && changedNamespace.strategy === "database"
      ) {
        expect(dataSource.options.database).toBe(fixture.databaseName);
        expect(changedNamespace.database).not.toBe(fixture.databaseName);
        expect(await mysqlDatabaseExists(
          dataSource,
          changedNamespace.database,
        )).toBe(false);
      }

      await expect(dataSource.runMigrations()).rejects.toThrow(
        "Database namespace drift detected; changing the configured namespace requires an explicit data migration",
      );
      expect(await proofTableExists(dataSource, changedNamespace)).toBe(false);
      expect(await proofTableExists(dataSource, appliedNamespace)).toBe(true);
      if (
        dialect === "mysql-database"
        && changedNamespace.strategy === "database"
      ) {
        expect(await mysqlDatabaseExists(
          dataSource,
          changedNamespace.database,
        )).toBe(false);
      }
      await dataSource.destroy();

      dataSource = fixture.createDataSource(appliedConfiguration);
      await dataSource.initialize();

      await expect(dataSource.runMigrations()).resolves.toEqual([]);
      await expect(
        dataSource
          .getRepository(appliedConfiguration.entities[0])
          .findOneByOrFail({ id: "preserved-row" }),
      ).resolves.toMatchObject({ value: dialect });
      expect(await namespaceMigrationNames(dataSource)).toHaveLength(
        expectedMigrationCount(dialect),
      );

      for (
        let index = 0;
        index < expectedMigrationCount(dialect);
        index += 1
      ) {
        await dataSource.undoLastMigration();
      }

      expect(await proofTableExists(dataSource, appliedNamespace)).toBe(false);
      expect(await namespaceMigrationNames(dataSource)).toEqual([]);
    } finally {
      try {
        if (dataSource?.isInitialized) {
          await dataSource.destroy();
        }
      } finally {
        await fixture.dispose();
      }
    }
  }, 30_000);
});
