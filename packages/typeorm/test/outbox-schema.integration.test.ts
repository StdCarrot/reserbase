import { createDatabaseFixture } from "@reserbase/testing";
import type { DataSource, EntityMetadata, Table } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOutboxRepository,
  type DatabaseNamespace,
} from "../src/index.js";
import { tenancySchemaObjectName } from "../src/entities/tenancy-schema.js";
import type { MigrationConstructor } from "../src/migrations/migration-constructor.js";
import {
  OCCURRENCE_MATERIALIZATION_V1_LOCAL_DATE_INDEX,
  OCCURRENCE_TEMPLATE_V1_MATERIALIZE_INDEX,
  OUTBOX_RECORD_V1_CLAIM_INDEX,
} from "../src/migrations/outbox-schema-v1.js";
import { namespaceTableName } from "../src/namespace.js";

type MatrixVariant =
  | "postgres"
  | "mysql-database"
  | "mysql-prefix"
  | "sqlite";

const allMatrixVariants: readonly MatrixVariant[] = [
  "postgres",
  "mysql-database",
  "mysql-prefix",
  "sqlite",
];
const requestedMatrixVariant = process.env.RESERBASE_STAGE5_DIALECT;
if (
  requestedMatrixVariant !== undefined
  && !allMatrixVariants.includes(requestedMatrixVariant as MatrixVariant)
) {
  throw new TypeError("RESERBASE_STAGE5_DIALECT must identify one Stage 5 namespace variant.");
}
const matrixVariants = requestedMatrixVariant === undefined
  ? allMatrixVariants
  : [requestedMatrixVariant as MatrixVariant];

const stageFiveBaseTableNames = [
  "outbox_record",
  "outbox_attempt",
  "occurrence_template",
  "occurrence_template_materialization",
] as const;

function fixtureDialect(variant: MatrixVariant) {
  return variant === "postgres"
    ? "postgres" as const
    : variant === "sqlite" ? "sqlite" as const : "mysql" as const;
}

