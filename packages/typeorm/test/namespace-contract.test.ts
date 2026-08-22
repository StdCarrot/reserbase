import {
  DataSource,
  EntitySchema,
  getMetadataArgsStorage,
  type DataSourceOptions,
  type QueryRunner,
} from "typeorm";
import { describe, expect, expectTypeOf, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createReserbaseEntities,
  createReserbaseMigrations,
  type DatabaseNamespace,
} from "../src/index.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../src/migrations/namespace-guard.js";
import { databaseNamespaceFingerprint } from "../src/namespace-fingerprint.js";

function globalMetadataArrayLengths() {
  return Object.fromEntries(
    Object.entries(getMetadataArgsStorage())
      .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
      .map(([name, values]) => [name, values.length]),
  );
}

async function withMigrationHistory(
  migrationNames: readonly string[],
  assertion: (queryRunner: QueryRunner) => Promise<void>,
) {
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
  });

  await dataSource.initialize();
  try {
    await dataSource.query(
      `CREATE TABLE "migrations" (`
        + `"id" integer PRIMARY KEY AUTOINCREMENT NOT NULL, `
        + `"timestamp" bigint NOT NULL, `
        + `"name" varchar NOT NULL)`,
    );
    for (const [index, name] of migrationNames.entries()) {
      await dataSource.query(
        `INSERT INTO "migrations" ("timestamp", "name") VALUES (?, ?)`,
        [index + 1, name],
      );
    }

    const queryRunner = dataSource.createQueryRunner();
    try {
      await assertion(queryRunner);
    } finally {
      await queryRunner.release();
    }
  } finally {
    await dataSource.destroy();
  }
}

describe("database namespace contract", () => {
  test("keeps the namespace fingerprint helper out of the root API", async () => {
    const publicEntry = await import("../src/index.js");

    expect("databaseNamespaceFingerprint" in publicEntry).toBe(false);
  });

  test("applies a configured PostgreSQL schema to Reserbase entities", () => {
    const namespace = createDatabaseNamespace({
      dialect: "postgres",
      schema: "reservation_core",
    });

    const [proofEntity] = createReserbaseEntities(namespace);

    expect(namespace).toEqual({
      dialect: "postgres",
      strategy: "schema",
      schema: "reservation_core",
    });
    expect(proofEntity?.options).toMatchObject({
      tableName: "compatibility_proof",
      schema: "reservation_core",
    });
    expect(proofEntity?.options.database).toBeUndefined();
  });

  test("applies a configured MySQL database when one is selected", () => {
    const namespace = createDatabaseNamespace({
      dialect: "mysql",
      database: "reservation_core",
    });

    const [proofEntity] = createReserbaseEntities(namespace);

    expect(namespace).toEqual({
      dialect: "mysql",
      strategy: "database",
      database: "reservation_core",
    });
    expect(proofEntity?.options).toMatchObject({
      tableName: "compatibility_proof",
      database: "reservation_core",
    });
    expect(proofEntity?.options.schema).toBeUndefined();
  });

  test("falls back to the rb_ table prefix for MySQL", () => {
    const namespace = createDatabaseNamespace({ dialect: "mysql" });

    const [proofEntity] = createReserbaseEntities(namespace);

    expect(namespace).toEqual({
      dialect: "mysql",
      strategy: "prefix",
      tablePrefix: "rb_",
    });
    expect(proofEntity?.options.tableName).toBe("rb_compatibility_proof");
    expect(proofEntity?.options.database).toBeUndefined();
  });

  test("uses the rb_ table prefix for SQLite", () => {
    const namespace = createDatabaseNamespace({ dialect: "sqlite" });

    const [proofEntity] = createReserbaseEntities(namespace);

    expect(namespace).toEqual({
      dialect: "sqlite",
      strategy: "prefix",
      tablePrefix: "rb_",
    });
    expect(proofEntity?.options.tableName).toBe("rb_compatibility_proof");
    expect(proofEntity?.options.database).toBeUndefined();
    expect(proofEntity?.options.schema).toBeUndefined();
  });

  test("returns immutable namespace and entity collections", () => {
    const config: { dialect: "sqlite"; tablePrefix?: string } = {
      dialect: "sqlite",
      tablePrefix: "local_",
    };

    const namespace = createDatabaseNamespace(config);
    const entities = createReserbaseEntities(namespace);
    config.tablePrefix = "changed_";

    expect(Object.isFrozen(namespace)).toBe(true);
    expect(Object.isFrozen(entities)).toBe(true);
    expect(namespace).toEqual({
      dialect: "sqlite",
      strategy: "prefix",
      tablePrefix: "local_",
    });
    expect(entities[0]?.options.tableName).toBe("local_compatibility_proof");
  });

  test("returns an immutable DataSource configuration with synchronization disabled", () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({ dialect: "sqlite" }),
    );

    expectTypeOf(configuration.synchronize).toEqualTypeOf<false>();
    expectTypeOf(configuration.migrationsTransactionMode).toEqualTypeOf<"all">();
    expect(configuration.synchronize).toBe(false);
    expect(configuration.migrationsTransactionMode).toBe("all");
    expect(Object.isFrozen(configuration)).toBe(true);
    expect(Object.isFrozen(configuration.entities)).toBe(true);
    expect(Object.isFrozen(configuration.migrations)).toBe(true);
  });

  test("passes the public configuration directly to TypeORM", () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({ dialect: "sqlite" }),
    );
    const options = {
      type: "better-sqlite3" as const,
      database: ":memory:",
      ...configuration,
    } satisfies DataSourceOptions;

    const dataSource = new DataSource(options);

    expect(dataSource.options.entities).toBe(configuration.entities);
    expect(dataSource.options.migrations).toBe(configuration.migrations);
  });

  test.each([
    [
      { dialect: "postgres", schema: "reservation_core" },
      "51deeff86739c285596f8df033becc9f80f2cdfa9bcc15a3ac43b44a5acdcc96",
    ],
    [
      { dialect: "mysql", database: "reservation_core" },
      "7943761c1c5760346498094db45092db45b3ce38c02fed897463789343ae214b",
    ],
    [
      { dialect: "mysql" },
      "4af8ed66498d057a46bdb25875e766ff8f8fbe7d33f33c9678bbb469685a0699",
    ],
    [
      { dialect: "sqlite" },
      "3e092a5f7c398831b1730cee184a546e5c49fee3639007e51b15af4d5ca43d06",
    ],
  ] as const)("creates a stable namespace fingerprint for %j", (config, expected) => {
    const namespace = createDatabaseNamespace(config);

    expect(databaseNamespaceFingerprint(namespace)).toBe(expected);
    expect(databaseNamespaceFingerprint(namespace)).toBe(
      databaseNamespaceFingerprint(createDatabaseNamespace(config)),
    );
  });

  test.each([
    ["expected first", ["expected", "conflicting"]],
    ["conflicting first", ["conflicting", "expected"]],
  ] as const)("rejects mixed namespace migration history with %s", async (
    _description,
    rowOrder,
  ) => {
    const expectedMigrationName = compatibilityMigrationName(
      createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "rb_" }),
    );
    const conflictingMigrationName = compatibilityMigrationName(
      createDatabaseNamespace({
        dialect: "sqlite",
        tablePrefix: "changed_",
      }),
    );
    const migrationNames = rowOrder.map((name) => (
      name === "expected" ? expectedMigrationName : conflictingMigrationName
    ));

    await expect(withMigrationHistory(migrationNames, async (queryRunner) => {
      await assertStableDatabaseNamespace(queryRunner, expectedMigrationName);
    })).rejects.toThrow(
      "Database namespace drift detected; changing the configured namespace requires an explicit data migration",
    );
  });

  test("rejects duplicate recognized namespace migration history", async () => {
    const expectedMigrationName = compatibilityMigrationName(
      createDatabaseNamespace({ dialect: "sqlite" }),
    );

    await expect(withMigrationHistory(
      [expectedMigrationName, expectedMigrationName],
      async (queryRunner) => {
        await assertStableDatabaseNamespace(queryRunner, expectedMigrationName);
      },
    )).rejects.toThrow(
      "Database namespace drift detected; changing the configured namespace requires an explicit data migration",
    );
  });

  test("ignores unrelated migration names that resemble the reserved name", async () => {
    const expectedMigrationName = compatibilityMigrationName(
      createDatabaseNamespace({ dialect: "sqlite" }),
    );
    const unrelatedMigrationName =
      "ReserbaseCompatibilityProof_extension_0000000000001";

    await expect(withMigrationHistory(
      [unrelatedMigrationName, expectedMigrationName],
      async (queryRunner) => {
        await assertStableDatabaseNamespace(queryRunner, expectedMigrationName);
      },
    )).resolves.toBeUndefined();
  });

  test.each([
    { dialect: "postgres", schema: "unsafe-name" },
    { dialect: "postgres", schema: "public;drop_schema" },
    { dialect: "mysql", database: "core.database" },
    { dialect: "mysql", tablePrefix: "123_" },
    { dialect: "sqlite", tablePrefix: "rb-/" },
  ] as const)("rejects unsafe SQL identifier input: %j", (config) => {
    expect(() => createDatabaseNamespace(config)).toThrow(
      "Database namespace identifiers must start with a letter or underscore and contain only letters, numbers, and underscores",
    );
  });

  test("rejects ambiguous MySQL namespace configuration", () => {
    expect(() => createDatabaseNamespace({
      dialect: "mysql",
      database: "reservation_core",
      tablePrefix: "rb_",
    })).toThrow("MySQL database and tablePrefix cannot be configured together");
  });

  test("rejects identifiers longer than the dialect permits", () => {
    expect(() => createDatabaseNamespace({
      dialect: "postgres",
      schema: "a".repeat(64),
    })).toThrow("PostgreSQL identifiers must not exceed 63 characters");
  });

  test.each([
    ["entity", createReserbaseEntities],
    ["migration", createReserbaseMigrations],
  ] as const)("rejects a forged namespace before creating %s SQL", (_, factory) => {
    const forgedNamespace = {
      dialect: "postgres",
      strategy: "schema",
      schema: "unsafe-name",
    } as DatabaseNamespace;

    expect(() => factory(forgedNamespace)).toThrow(
      "Database namespace identifiers must start with a letter or underscore and contain only letters, numbers, and underscores",
    );
  });

  test("does not mutate host entity options or TypeORM global metadata", () => {
    const hostEntity = new EntitySchema({
      name: "HostRecord",
      tableName: "host_records",
      columns: {
        id: { type: String, primary: true },
      },
    });
    const hostOptionsBefore = {
      columns: Object.keys(hostEntity.options.columns),
      database: hostEntity.options.database,
      idColumn: { ...hostEntity.options.columns.id },
      name: hostEntity.options.name,
      schema: hostEntity.options.schema,
      tableName: hostEntity.options.tableName,
    };
    const globalMetadataBefore = globalMetadataArrayLengths();

    createReserbaseEntities(
      createDatabaseNamespace({
        dialect: "postgres",
        schema: "reservation_core",
      }),
    );

    expect({
      columns: Object.keys(hostEntity.options.columns),
      database: hostEntity.options.database,
      idColumn: { ...hostEntity.options.columns.id },
      name: hostEntity.options.name,
      schema: hostEntity.options.schema,
      tableName: hostEntity.options.tableName,
    }).toEqual(hostOptionsBefore);
    expect(globalMetadataArrayLengths()).toEqual(globalMetadataBefore);
  });
});