function namespace(
  variant: MatrixVariant,
  namespaceDatabaseName: string,
): DatabaseNamespace {
  if (variant === "postgres") {
    return createDatabaseNamespace({ dialect: "postgres", schema: "stage_five" });
  }
  if (variant === "mysql-database") {
    return createDatabaseNamespace({
      dialect: "mysql",
      database: namespaceDatabaseName,
    });
  }
  if (variant === "mysql-prefix") {
    return createDatabaseNamespace({ dialect: "mysql", tablePrefix: "s5_" });
  }
  return createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "s5_" });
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
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 ORDER BY table_name`,
      [databaseNamespace.schema],
    ) as Array<{ table_name: string }>;
    return rows.map(({ table_name }) => table_name);
  }
  if (databaseNamespace.dialect === "mysql") {
    const database = databaseNamespace.strategy === "database"
      ? databaseNamespace.database
      : dataSource.options.database;
    const rows = await dataSource.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = ? ORDER BY table_name`,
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
    `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
  ) as Array<{ name: string }>;
  return rows.map(({ name }) => name)
    .filter((name) => name.startsWith(databaseNamespace.tablePrefix));
}

function expectedNames(databaseNamespace: DatabaseNamespace) {
  const names = (tokens: readonly string[]) => tokens.map((token) => (
    tenancySchemaObjectName(databaseNamespace, token)
  )).sort();
  return {
    checks: names([
      "ck_outbox_scope",
      "ck_outbox_state",
      "ck_outbox_schema_version",
      "ck_outbox_attempts",
      "ck_outbox_lifecycle",
      "ck_outbox_attempt_number",
      "ck_outbox_attempt_outcome",
      "ck_outbox_attempt_classification",
      "ck_outbox_attempt_result",
      "ck_occ_template_lifecycle",
      "ck_occ_template_capacity",
      "ck_occ_template_revision",
      "ck_occ_template_duration",
      "ck_occ_template_interval",
      "ck_occ_template_finite_capacity",
    ]),
    foreignKeys: names([
      "fk_outbox_org",
      "fk_outbox_attempt_event",
      "fk_occ_template_org",
      "fk_occ_template_offering",
      "fk_occ_template_scope",
      "fk_occ_material_template",
      "fk_occ_material_occurrence",
    ]),
    indices: names([
      "ix_outbox_claim",
      "ix_occ_template_materialize",
      "ix_occ_material_local_date",
    ]),
    primaryKeys: names([
      "pk_outbox",
      "pk_outbox_attempt",
      "pk_occ_template",
      "pk_occ_material",
    ]),
    uniques: names(["uq_occ_material_occurrence"]),
  } as const;
}

function metadataObjects(metadata: readonly EntityMetadata[]) {
  return {
    checks: metadata.flatMap(({ checks }) => checks.map(({ name }) => name)).sort(),
    foreignKeys: metadata.flatMap(({ foreignKeys }) => foreignKeys.map(({ name }) => name)).sort(),
    indices: metadata.flatMap(({ indices }) => indices
      .filter(({ isUnique }) => !isUnique)
      .map(({ name }) => name)).sort(),
    primaryKeys: [...new Set(metadata.flatMap(({ primaryColumns }) => (
      primaryColumns.map(({ primaryKeyConstraintName }) => primaryKeyConstraintName)
    )))].filter((name): name is string => name !== undefined).sort(),
    uniques: [...new Set(metadata.flatMap(({ indices, uniques }) => [
      ...uniques.map(({ name }) => name),
      ...indices.filter(({ isUnique }) => isUnique).map(({ name }) => name),
    ]))].sort(),
  };
}

function tableObjects(tables: readonly Table[]) {
  return {
    checks: tables.flatMap(({ checks }) => checks.map(({ name }) => name)).sort(),
    foreignKeys: tables.flatMap(({ foreignKeys }) => foreignKeys.map(({ name }) => name)).sort(),
    indices: tables.flatMap(({ indices }) => indices
      .filter(({ isUnique }) => !isUnique)
      .map(({ name }) => name)).sort(),
    primaryKeys: [...new Set(tables.flatMap(({ primaryColumns }) => (
      primaryColumns.map(({ primaryKeyConstraintName }) => primaryKeyConstraintName)
    )))].filter((name): name is string => name !== undefined).sort(),
    uniques: [...new Set(tables.flatMap(({ indices, uniques }) => [
      ...uniques.map(({ name }) => name),
      ...indices.filter(({ isUnique }) => isUnique).map(({ name }) => name),
    ]))].sort(),
  };
}

function sortNamedColumnSets<T extends Readonly<{ name: string }>>(
  values: readonly T[],
) {
  return [...values].sort((left, right) => left.name.localeCompare(right.name));
}

function expectedColumnSets(databaseNamespace: DatabaseNamespace) {
  const name = (token: string) => tenancySchemaObjectName(
    databaseNamespace,
    token,
  );
  return {
    foreignKeys: sortNamedColumnSets([
      { name: name("fk_outbox_org"), columns: ["organization_id"], referencedColumns: ["organization_id"] },
      { name: name("fk_outbox_attempt_event"), columns: ["event_id"], referencedColumns: ["event_id"] },
      { name: name("fk_occ_template_org"), columns: ["organization_id"], referencedColumns: ["organization_id"] },
      { name: name("fk_occ_template_offering"), columns: ["organization_id", "service_offering_id"], referencedColumns: ["organization_id", "service_offering_id"] },
      { name: name("fk_occ_template_scope"), columns: ["organization_id", "scope_node_id"], referencedColumns: ["organization_id", "scope_node_id"] },
      { name: name("fk_occ_material_template"), columns: ["organization_id", "occurrence_template_id", "revision"], referencedColumns: ["organization_id", "occurrence_template_id", "revision"] },
      { name: name("fk_occ_material_occurrence"), columns: ["organization_id", "occurrence_id"], referencedColumns: ["organization_id", "occurrence_id"] },
    ]),
    indices: sortNamedColumnSets([
      { name: name("ix_outbox_claim"), columns: OUTBOX_RECORD_V1_CLAIM_INDEX.map(([, databaseName]) => databaseName) },
      { name: name("ix_occ_template_materialize"), columns: OCCURRENCE_TEMPLATE_V1_MATERIALIZE_INDEX.map(([, databaseName]) => databaseName) },
      { name: name("ix_occ_material_local_date"), columns: OCCURRENCE_MATERIALIZATION_V1_LOCAL_DATE_INDEX.map(([, databaseName]) => databaseName) },
    ]),
    primaryKeys: sortNamedColumnSets([
      { name: name("pk_outbox"), columns: ["event_id"] },
      { name: name("pk_outbox_attempt"), columns: ["event_id", "attempt_number"] },
      { name: name("pk_occ_template"), columns: ["organization_id", "occurrence_template_id", "revision"] },
      { name: name("pk_occ_material"), columns: ["organization_id", "occurrence_template_id", "revision", "recurrence_identity"] },
    ]),
    uniques: sortNamedColumnSets([
      { name: name("uq_occ_material_occurrence"), columns: ["organization_id", "occurrence_id"] },
    ]),
  };
}

function unorderedDatabaseColumnSets(
  value: ReturnType<typeof expectedColumnSets>,
) {
  const columns = <T extends Readonly<{
    name: string;
    columns: readonly string[];
    referencedColumns?: readonly string[];
  }>>(items: readonly T[]) => items.map((item) => ({
    ...item,
    columns: [...item.columns].sort(),
    ...(item.referencedColumns === undefined
      ? {}
      : { referencedColumns: [...item.referencedColumns].sort() }),
  }));
  return {
    foreignKeys: columns(value.foreignKeys),
    indices: columns(value.indices),
    primaryKeys: columns(value.primaryKeys),
    uniques: columns(value.uniques),
  };
}

function metadataColumnSets(metadata: readonly EntityMetadata[]) {
  return {
    foreignKeys: sortNamedColumnSets(metadata.flatMap(({ foreignKeys }) => (
      foreignKeys.map((foreignKey) => ({
        name: foreignKey.name!,
        columns: foreignKey.columns.map(({ databaseName }) => databaseName),
        referencedColumns: foreignKey.referencedColumns.map(({ databaseName }) => databaseName),
      }))
    ))),
    indices: sortNamedColumnSets(metadata.flatMap(({ indices }) => (
      indices.filter(({ isUnique }) => !isUnique).map((index) => ({
        name: index.name!,
        columns: index.columns.map(({ databaseName }) => databaseName),
      }))
    ))),
    primaryKeys: sortNamedColumnSets(metadata.map(({ primaryColumns }) => ({
      name: primaryColumns[0]!.primaryKeyConstraintName!,
      columns: primaryColumns.map(({ databaseName }) => databaseName),
    }))),
    uniques: sortNamedColumnSets(metadata.flatMap(({ indices, uniques }) => (
      [
        ...uniques.map((unique) => ({
          name: unique.name!,
          columns: unique.columns.map(({ databaseName }) => databaseName),
        })),
        ...indices.filter(({ isUnique }) => isUnique).map((index) => ({
          name: index.name!,
          columns: index.columns.map(({ databaseName }) => databaseName),
        })),
      ]
    ))),
  };
}

function tableColumnSets(
  tables: readonly Table[],
  expectedPrimaryKeys: ReturnType<typeof expectedColumnSets>["primaryKeys"],
) {
  const primaryNameByColumns = new Map(expectedPrimaryKeys.map((primary) => (
    [[...primary.columns].sort().join("\0"), primary.name]
  )));
  return {
    foreignKeys: sortNamedColumnSets(tables.flatMap(({ foreignKeys }) => (
      foreignKeys.map((foreignKey) => ({
        name: foreignKey.name!,
        columns: foreignKey.columnNames,
        referencedColumns: foreignKey.referencedColumnNames,
      }))
    ))),
    indices: sortNamedColumnSets(tables.flatMap(({ indices }) => indices
      .filter(({ isUnique }) => !isUnique)
      .map((index) => ({ name: index.name!, columns: index.columnNames })))),
    primaryKeys: sortNamedColumnSets(tables.map(({ primaryColumns }) => {
      const columns = primaryColumns.map(({ name }) => name);
      return {
        name: primaryNameByColumns.get([...columns].sort().join("\0"))!,
        columns,
      };
    })),
    uniques: sortNamedColumnSets(tables.flatMap(({ indices, uniques }) => (
      [
        ...uniques.map((unique) => ({
          name: unique.name!,
          columns: unique.columnNames,
        })),
        ...indices.filter(({ isUnique }) => isUnique).map((index) => ({
          name: index.name!,
          columns: index.columnNames,
        })),
      ]
    ))),
  };
}

function normalizeCheckExpression(value: string) {
  let normalized = value.replaceAll(/["`\s]/gu, "").toLowerCase();
  const hasRedundantOuterParentheses = () => {
    if (!normalized.startsWith("(") || !normalized.endsWith(")")) return false;
    let depth = 0;
    for (let index = 0; index < normalized.length; index += 1) {
      if (normalized[index] === "(") depth += 1;
      if (normalized[index] === ")") depth -= 1;
      if (depth === 0 && index < normalized.length - 1) return false;
    }
    return depth === 0;
  };
  while (hasRedundantOuterParentheses()) normalized = normalized.slice(1, -1);
  return normalized;
}

function qualifiedTableName(
  databaseNamespace: DatabaseNamespace,
  baseTableName: string,
) {
  const delimiter = databaseNamespace.dialect === "mysql" ? "`" : "\"";
  const quote = (value: string) => (
    delimiter + value.replaceAll(delimiter, delimiter + delimiter) + delimiter
  );
  const physicalName = quote(namespaceTableName(
    databaseNamespace,
    baseTableName,
  ));
  if (databaseNamespace.strategy === "schema") {
    return `${quote(databaseNamespace.schema)}.${physicalName}`;
  }
  if (databaseNamespace.strategy === "database") {
    return `${quote(databaseNamespace.database)}.${physicalName}`;
  }
  return physicalName;
}

function parameterizedSql(
  databaseNamespace: DatabaseNamespace,
  source: string,
) {
  if (databaseNamespace.dialect !== "postgres") return source;
  let parameter = 0;
  return source.replaceAll("?", () => `$${parameter += 1}`);
}

async function databasePrimaryKeyNames(
  dataSource: DataSource,
  databaseNamespace: DatabaseNamespace,
  tableNames: readonly string[],
) {
  if (databaseNamespace.dialect === "postgres") {
    const rows = await dataSource.query(
      `SELECT constraint_name FROM information_schema.table_constraints
       WHERE table_schema = $1 AND table_name = ANY($2::text[])
       AND constraint_type = 'PRIMARY KEY' ORDER BY constraint_name`,
      [databaseNamespace.schema, tableNames],
    ) as Array<{ constraint_name: string }>;
    return rows.map(({ constraint_name }) => constraint_name);
  }
  if (databaseNamespace.dialect === "mysql") {
    const database = databaseNamespace.strategy === "database"
      ? databaseNamespace.database
      : dataSource.options.database;
    const placeholders = tableNames.map(() => "?").join(", ");
    const rows = await dataSource.query(
      `SELECT constraint_name FROM information_schema.table_constraints
       WHERE constraint_schema = ? AND table_name IN (${placeholders})
       AND constraint_type = 'PRIMARY KEY' ORDER BY constraint_name`,
      [database, ...tableNames],
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => row.constraint_name ?? row.CONSTRAINT_NAME)
      .filter((name): name is string => typeof name === "string");
  }
  const placeholders = tableNames.map(() => "?").join(", ");
  const rows = await dataSource.query(
    `SELECT sql FROM sqlite_master WHERE type = 'table'
     AND name IN (${placeholders}) ORDER BY name`,
    [...tableNames],
  ) as Array<{ sql: string }>;
  return rows.flatMap(({ sql }) => (
    [...sql.matchAll(/CONSTRAINT\s+"([^"]+)"\s+PRIMARY KEY/giu)]
      .map((match) => match[1]!)
  )).sort();
}

async function databaseCheckNames(
  dataSource: DataSource,
  databaseNamespace: DatabaseNamespace,
  tableNames: readonly string[],
  tables: readonly Table[],
) {
  if (databaseNamespace.dialect !== "mysql") {
    return tables.flatMap(({ checks }) => checks.map(({ name }) => name!))
      .sort();
  }
  const database = databaseNamespace.strategy === "database"
    ? databaseNamespace.database
    : dataSource.options.database;
  const placeholders = tableNames.map(() => "?").join(", ");
  const rows = await dataSource.query(
    `SELECT constraint_name FROM information_schema.table_constraints
     WHERE constraint_schema = ? AND table_name IN (${placeholders})
     AND constraint_type = 'CHECK' ORDER BY constraint_name`,
    [database, ...tableNames],
  ) as Array<Record<string, unknown>>;
  return rows.map((row) => row.constraint_name ?? row.CONSTRAINT_NAME)
    .filter((name): name is string => typeof name === "string");
}

describe("migration 18 outbox schema", () => {
  test.each<MatrixVariant>(matrixVariants)("upgrades and reverses the %s namespace with exact named objects", async (variant) => {
    const fixture = await createDatabaseFixture(fixtureDialect(variant));
    const databaseNamespace = namespace(variant, fixture.namespaceDatabaseName);
    const configuration = createReserbaseDataSourceConfiguration(databaseNamespace);
    let dataSource: DataSource | undefined;
    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000017",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      const migrationSeventeenTables = await namespacedTableNames(
        dataSource,
        databaseNamespace,
      );
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000018",
        ),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      const afterMigration = await namespacedTableNames(
        dataSource,
        databaseNamespace,
      );
      const newTables = afterMigration.filter((name) => (
        !migrationSeventeenTables.includes(name)
      ));
      expect(newTables).toEqual(stageFiveBaseTableNames.map((baseName) => (
        namespaceTableName(databaseNamespace, baseName)
      )).sort());

      const stageFiveMetadata = stageFiveBaseTableNames.map((baseName) => (
        dataSource!.entityMetadatas.find(({ tableName }) => (
          tableName === namespaceTableName(databaseNamespace, baseName)
        ))!
      ));
      expect(stageFiveMetadata.every(Boolean)).toBe(true);
      const queryRunner = dataSource.createQueryRunner();
      const tables: Table[] = [];
      try {
        for (const metadata of stageFiveMetadata) {
          const table = await queryRunner.getTable(metadata.tablePath);
          expect(table, metadata.tablePath).toBeDefined();
          tables.push(table!);
        }
      } finally {
        await queryRunner.release();
      }
      const expected = expectedNames(databaseNamespace);
      expect(metadataObjects(stageFiveMetadata)).toEqual(expected);
      const databasePrimaryKeys = await databasePrimaryKeyNames(
        dataSource,
        databaseNamespace,
        newTables,
      );
      const databaseChecks = await databaseCheckNames(
        dataSource,
        databaseNamespace,
        newTables,
        tables,
      );
      expect({
        ...tableObjects(tables),
        checks: databaseChecks,
        primaryKeys: databasePrimaryKeys,
      }).toEqual({
        ...expected,
        primaryKeys: databaseNamespace.dialect === "mysql"
          ? ["PRIMARY", "PRIMARY", "PRIMARY", "PRIMARY"]
          : expected.primaryKeys,
      });
      const expectedColumns = expectedColumnSets(databaseNamespace);
      expect(metadataColumnSets(stageFiveMetadata)).toEqual(expectedColumns);
      expect(unorderedDatabaseColumnSets(
        tableColumnSets(tables, expectedColumns.primaryKeys),
      )).toEqual(unorderedDatabaseColumnSets(expectedColumns));
      const metadataCheckExpressions = stageFiveMetadata.flatMap(({ checks }) => (
        checks.map(({ expression, name }) => [
          name,
          normalizeCheckExpression(expression),
        ] as const)
      )).sort(([left], [right]) => left.localeCompare(right));
      const databaseCheckExpressions = tables.flatMap(({ checks }) => (
        checks.map(({ expression, name }) => [
          name!,
          normalizeCheckExpression(expression ?? ""),
        ] as const)
      )).sort(([left], [right]) => left.localeCompare(right));
      if (databaseNamespace.dialect === "sqlite") {
        expect(databaseCheckExpressions).toEqual(metadataCheckExpressions);
      } else if (databaseNamespace.dialect === "postgres") {
        expect(databaseCheckExpressions.map(([name]) => name)).toEqual(
          metadataCheckExpressions.map(([name]) => name),
        );
        expect(databaseCheckExpressions.every(([, expression]) => (
          expression.length > 0
        ))).toBe(true);
      }
      const capacityCheckName = tenancySchemaObjectName(
        databaseNamespace,
        "ck_occ_template_capacity",
      );
      const templateMetadata = stageFiveMetadata.find(({ name }) => (
        name === "ReserbaseOccurrenceTemplate"
      ))!;
      const templateTable = tables.find(({ name }) => (
        name.endsWith(namespaceTableName(
          databaseNamespace,
          "occurrence_template",
        ))
      ))!;
      const storedCapacityExpression = templateTable.checks.find(({ name }) => (
        name === capacityCheckName
      ))?.expression;
      if (databaseNamespace.dialect !== "mysql") {
        expect(storedCapacityExpression).toBeDefined();
      }
      if (databaseNamespace.dialect === "sqlite") {
        expect(normalizeCheckExpression(storedCapacityExpression!)).toBe(
          normalizeCheckExpression(
            templateMetadata.checks.find(({ name }) => (
              name === capacityCheckName
            ))!.expression,
          ),
        );
      }

      await dataSource.undoLastMigration();
      await expect(namespacedTableNames(dataSource, databaseNamespace))
        .resolves.toEqual(migrationSeventeenTables);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 60_000);

  test.each<MatrixVariant>(matrixVariants)("enforces %s outbox integer and lifecycle/result combinations", async (variant) => {
    const fixture = await createDatabaseFixture(fixtureDialect(variant));
    const databaseNamespace = namespace(variant, fixture.namespaceDatabaseName);
    const configuration = createReserbaseDataSourceConfiguration(databaseNamespace);
    const dataSource = fixture.createDataSource(configuration);
    try {
      await dataSource.initialize();
      await dataSource.runMigrations();
      await dataSource.getRepository("ReserbaseOrganization").insert({
        organizationId: "schema-organization",
        displayName: "Schema organization",
        state: "ACTIVE",
      });
      const repository = createTypeOrmOutboxRepository(dataSource);
      const append = (eventId: string, jobId: string) => repository.append({
        schemaVersion: 1,
        eventId,
        eventType: "schema.checked",
        scope: {
          kind: "ORGANIZATION",
          organizationId: "schema-organization",
        },
        aggregate: { type: "schema", id: eventId },
        payload: {},
        jobId,
        attemptLimit: 2,
      });
      await append("record-check", "record-check");
      await append("attempt-check", "attempt-check");
      const recordTable = qualifiedTableName(databaseNamespace, "outbox_record");
      const attemptTable = qualifiedTableName(databaseNamespace, "outbox_attempt");
      const timestamp = variant === "sqlite"
        ? "2026-07-29T00:00:00.000Z"
        : new Date("2026-07-29T00:00:00.000Z");
      const laterTimestamp = variant === "sqlite"
        ? "2026-07-29T00:01:00.000Z"
        : new Date("2026-07-29T00:01:00.000Z");
      const rawQuery = (source: string, values: readonly unknown[]) => (
        dataSource.query(
          parameterizedSql(databaseNamespace, source),
          [...values],
        )
      );
      const rejectRecordUpdate = (assignment: string, values: readonly unknown[]) => (
        expect(rawQuery(
          `UPDATE ${recordTable} SET ${assignment} WHERE event_id = ?`,
          [...values, "record-check"],
        )).rejects.toThrow()
      );
      for (const [assignment, values] of [
        ["schema_version = ?", [0]],
        ["schema_version = ?", [1.5]],
        ["attempt_limit = ?", [0]],
        ["attempt_limit = ?", [1.5]],
        ["attempt_count = ?", [-1]],
        ["attempt_count = ?", [1.5]],
        ["cycle_attempt_count = ?", [-1]],
        ["cycle_attempt_count = ?", [1.5]],
        ["attempt_limit = 1, cycle_attempt_count = 2", []],
        ["attempt_count = 0, cycle_attempt_count = 1", []],
        ["state = 'LEASED'", []],
        ["state = 'LEASED', lease_owner = 'worker', lease_token = 'token'", []],
        ["lease_owner = 'worker', lease_token = 'token', lease_expires_at = ?", [laterTimestamp]],
        ["state = 'COMPLETED'", []],
        ["state = 'DEAD_LETTER', completed_at = ?", [timestamp]],
        ["state = 'LEASED', lease_owner = 'worker', lease_token = 'token', lease_expires_at = ?, completed_at = ?", [laterTimestamp, timestamp]],
      ] as const) {
        if (
          databaseNamespace.dialect !== "sqlite"
          && assignment.endsWith("= ?")
          && values[0] === 1.5
        ) continue;
        await rejectRecordUpdate(assignment, values);
      }
      await rawQuery(
        `UPDATE ${recordTable} SET state = 'COMPLETED', completed_at = ? WHERE event_id = ?`,
        [timestamp, "record-check"],
      );
      await rawQuery(
        `UPDATE ${recordTable} SET state = 'AVAILABLE', completed_at = NULL WHERE event_id = ?`,
        ["record-check"],
      );
      await rawQuery(
        `UPDATE ${recordTable} SET state = 'LEASED', lease_owner = 'worker', lease_token = 'token', lease_expires_at = ? WHERE event_id = ?`,
        [laterTimestamp, "record-check"],
      );
      await rawQuery(
        `UPDATE ${recordTable} SET state = 'AVAILABLE', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL WHERE event_id = ?`,
        ["record-check"],
      );

      await repository.claim({
        batchSize: 1,
        attemptLimit: 2,
        jobId: "attempt-check",
        leaseOwner: "worker",
        leaseDurationSeconds: 30,
      });
      const rejectAttemptUpdate = (assignment: string, values: readonly unknown[]) => (
        expect(rawQuery(
          `UPDATE ${attemptTable} SET ${assignment} WHERE event_id = ?`,
          [...values, "attempt-check"],
        )).rejects.toThrow()
      );
      for (const [assignment, values] of [
        ["attempt_number = ?", [0]],
        ["attempt_number = ?", [1.5]],
        ["outcome = 'UNKNOWN'", []],
        ["classification = 'UNKNOWN'", []],
        ["completed_at = ?", [timestamp]],
        ["classification = 'TRANSIENT'", []],
        ["error_code = 'ERROR'", []],
        ["outcome = 'SUCCEEDED'", []],
        ["outcome = 'SUCCEEDED', completed_at = ?, classification = 'TRANSIENT'", [timestamp]],
        ["outcome = 'RETRY', completed_at = ?", [timestamp]],
        ["outcome = 'RETRY', completed_at = ?, classification = 'TRANSIENT', error_code = 'ERROR'", [timestamp]],
        ["outcome = 'DEAD_LETTER', completed_at = ?, classification = 'PERMANENT', error_message = 'failed'", [timestamp]],
      ] as const) {
        if (
          databaseNamespace.dialect !== "sqlite"
          && assignment === "attempt_number = ?"
          && values[0] === 1.5
        ) continue;
        await rejectAttemptUpdate(assignment, values);
      }
      for (const [outcome, classification] of [
        ["RETRY", "TRANSIENT"],
        ["DEAD_LETTER", "PERMANENT"],
      ] as const) {
        await rawQuery(
          `UPDATE ${attemptTable} SET outcome = ?, completed_at = ?, classification = ?, error_code = 'ERROR', error_message = 'failed' WHERE event_id = ?`,
          [outcome, timestamp, classification, "attempt-check"],
        );
        await rawQuery(
          `UPDATE ${attemptTable} SET outcome = 'STARTED', completed_at = NULL, classification = NULL, error_code = NULL, error_message = NULL WHERE event_id = ?`,
          ["attempt-check"],
        );
      }
      await rawQuery(
        `UPDATE ${attemptTable} SET outcome = 'SUCCEEDED', completed_at = ? WHERE event_id = ?`,
        [timestamp, "attempt-check"],
      );
    } finally {
      try {
        if (dataSource.isInitialized) await dataSource.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 60_000);
});
