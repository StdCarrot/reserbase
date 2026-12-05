import { TableColumn, type DataSource, type Table } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseFixture,
  type DatabaseFixtureDialect,
} from "../../testing/src/index.js";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmCalendarRepository,
  type DatabaseNamespace,
} from "../src/index.js";
import { compatibilityProofBaseTableName } from "../src/entities/compatibility-proof.js";
import { tenancySchemaObjectName } from "../src/entities/tenancy-schema.js";
import {
  mysqlTenancyCatalogConstraintNames,
} from "../src/migrations/mysql/0000000000003-tenancy-catalog.js";
import { namespaceTableName } from "../src/namespace.js";
import type { MigrationConstructor } from "../src/migrations/migration-constructor.js";

type MatrixDialect = "postgres" | "mysql-database" | "mysql-prefix" | "sqlite";
type NamespaceVariant = "applied" | "changed";

const stageFourCredentialStorage = [
  {
    entityName: "ReserbasePrincipalCredential",
    columnNames: [
      "credential_id",
      "principal_id",
      "kind",
      "secret_hash",
      "protected_secret",
      "protection_key_id",
      "status",
      "last_used_counter",
      "created_at",
      "updated_at",
      "revoked_at",
    ],
    columns: [
      ["secret_hash", "", true],
      ["protected_secret", "", true],
      ["protection_key_id", "64", true],
    ],
  },
  {
    entityName: "ReserbaseAuthSession",
    columnNames: [
      "session_id",
      "session_key",
      "principal_id",
      "organization_id",
      "source",
      "permission_version",
      "created_at",
      "expires_at",
      "revoked_at",
    ],
    columns: [["session_key", "64", false]],
    uniqueColumns: [["session_key"]],
  },
  {
    entityName: "ReserbaseRecoveryCode",
    columnNames: [
      "recovery_code_id",
      "principal_id",
      "code_hash",
      "created_at",
      "used_at",
      "revoked_at",
    ],
    columns: [["code_hash", "64", false]],
    uniqueColumns: [["code_hash"]],
  },
  {
    entityName: "ReserbaseProtocolRecord",
    columnNames: [
      "model",
      "identifier_key",
      "record_envelope",
      "protection_key_id",
      "payload",
      "grant_id",
      "user_code_key",
      "uid_key",
      "expires_at",
      "consumed_at",
    ],
    columns: [
      ["identifier_key", "43", false],
      ["record_envelope", "", false],
      ["protection_key_id", "43", false],
      ["user_code_key", "43", true],
      ["uid_key", "43", true],
    ],
    uniqueIndexColumns: [
      ["model", "user_code_key"],
      ["model", "uid_key"],
    ],
  },
  {
    entityName: "ReserbaseOAuthClient",
    columnNames: [
      "client_id",
      "client_type",
      "redirect_uris",
      "grant_types",
      "scopes",
      "client_secret_hash",
      "protected_client_secret",
      "protection_key_id",
      "created_at",
      "updated_at",
      "revoked_at",
    ],
    columns: [
      ["client_secret_hash", "", true],
      ["protected_client_secret", "", true],
      ["protection_key_id", "64", true],
    ],
  },
  {
    entityName: "ReserbaseOAuthSigningKey",
    columnNames: [
      "key_id",
      "public_jwk",
      "protected_private_jwk",
      "protection_key_id",
      "created_at",
      "activated_at",
      "retire_after",
      "revoked_at",
    ],
    columns: [
      ["protected_private_jwk", "", false],
      ["protection_key_id", "64", false],
    ],
  },
  {
    entityName: "ReserbaseExternalIdentityTransaction",
    columnNames: [
      "transaction_id",
      "state_key",
      "nonce_key",
      "provider_id",
      "redirect_uri",
      "created_at",
      "expires_at",
      "consumed_at",
    ],
    columns: [
      ["state_key", "64", false],
      ["nonce_key", "64", false],
    ],
    uniqueColumns: [["state_key"]],
  },
  {
    entityName: "ReserbaseApiCredential",
    columnNames: [
      "credential_id",
      "organization_id",
      "principal_id",
      "subject_kind",
      "label",
      "secret_hash",
      "scopes",
      "created_at",
      "expires_at",
      "last_used_at",
      "revoked_at",
    ],
    columns: [["secret_hash", "64", false]],
  },
  {
    entityName: "ReserbaseApplicationPassword",
    columnNames: [
      "application_password_id",
      "organization_id",
      "principal_id",
      "label",
      "secret_hash",
      "scopes",
      "created_at",
      "expires_at",
      "last_used_at",
      "revoked_at",
    ],
    columns: [["secret_hash", "64", false]],
  },
] as const;

const forbiddenRawCredentialColumnNames = new Set([
  "access_token",
  "application_password",
  "authorization_code",
  "client_secret",
  "id_token",
  "nonce",
  "password",
  "private_jwk",
  "raw_secret",
  "recovery_code",
  "refresh_token",
  "secret",
  "session_token",
  "state",
  "token",
  "user_code",
]);

function sortedColumnSets(columnSets: readonly (readonly string[])[]) {
  return columnSets
    .map((columnNames) => [...columnNames].sort().join(","))
    .sort();
}

function assertDeclaredCredentialColumns(
  table: Table,
  declaredColumnNames: readonly string[],
) {
  const declaredColumns = new Set(declaredColumnNames);
  const actualColumnNames = table.columns.map(({ name }) => name);
  const undeclaredColumnNames = actualColumnNames
    .filter((name) => !declaredColumns.has(name))
    .sort();
  const missingColumnNames = declaredColumnNames
    .filter((name) => !actualColumnNames.includes(name))
    .sort();

  if (undeclaredColumnNames.length > 0) {
    throw new TypeError(
      `Credential table ${table.name} contains undeclared columns: ${
        undeclaredColumnNames.join(", ")
      }.`,
    );
  }
  if (missingColumnNames.length > 0) {
    throw new TypeError(
      `Credential table ${table.name} is missing declared columns: ${
        missingColumnNames.join(", ")
      }.`,
    );
  }
}

function assertStageFourCredentialStorage(tables: readonly Table[]) {
  const actualRawColumns = tables.flatMap((table) =>
    table.columns
      .map(({ name }) => name)
      .filter((name) => forbiddenRawCredentialColumnNames.has(name))
      .map((name) => `${table.name}.${name}`)
  );
  expect(actualRawColumns).toEqual([]);

  for (const [index, expectation] of stageFourCredentialStorage.entries()) {
    const table = tables[index];
    expect(table, expectation.entityName).toBeDefined();
    assertDeclaredCredentialColumns(table!, expectation.columnNames);
    const columns = expectation.columns.map(([name, length, isNullable]) => {
      const column = table!.findColumnByName(name);
      expect(column, `${table!.name}.${name}`).toBeDefined();
      return [column!.name, column!.length, column!.isNullable] as const;
    });
    expect(columns).toEqual(expectation.columns);

    if ("uniqueColumns" in expectation) {
      const uniqueColumnSets = [
        ...table!.uniques.map(({ columnNames }) => columnNames),
        ...table!.indices
          .filter(({ isUnique }) => isUnique)
          .map(({ columnNames }) => columnNames),
      ];
      expect(sortedColumnSets(uniqueColumnSets)).toEqual(expect.arrayContaining(
        sortedColumnSets(expectation.uniqueColumns),
      ));
    }
    if ("uniqueIndexColumns" in expectation) {
      expect(sortedColumnSets(
        table!.indices
          .filter(({ isUnique }) => isUnique)
          .map(({ columnNames }) => columnNames),
      )).toEqual(expect.arrayContaining(
        sortedColumnSets(expectation.uniqueIndexColumns),
      ));
    }
  }
}

async function stageFourCredentialTables(dataSource: DataSource) {
  const queryRunner = dataSource.createQueryRunner();
  try {
    const tables: Table[] = [];
    for (const { entityName } of stageFourCredentialStorage) {
      const tablePath = dataSource.getRepository(entityName).metadata.tablePath;
      const table = await queryRunner.getTable(tablePath);
      if (table === undefined) {
        throw new TypeError(`Credential table ${tablePath} does not exist.`);
      }
      tables.push(table);
    }
    return tables;
  } finally {
    await queryRunner.release();
  }
}
const stageOneBaseTableNames = [
  "organization",
  "principal",
  "principal_system_role",
  "scope_node",
  "scope_ancestry",
  "membership",
  "membership_scope_assignment",
  "resource",
  "resource_scope_assignment",
  "resource_pool",
  "resource_pool_membership",
  "service",
  "service_offering",
  "policy_assignment",
] as const;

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

function expectedMigrationOrdinals(dialect: MatrixDialect) {
  return dialect === "sqlite"
    ? [
      "0000000000001",
      "0000000000002",
      "0000000000003",
      "0000000000004",
      "0000000000005",
      "0000000000006",
      "0000000000007",
      "0000000000008",
      "0000000000009",
      "0000000000010",
      "0000000000011",
      "0000000000012",
      "0000000000013",
      "0000000000014",
      "0000000000015",
      "0000000000016",
      "0000000000017",
      "0000000000018",
      "0000000000019",
      "0000000000020",
      "0000000000021",
      "0000000000022",
      "0000000000023",
      "0000000000024",
      "0000000000025",
      "0000000000026",
    ]
    : [
      "0000000000001",
      "0000000000003",
      "0000000000004",
      "0000000000005",
      "0000000000006",
      "0000000000007",
      "0000000000008",
      "0000000000009",
      "0000000000010",
      "0000000000011",
      "0000000000012",
      "0000000000013",
      "0000000000014",
      "0000000000015",
      "0000000000016",
      "0000000000017",
      "0000000000018",
      "0000000000019",
      "0000000000020",
      "0000000000021",
      "0000000000022",
      "0000000000023",
      "0000000000024",
      "0000000000025",
      "0000000000026",
    ];
}

function migrationOrdinals(names: readonly string[]) {
  return names.map((name) => /_([0-9]{13})$/.exec(name)?.[1] ?? name);
}

async function expectParticipantCapacityRollbackBoundary(
  dataSource: DataSource,
  dialect: MatrixDialect,
) {
  const expected = expectedMigrationOrdinals(dialect);
  const capacityMigrationIndex = expected.indexOf("0000000000022");
  for (let index = expected.length - 1; index > capacityMigrationIndex; index -= 1) {
    await expect(dataSource.undoLastMigration()).resolves.toBeUndefined();
    expect(migrationOrdinals(await namespaceMigrationNames(dataSource)))
      .toEqual(expected.slice(0, index));
  }
  await expect(dataSource.undoLastMigration()).rejects.toThrow(
    "Participant capacity is a forward-only migration.",
  );
  expect(migrationOrdinals(await namespaceMigrationNames(dataSource)))
    .toEqual(expected.slice(0, capacityMigrationIndex + 1));
}

function migrationsThroughOrdinal(
  migrations: readonly MigrationConstructor[],
  targetOrdinal: string,
) {
  return migrations.filter((Migration) => {
    const name = new Migration().name;
    if (name === undefined) {
      return false;
    }
    const ordinal = /_([0-9]{13})$/.exec(name)?.[1] ?? name;
    return ordinal <= targetOrdinal;
  });
}

function historicalTablePath(
  namespace: DatabaseNamespace,
  baseName: string,
) {
  const tableName = namespaceTableName(namespace, baseName);
  if (namespace.dialect === "postgres") {
    return `"${namespace.schema}"."${tableName}"`;
  }
  if (namespace.dialect === "mysql" && namespace.strategy === "database") {
    return `\`${namespace.database}\`.\`${tableName}\``;
  }
  return namespace.dialect === "mysql"
    ? `\`${tableName}\``
    : `"${tableName}"`;
}

async function insertHistoricalRow(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
  baseName: string,
  row: Readonly<Record<string, unknown>>,
) {
  const columns = Object.keys(row);
  const quote = (identifier: string) => namespace.dialect === "mysql"
    ? `\`${identifier}\``
    : `"${identifier}"`;
  const placeholders = namespace.dialect === "postgres"
    ? columns.map((_, index) => `$${index + 1}`).join(", ")
    : columns.map(() => "?").join(", ");
  await dataSource.query(
    `INSERT INTO ${historicalTablePath(namespace, baseName)} (`
      + columns.map(quote).join(", ")
      + `) VALUES (${placeholders})`,
    Object.values(row),
  );
}

function hostMarkerTablePath(dialect: MatrixDialect) {
  if (dialect === "postgres") {
    return `"public"."system_operation_host_marker"`;
  }
  return dialect.startsWith("mysql")
    ? "`system_operation_host_marker`"
    : `"system_operation_host_marker"`;
}

async function namespacedTableExists(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
  baseName: string,
) {
  const tableName = namespaceTableName(namespace, baseName);
  if (namespace.dialect === "postgres") {
    const rows = await dataSource.query(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = $2
      ) AS "exists"`,
      [namespace.schema, tableName],
    ) as Array<{ exists: boolean }>;
    return rows[0]?.exists === true;
  }
  if (namespace.dialect === "mysql") {
    const database = namespace.strategy === "database"
      ? namespace.database
      : dataSource.options.database;
    const rows = await dataSource.query(
      `SELECT COUNT(*) AS table_count FROM information_schema.tables
       WHERE table_schema = ? AND table_name = ?`,
      [database, tableName],
    ) as Array<{ table_count: number | string }>;
    return Number(rows[0]?.table_count) === 1;
  }
  const rows = await dataSource.query(
    `SELECT COUNT(*) AS table_count FROM sqlite_master
     WHERE type = 'table' AND name = ?`,
    [tableName],
  ) as Array<{ table_count: number }>;
  return rows[0]?.table_count === 1;
}

async function namespacedTableNames(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  if (namespace.dialect === "postgres") {
    const rows = await dataSource.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 ORDER BY table_name`,
      [namespace.schema],
    ) as Array<{ table_name: string }>;
    return rows.map(({ table_name }) => table_name);
  }
  if (namespace.dialect === "mysql") {
    const database = namespace.strategy === "database"
      ? namespace.database
      : dataSource.options.database;
    const rows = await dataSource.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = ? ORDER BY table_name`,
      [database],
    ) as Array<Record<string, unknown>>;
    const prefix = namespace.strategy === "prefix" ? namespace.tablePrefix : "";
    return rows.map((row) => {
      const tableName = row.table_name ?? row.TABLE_NAME;
      if (typeof tableName !== "string") {
        throw new TypeError("MySQL table metadata row is invalid.");
      }
      return tableName;
    })
      .filter((tableName) => tableName.startsWith(prefix));
  }
  const rows = await dataSource.query(
    `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
  ) as Array<{ name: string }>;
  return rows.map(({ name }) => name)
    .filter((tableName) => tableName.startsWith(namespace.tablePrefix));
}

async function seedMigrationTenState(
  dataSource: DataSource,
  dialect: MatrixDialect,
) {
  await dataSource.getRepository("ReserbaseOrganization").insert({
    organizationId: "system-records-organization",
    displayName: "System records organization",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "system-records-principal",
    kind: "principal",
  });
  await dataSource.getRepository("ReserbaseScopeNode").insert({
    organizationId: "system-records-organization",
    scopeNodeId: "system-records-scope",
    displayName: "System records scope",
    kind: "LOCATION",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbaseResource").insert({
    organizationId: "system-records-organization",
    resourceId: "system-records-resource",
    primaryScopeNodeId: "system-records-scope",
    displayName: "System records resource",
    capacityState: "VALUE",
    capacityValue: 1,
    ownerKind: "PRINCIPAL",
    ownerPrincipalId: "system-records-principal",
    state: "ACTIVE",
  });
  await dataSource.query(
    `CREATE TABLE ${hostMarkerTablePath(dialect)} (`
      + `id varchar(64) PRIMARY KEY, value varchar(64) NOT NULL)`,
  );
  const placeholder = dialect === "postgres" ? "$1, $2" : "?, ?";
  await dataSource.query(
    `INSERT INTO ${hostMarkerTablePath(dialect)} (id, value) `
      + `VALUES (${placeholder})`,
    ["marker", dialect],
  );
}

async function migrationTenState(
  dataSource: DataSource,
  dialect: MatrixDialect,
) {
  const resource = await dataSource.getRepository("ReserbaseResource")
    .findOneByOrFail({
      organizationId: "system-records-organization",
      resourceId: "system-records-resource",
    });
  const markerRows = await dataSource.query(
    `SELECT id, value FROM ${hostMarkerTablePath(dialect)} WHERE id = `
      + (dialect === "postgres" ? "$1" : "?"),
    ["marker"],
  ) as Array<{ id: string; value: string }>;
  return { markerRows, resource } as const;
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

async function insertLegacyRequirementAllocation(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const now = new Date("2026-07-16T00:00:00.000Z");
  await dataSource.getRepository("ReserbaseOrganization").insert({
    organizationId: "legacy-organization",
    displayName: "Legacy organization",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "legacy-principal",
    kind: "principal",
  });
  await dataSource.getRepository("ReserbaseScopeNode").insert({
    organizationId: "legacy-organization",
    scopeNodeId: "legacy-location",
    displayName: "Legacy location",
    kind: "LOCATION",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbaseService").insert({
    organizationId: "legacy-organization",
    serviceId: "legacy-service",
    displayName: "Legacy service",
    state: "ACTIVE",
  });
  await insertHistoricalRow(dataSource, namespace, "service_offering", {
    organization_id: "legacy-organization",
    service_offering_id: "legacy-offering",
    service_id: "legacy-service",
    scope_node_id: "legacy-location",
    display_name: "Legacy offering",
    inventory_mode: "ON_DEMAND",
    state: "ACTIVE",
  });
  await insertHistoricalRow(dataSource, namespace, "resource", {
    organization_id: "legacy-organization",
    resource_id: "legacy-resource",
    primary_scope_node_id: "legacy-location",
    display_name: "Legacy resource",
    capacity_state: "VALUE",
    capacity_value: 1,
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbaseBooking").insert({
    organizationId: "legacy-organization",
    bookingId: "legacy-booking",
    serviceOfferingId: "legacy-offering",
    scopeNodeId: "legacy-location",
    createdByPrincipalId: "legacy-principal",
    occurrenceId: null,
    bookingSeriesId: null,
    recurrenceId: null,
    startAt: new Date("2026-07-20T10:00:00.000Z"),
    endAt: new Date("2026-07-20T11:00:00.000Z"),
    timeZone: "UTC",
    partySize: 1,
    participantIds: "[]",
    status: "CONFIRMED",
    policySnapshot: "{}",
    priceSnapshot: "{}",
    unmetRequirements: "[]",
    holdExpiresAt: null,
    cancelledAt: null,
    cancelledByPrincipalId: null,
    cancellationReason: null,
    completedAt: null,
    completedByPrincipalId: null,
    externalIdentifiers: "{}",
    metadata: "{}",
    createdAt: now,
    updatedAt: now,
  });
  await dataSource.getRepository("ReserbaseBookingAllocation").insert({
    organizationId: "legacy-organization",
    bookingAllocationId: "legacy-allocation",
    bookingId: "legacy-booking",
    resourceRequirementId: "unverifiable-legacy-requirement",
    targetKind: "RESOURCE",
    targetId: "legacy-resource",
    quantity: 1,
    allocationStartAt: new Date("2026-07-20T10:00:00.000Z"),
    allocationEndAt: new Date("2026-07-20T11:00:00.000Z"),
    timeZone: "UTC",
  });
}

async function legacyRequirementAllocation(dataSource: DataSource) {
  return await dataSource.getRepository("ReserbaseBookingAllocation")
    .findOneByOrFail({
      organizationId: "legacy-organization",
      bookingAllocationId: "legacy-allocation",
    });
}

async function insertLegacySeriesBookings(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const now = new Date("2026-07-16T00:00:00.000Z");
  await dataSource.getRepository("ReserbaseOrganization").insert({
    organizationId: "legacy-series-organization",
    displayName: "Legacy series organization",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "legacy-series-principal",
    kind: "principal",
  });
  await dataSource.getRepository("ReserbaseScopeNode").insert({
    organizationId: "legacy-series-organization",
    scopeNodeId: "legacy-series-location",
    displayName: "Legacy series location",
    kind: "LOCATION",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbaseService").insert({
    organizationId: "legacy-series-organization",
    serviceId: "legacy-series-service",
    displayName: "Legacy series service",
    state: "ACTIVE",
  });
  await insertHistoricalRow(dataSource, namespace, "service_offering", {
    organization_id: "legacy-series-organization",
    service_offering_id: "legacy-series-offering",
    service_id: "legacy-series-service",
    scope_node_id: "legacy-series-location",
    display_name: "Legacy series offering",
    inventory_mode: "ON_DEMAND",
    state: "ACTIVE",
  });
  const common = {
    organizationId: "legacy-series-organization",
    serviceOfferingId: "legacy-series-offering",
    scopeNodeId: "legacy-series-location",
    createdByPrincipalId: "legacy-series-principal",
    occurrenceId: null,
    startAt: new Date("2026-07-20T10:00:00.000Z"),
    endAt: new Date("2026-07-20T11:00:00.000Z"),
    timeZone: "UTC",
    partySize: 1,
    participantIds: "[]",
    status: "CONFIRMED",
    policySnapshot: "{}",
    priceSnapshot: "{}",
    unmetRequirements: "[]",
    holdExpiresAt: null,
    cancelledAt: null,
    cancelledByPrincipalId: null,
    cancellationReason: null,
    completedAt: null,
    completedByPrincipalId: null,
    externalIdentifiers: "{}",
    metadata: "{}",
    createdAt: now,
    updatedAt: now,
  } as const;
  await dataSource.getRepository("ReserbaseBooking").insert([
    {
      ...common,
      bookingId: "legacy-series-linked-booking",
      bookingSeriesId: "legacy-series",
      recurrenceId: "20260720T100000[UTC]/20260720T100000Z",
    },
    {
      ...common,
      bookingId: "legacy-series-unlinked-booking",
      bookingSeriesId: null,
      recurrenceId: null,
    },
  ]);
}

async function legacySeriesState(dataSource: DataSource) {
  const linked = await dataSource.getRepository("ReserbaseBooking")
    .findOneByOrFail({
      organizationId: "legacy-series-organization",
      bookingId: "legacy-series-linked-booking",
    });
  const unlinked = await dataSource.getRepository("ReserbaseBooking")
    .findOneByOrFail({
      organizationId: "legacy-series-organization",
      bookingId: "legacy-series-unlinked-booking",
    });
  const series = await dataSource.getRepository("ReserbaseBookingSeries")
    .findOneByOrFail({
      organizationId: "legacy-series-organization",
      bookingSeriesId: "legacy-series",
    });
  return { linked, series, unlinked } as const;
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

function mysqlTablePath(
  namespace: Extract<DatabaseNamespace, { dialect: "mysql" }>,
  tableName: string,
) {
  return namespace.strategy === "database"
    ? `\`${namespace.database}\`.\`${tableName}\``
    : `\`${tableName}\``;
}

async function mysqlStageOneTables(
  dataSource: DataSource,
  namespace: Extract<DatabaseNamespace, { dialect: "mysql" }>,
) {
  const database = namespace.strategy === "database"
    ? namespace.database
    : dataSource.driver.database;
  const tableNames = stageOneBaseTableNames.map((baseName) =>
    namespaceTableName(namespace, baseName)
  );
  const placeholders = tableNames.map(() => "?").join(", ");
  const rows = await dataSource.query(
    `SELECT table_name AS table_name
     FROM information_schema.tables
     WHERE table_schema = ? AND table_name IN (${placeholders})
     ORDER BY table_name`,
    [database, ...tableNames],
  ) as Array<{ table_name: string }>;

  return rows.map(({ table_name }) => table_name);
}

async function mysqlConstraintOwners(
  dataSource: DataSource,
  namespace: Extract<DatabaseNamespace, { dialect: "mysql" }>,
  constraintName: string,
) {
  const database = namespace.strategy === "database"
    ? namespace.database
    : dataSource.driver.database;
  return await dataSource.query(
    `SELECT table_name AS table_name, constraint_name AS constraint_name
     FROM information_schema.table_constraints
     WHERE constraint_schema = ? AND constraint_name = ?
     ORDER BY table_name`,
    [database, constraintName],
  ) as Array<{ table_name: string; constraint_name: string }>;
}

function mysqlMetadataStageOneConstraintNames(
  dataSource: DataSource,
  namespace: Extract<DatabaseNamespace, { dialect: "mysql" }>,
) {
  const tableNames = new Set(stageOneBaseTableNames.map((baseName) =>
    namespaceTableName(namespace, baseName)
  ));
  const stageOneConstraintNames = new Set(
    mysqlTenancyCatalogConstraintNames(namespace),
  );
  return dataSource.entityMetadatas
    .filter(({ tableName }) => tableNames.has(tableName))
    .flatMap(({ checks, foreignKeys }) => [
      ...checks.map(({ name }) => name),
      ...foreignKeys.map(({ name }) => name),
    ])
    .filter((name) => stageOneConstraintNames.has(name))
    .sort();
}

describe("empty-database migration matrix", () => {
  test("rejects undeclared columns in credential storage metadata", async () => {
    const fixture = await createDatabaseFixture("sqlite");
    const namespace = matrixNamespace(
      "sqlite",
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000015",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();

      const tables = await stageFourCredentialTables(dataSource);
      const unsafePrincipalCredentialTable = tables[0]!.clone();
      unsafePrincipalCredentialTable.addColumn(new TableColumn({
        name: "plaintext_password",
        type: "text",
      }));

      expect(() => assertStageFourCredentialStorage([
        unsafePrincipalCredentialTable,
        ...tables.slice(1),
      ])).toThrow(/plaintext_password/);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 30_000);

  test.each<"mysql-database" | "mysql-prefix">([
    "mysql-database",
    "mysql-prefix",
  ])("removes the migration-7 allocation support index from %s", async (dialect) => {
    const fixture = await createDatabaseFixture("mysql");
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000007",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await dataSource.undoLastMigration();

      const database = namespace.strategy === "database"
        ? namespace.database
        : String(dataSource.options.database);
      const tableName = namespaceTableName(namespace, "booking_allocation");
      const objectName = tenancySchemaObjectName(
        namespace,
        "fk_allocation_requirement",
      );
      const foreignKeys = await dataSource.query(
        `SELECT constraint_name AS name
         FROM information_schema.table_constraints
         WHERE constraint_schema = ? AND table_name = ?
         AND constraint_type = 'FOREIGN KEY' AND constraint_name = ?`,
        [database, tableName, objectName],
      ) as Array<{ name: string }>;
      const indexes = await dataSource.query(
        `SELECT DISTINCT index_name AS name
         FROM information_schema.statistics
         WHERE table_schema = ? AND table_name = ? AND index_name = ?`,
        [database, tableName, objectName],
      ) as Array<{ name: string }>;

      expect(foreignKeys).toEqual([]);
      expect(indexes).toEqual([]);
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

  test.each<"postgres" | "mysql-prefix" | "sqlite">([
    "postgres",
    "mysql-prefix",
    "sqlite",
  ])("upgrades a %s migration-6 allocation with an unverifiable requirement link", async (dialect) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000006",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await insertLegacyRequirementAllocation(dataSource, namespace);
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000007",
        ),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(legacyRequirementAllocation(dataSource)).resolves
        .toMatchObject({
          resourceRequirementId: null,
          targetKind: "RESOURCE",
          targetId: "legacy-resource",
          quantity: 1,
          allocationStartAt: new Date("2026-07-20T10:00:00.000Z"),
          allocationEndAt: new Date("2026-07-20T11:00:00.000Z"),
          timeZone: "UTC",
        });

      await dataSource.undoLastMigration();
      await expect(legacyRequirementAllocation(dataSource)).resolves
        .toMatchObject({
          resourceRequirementId: null,
          targetId: "legacy-resource",
          quantity: 1,
        });

      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(legacyRequirementAllocation(dataSource)).resolves
        .toMatchObject({
          resourceRequirementId: null,
          targetId: "legacy-resource",
          quantity: 1,
        });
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
  ])("upgrades populated %s migration-7 series linkage reversibly", async (dialect) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000007",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await insertLegacySeriesBookings(dataSource, namespace);
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000008",
        ),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(legacySeriesState(dataSource)).resolves.toMatchObject({
        linked: {
          bookingSeriesId: "legacy-series",
          recurrenceId: "20260720T100000[UTC]/20260720T100000Z",
        },
        series: {
          bookingSeriesId: "legacy-series",
          createdByPrincipalId: "legacy-series-principal",
          durationMinutes: 60,
          firstLocalDate: "2026-07-20",
          localStartTime: "10:00",
          serviceOfferingId: "legacy-series-offering",
          scopeNodeId: "legacy-series-location",
          timeZone: "UTC",
        },
        unlinked: { bookingSeriesId: null, recurrenceId: null },
      });

      await dataSource.undoLastMigration();
      await expect(dataSource.getRepository("ReserbaseBooking")
        .findOneByOrFail({
          organizationId: "legacy-series-organization",
          bookingId: "legacy-series-linked-booking",
        })).resolves.toMatchObject({
          bookingSeriesId: "legacy-series",
          recurrenceId: "20260720T100000[UTC]/20260720T100000Z",
        });

      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(legacySeriesState(dataSource)).resolves.toMatchObject({
        linked: { bookingSeriesId: "legacy-series" },
        series: { bookingSeriesId: "legacy-series" },
        unlinked: { bookingSeriesId: null },
      });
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
  ])("upgrades and safely reverses %s migration 17 external identity issuers", async (
    dialect,
  ) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const issuerPrefix = "https://issuer.example.test/";
    const longIssuer = issuerPrefix + "i".repeat(
      2_048 - issuerPrefix.length,
    );
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000016",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await seedMigrationTenState(dataSource, dialect);
      const now = new Date("2026-07-25T12:00:00.000Z");
      await dataSource.getRepository("ReserbaseExternalIdentity").insert({
        externalIdentityId: "migration-17-short",
        issuer: "https://issuer.example.test/short",
        subjectKey: "migration-17-short-subject-key",
        principalId: "system-records-principal",
        createdAt: now,
        revokedAt: null,
      });
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000017",
        ),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(dataSource.getRepository("ReserbaseExternalIdentity")
        .findOneByOrFail({
          externalIdentityId: "migration-17-short",
        })).resolves.toMatchObject({
          issuer: "https://issuer.example.test/short",
          subjectKey: "migration-17-short-subject-key",
        });

      await dataSource.getRepository("ReserbaseExternalIdentity").insert({
        externalIdentityId: "migration-17-long",
        issuer: longIssuer,
        subjectKey: "migration-17-long-subject-key",
        principalId: "system-records-principal",
        createdAt: now,
        revokedAt: null,
      });
      await expect(dataSource.getRepository("ReserbaseExternalIdentity")
        .findOneByOrFail({
          externalIdentityId: "migration-17-long",
        })).resolves.toMatchObject({ issuer: longIssuer });
      await expect(dataSource.getRepository("ReserbaseExternalIdentity").insert({
        externalIdentityId: "migration-17-duplicate-key",
        issuer: "https://different-issuer.example.test",
        subjectKey: "migration-17-long-subject-key",
        principalId: "system-records-principal",
        createdAt: now,
        revokedAt: null,
      })).rejects.toThrow();

      await expect(dataSource.undoLastMigration()).rejects.toThrow(
        "Cannot reverse external-identity issuer migration while issuers exceed 255 characters.",
      );
      await expect(dataSource.getRepository("ReserbaseExternalIdentity")
        .findOneByOrFail({
          externalIdentityId: "migration-17-long",
        })).resolves.toMatchObject({ issuer: longIssuer });

      await dataSource.getRepository("ReserbaseExternalIdentity").delete({
        externalIdentityId: "migration-17-long",
      });
      await expect(dataSource.undoLastMigration()).resolves.toBeUndefined();
      await expect(dataSource.getRepository("ReserbaseExternalIdentity")
        .findOneByOrFail({
          externalIdentityId: "migration-17-short",
        })).resolves.toMatchObject({
          issuer: "https://issuer.example.test/short",
        });
      await expect(dataSource.getRepository("ReserbaseExternalIdentity").insert({
        externalIdentityId: "migration-17-composite-restored",
        issuer: "https://different-issuer.example.test",
        subjectKey: "migration-17-short-subject-key",
        principalId: "system-records-principal",
        createdAt: now,
        revokedAt: null,
      })).resolves.toBeDefined();
      await dataSource.getRepository("ReserbaseExternalIdentity").update(
        { externalIdentityId: "migration-17-composite-restored" },
        { subjectKey: "migration-17-restored-unique-key" },
      );

      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(dataSource.getRepository("ReserbaseExternalIdentity")
        .find()).resolves.toHaveLength(2);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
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
  ])("applies and reverses %s migration 11 without changing migration 10 or host state", async (dialect) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const throughMigrationEleven = {
      ...configuration,
      migrations: migrationsThroughOrdinal(
        configuration.migrations,
        "0000000000011",
      ),
    };
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000010",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await seedMigrationTenState(dataSource, dialect);
      const stateBeforeMigrationEleven = await migrationTenState(
        dataSource,
        dialect,
      );
      const migrationTenTables = await namespacedTableNames(
        dataSource,
        namespace,
      );
      await dataSource.destroy();

      dataSource = fixture.createDataSource(throughMigrationEleven);
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "system_audit_entry",
      )).resolves.toBe(true);
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "system_idempotency_record",
      )).resolves.toBe(true);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationEleven,
      );
      await expect(namespacedTableNames(dataSource, namespace)).resolves
        .toEqual([...migrationTenTables, ...[
          namespaceTableName(namespace, "system_audit_entry"),
          namespaceTableName(namespace, "system_idempotency_record"),
        ]].sort());

      await dataSource.undoLastMigration();
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "system_audit_entry",
      )).resolves.toBe(false);
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "system_idempotency_record",
      )).resolves.toBe(false);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationEleven,
      );
      await expect(namespacedTableNames(dataSource, namespace)).resolves
        .toEqual(migrationTenTables);

      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "system_audit_entry",
      )).resolves.toBe(true);
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "system_idempotency_record",
      )).resolves.toBe(true);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationEleven,
      );
      await expect(namespacedTableNames(dataSource, namespace)).resolves
        .toEqual([...migrationTenTables, ...[
          namespaceTableName(namespace, "system_audit_entry"),
          namespaceTableName(namespace, "system_idempotency_record"),
        ]].sort());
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
  ])("applies and reverses %s migration 12 without changing migration 11 or host state", async (dialect) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000011",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await seedMigrationTenState(dataSource, dialect);
      const stateBeforeMigrationTwelve = await migrationTenState(
        dataSource,
        dialect,
      );
      const migrationElevenTables = await namespacedTableNames(
        dataSource,
        namespace,
      );
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000012",
        ),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "rate_limit_bucket",
      )).resolves.toBe(true);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationTwelve,
      );
      await expect(namespacedTableNames(dataSource, namespace)).resolves
        .toEqual([...migrationElevenTables, namespaceTableName(
          namespace,
          "rate_limit_bucket",
        )].sort());

      await dataSource.undoLastMigration();
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "rate_limit_bucket",
      )).resolves.toBe(false);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationTwelve,
      );
      await expect(namespacedTableNames(dataSource, namespace)).resolves
        .toEqual(migrationElevenTables);

      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "rate_limit_bucket",
      )).resolves.toBe(true);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationTwelve,
      );
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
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
  ])("applies and reverses %s migration 13 without exposing credential values", async (dialect) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000012",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await seedMigrationTenState(dataSource, dialect);
      const stateBeforeMigrationThirteen = await migrationTenState(
        dataSource,
        dialect,
      );
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000013",
        ),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      for (const tableName of [
        "principal_credential",
        "auth_session",
        "recovery_code",
      ]) {
        await expect(namespacedTableExists(
          dataSource,
          namespace,
          tableName,
        )).resolves.toBe(true);
      }
      const now = new Date("2026-07-23T12:00:00.000Z");
      await dataSource.getRepository("ReserbasePrincipalCredential").insert({
        credentialId: "migration-13-password",
        principalId: "system-records-principal",
        kind: "PASSWORD",
        secretHash: "$argon2id$redacted",
        protectedSecret: null,
        protectionKeyId: null,
        status: "ACTIVE",
        lastUsedCounter: null,
        createdAt: now,
        updatedAt: now,
        revokedAt: null,
      });
      await dataSource.getRepository("ReserbaseAuthSession").insert({
        sessionId: "migration-13-session",
        sessionKey: "hashed-session-value",
        principalId: "system-records-principal",
        organizationId: "system-records-organization",
        source: "PASSWORD",
        permissionVersion: 0,
        createdAt: now,
        expiresAt: new Date("2026-07-23T13:00:00.000Z"),
        revokedAt: null,
      });
      await dataSource.getRepository("ReserbaseRecoveryCode").insert({
        recoveryCodeId: "migration-13-recovery",
        principalId: "system-records-principal",
        codeHash: "hashed-recovery-value",
        createdAt: now,
        usedAt: null,
        revokedAt: null,
      });
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationThirteen,
      );

      await dataSource.undoLastMigration();
      for (const tableName of [
        "principal_credential",
        "auth_session",
        "recovery_code",
      ]) {
        await expect(namespacedTableExists(
          dataSource,
          namespace,
          tableName,
        )).resolves.toBe(false);
      }
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "rate_limit_bucket",
      )).resolves.toBe(true);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationThirteen,
      );

      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(
        dataSource.getRepository("ReserbasePrincipalCredential").count(),
      ).resolves.toBe(0);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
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
  ])("applies and reverses %s migration 14 protocol configuration", async (dialect) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000013",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await seedMigrationTenState(dataSource, dialect);
      const stateBeforeMigrationFourteen = await migrationTenState(
        dataSource,
        dialect,
      );
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000014",
        ),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      for (const tableName of [
        "protocol_protection_guard",
        "protocol_record",
        "oauth_client",
        "oauth_signing_key",
        "external_identity",
        "external_identity_transaction",
      ]) {
        await expect(namespacedTableExists(
          dataSource,
          namespace,
          tableName,
        )).resolves.toBe(true);
      }

      const now = new Date("2026-07-23T12:00:00.000Z");
      await dataSource.getRepository("ReserbaseOAuthClient").insert({
        clientId: "migration-14-client",
        clientType: "CONFIDENTIAL",
        redirectUris: "[]",
        grantTypes: '["client_credentials"]',
        scopes: '["api:read"]',
        clientSecretHash: "$argon2id$redacted",
        protectedClientSecret: "protected-client-secret",
        protectionKeyId: "protection-key",
        createdAt: now,
        updatedAt: now,
        revokedAt: null,
      });
      await dataSource.getRepository("ReserbaseOAuthSigningKey").insert({
        keyId: "migration-14-signing-key",
        publicJwk: '{"kty":"EC"}',
        protectedPrivateJwk: "protected-private-key",
        protectionKeyId: "protection-key",
        createdAt: now,
        activatedAt: now,
        retireAfter: null,
        revokedAt: null,
      });
      await dataSource.getRepository("ReserbaseExternalIdentity").insert({
        externalIdentityId: "migration-14-external",
        issuer: "https://issuer.example.test",
        subjectKey: "subject-key",
        principalId: "system-records-principal",
        createdAt: now,
        revokedAt: null,
      });
      await dataSource.getRepository(
        "ReserbaseExternalIdentityTransaction",
      ).insert({
        transactionId: "migration-14-transaction",
        stateKey: "state-key",
        nonceKey: "nonce-key",
        providerId: "provider",
        redirectUri: "https://client.example.test/callback",
        createdAt: now,
        expiresAt: new Date("2026-07-23T12:10:00.000Z"),
        consumedAt: null,
      });
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationFourteen,
      );

      await dataSource.undoLastMigration();
      for (const tableName of [
        "oauth_client",
        "oauth_signing_key",
        "external_identity",
        "external_identity_transaction",
      ]) {
        await expect(namespacedTableExists(
          dataSource,
          namespace,
          tableName,
        )).resolves.toBe(false);
      }
      for (const tableName of [
        "protocol_protection_guard",
        "protocol_record",
      ]) {
        await expect(namespacedTableExists(
          dataSource,
          namespace,
          tableName,
        )).resolves.toBe(dialect === "sqlite");
      }
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "principal_credential",
      )).resolves.toBe(true);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationFourteen,
      );

      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(
        dataSource.getRepository("ReserbaseOAuthClient").count(),
      ).resolves.toBe(0);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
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
  ])("applies and reverses %s migration 15 exchange credentials", async (
    dialect,
  ) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000014",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await seedMigrationTenState(dataSource, dialect);
      const stateBeforeMigrationFifteen = await migrationTenState(
        dataSource,
        dialect,
      );
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000015",
        ),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      for (const tableName of [
        "api_credential",
        "application_password",
      ]) {
        await expect(namespacedTableExists(
          dataSource,
          namespace,
          tableName,
        )).resolves.toBe(true);
      }
      assertStageFourCredentialStorage(
        await stageFourCredentialTables(dataSource),
      );
      const now = new Date("2026-07-23T12:00:00.000Z");
      await dataSource.getRepository("ReserbaseApiCredential").insert({
        credentialId: "migration-15-api",
        organizationId: "system-records-organization",
        principalId: "system-records-principal",
        subjectKind: "USER",
        label: "Migration API",
        secretHash: "api-hash",
        scopes: '["booking:read"]',
        createdAt: now,
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
      });
      await dataSource.getRepository(
        "ReserbaseApplicationPassword",
      ).insert({
        applicationPasswordId: "migration-15-caldav",
        organizationId: "system-records-organization",
        principalId: "system-records-principal",
        label: "Migration CalDAV",
        secretHash: "caldav-hash",
        scopes: '["calendar:read","calendar:write"]',
        createdAt: now,
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
      });
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationFifteen,
      );

      await dataSource.undoLastMigration();
      for (const tableName of [
        "api_credential",
        "application_password",
      ]) {
        await expect(namespacedTableExists(
          dataSource,
          namespace,
          tableName,
        )).resolves.toBe(false);
      }
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "oauth_client",
      )).resolves.toBe(true);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationFifteen,
      );

      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(
        dataSource.getRepository("ReserbaseApiCredential").count(),
      ).resolves.toBe(0);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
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
  ])("applies and reverses %s migration 16 calendar projection", async (
    dialect,
  ) => {
    const fixture = await createDatabaseFixture(fixtureDialect(dialect));
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    );
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000015",
        ),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await seedMigrationTenState(dataSource, dialect);
      const stateBeforeMigrationSixteen = await migrationTenState(
        dataSource,
        dialect,
      );
      await dataSource.destroy();

      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: migrationsThroughOrdinal(
          configuration.migrations,
          "0000000000016",
        ),
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      for (const tableName of [
        "calendar_object",
        "calendar_sync_change",
      ]) {
        await expect(namespacedTableExists(
          dataSource,
          namespace,
          tableName,
        )).resolves.toBe(true);
      }
      const now = new Date("2026-07-23T13:00:00.000Z");
      await dataSource.getRepository("ReserbaseCalendarObject").insert({
        bookingId: "calendar-booking",
        content: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
        etag: "\"calendar-etag\"",
        href: "/dav/calendars/system-records-principal/bookings/object.ics",
        organizationId: "system-records-organization",
        principalId: "system-records-principal",
        sequence: 0,
        uid: "calendar-booking@reserbase.test",
        updatedAt: now,
      });
      await dataSource.getRepository("ReserbaseCalendarSyncChange").insert({
        changedAt: now,
        deleted: false,
        etag: "\"calendar-etag\"",
        href: "/dav/calendars/system-records-principal/bookings/object.ics",
        organizationId: "system-records-organization",
        principalId: "system-records-principal",
        sequence: 1,
      });
      await expect(
        dataSource.getRepository("ReserbaseCalendarObject")
          .findOneByOrFail({ bookingId: "calendar-booking" }),
      ).resolves.toMatchObject({ sequence: 0, updatedAt: now });
      await expect(
        dataSource.getRepository("ReserbaseCalendarSyncChange")
          .findOneByOrFail({ sequence: 1 }),
      ).resolves.toMatchObject({ deleted: false, etag: "\"calendar-etag\"" });
      await expect(createTypeOrmCalendarRepository(dataSource).withObjectLock({
        href: "/dav/calendars/system-records-principal/bookings/object.ics",
        organizationId: "system-records-organization",
        principalId: "system-records-principal",
      }, async () => "locked")).resolves.toBe("locked");
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationSixteen,
      );

      await dataSource.undoLastMigration();
      for (const tableName of [
        "calendar_object",
        "calendar_sync_change",
      ]) {
        await expect(namespacedTableExists(
          dataSource,
          namespace,
          tableName,
        )).resolves.toBe(false);
      }
      await expect(namespacedTableExists(
        dataSource,
        namespace,
        "application_password",
      )).resolves.toBe(true);
      await expect(migrationTenState(dataSource, dialect)).resolves.toEqual(
        stateBeforeMigrationSixteen,
      );

      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await expect(
        dataSource.getRepository("ReserbaseCalendarObject").count(),
      ).resolves.toBe(0);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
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
  ])("applies and reads the %s proof and verifies the rollback boundary", async (dialect) => {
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

      expect(migrationOrdinals(applied.map(({ name }) => name))).toEqual(
        expectedMigrationOrdinals(dialect),
      );
      expect(await proofTableExists(dataSource, namespace)).toBe(true);
      expect(await postgresSchemaExists(dataSource, namespace)).not.toBe(false);

      const proofEntity = configuration.entities[0];
      const repository = dataSource.getRepository(proofEntity);
      await repository.insert({ id: "proof-row", value: dialect });

      await expect(repository.findOneByOrFail({ id: "proof-row" })).resolves
        .toMatchObject({ value: dialect });

      await expectParticipantCapacityRollbackBoundary(dataSource, dialect);
      expect(await proofTableExists(dataSource, namespace)).toBe(true);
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

  test.each<"mysql-database" | "mysql-prefix">([
    "mysql-database",
    "mysql-prefix",
  ])("preflights all %s Stage 1 target tables before DDL", async (dialect) => {
    const fixture = await createDatabaseFixture("mysql");
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    ) as Extract<DatabaseNamespace, { dialect: "mysql" }>;
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const collisionTable = namespaceTableName(namespace, "resource");
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: [configuration.migrations[0]!],
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      expect([...mysqlTenancyCatalogConstraintNames(namespace)].sort())
        .toEqual(mysqlMetadataStageOneConstraintNames(dataSource, namespace));
      await dataSource.query(
        `CREATE TABLE ${mysqlTablePath(namespace, collisionTable)} (`
          + `\`collision_marker\` integer NOT NULL) ENGINE=InnoDB`,
      );
      await dataSource.destroy();

      dataSource = fixture.createDataSource(configuration);
      await dataSource.initialize();

      await expect(dataSource.runMigrations()).rejects.toThrow(
        `Stage 1 tenancy catalog target tables already exist: ${collisionTable}`,
      );
      expect(await mysqlStageOneTables(dataSource, namespace))
        .toEqual([collisionTable]);
      expect(await namespaceMigrationNames(dataSource)).toHaveLength(1);
      expect(await namespaceMigrationNames(dataSource)).not.toContainEqual(
        expect.stringContaining("ReserbaseTenancyCatalog_"),
      );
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

  test.each<"mysql-database" | "mysql-prefix">([
    "mysql-database",
    "mysql-prefix",
  ])("preflights all %s Stage 1 constraint names before DDL", async (dialect) => {
    const fixture = await createDatabaseFixture("mysql");
    const namespace = matrixNamespace(
      dialect,
      fixture.namespaceDatabaseName,
      "applied",
    ) as Extract<DatabaseNamespace, { dialect: "mysql" }>;
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const hostTable = "unrelated_constraint_host";
    const collisionConstraint = tenancySchemaObjectName(
      namespace,
      "ck_resource_capacity",
    );
    let dataSource: DataSource | undefined;

    try {
      dataSource = fixture.createDataSource({
        ...configuration,
        migrations: [configuration.migrations[0]!],
      });
      await dataSource.initialize();
      await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
      await dataSource.query(
        `CREATE TABLE ${mysqlTablePath(namespace, hostTable)} (`
          + `\`value\` integer NOT NULL, `
          + `CONSTRAINT \`${collisionConstraint}\` CHECK (\`value\` > 0)`
          + `) ENGINE=InnoDB`,
      );
      await dataSource.destroy();

      dataSource = fixture.createDataSource(configuration);
      await dataSource.initialize();

      await expect(dataSource.runMigrations()).rejects.toThrow(
        `Stage 1 tenancy catalog constraint names already exist: `
          + collisionConstraint,
      );
      expect(await mysqlStageOneTables(dataSource, namespace)).toEqual([]);
      expect(await mysqlConstraintOwners(
        dataSource,
        namespace,
        collisionConstraint,
      )).toEqual([{
        table_name: hostTable,
        constraint_name: collisionConstraint,
      }]);
      expect(await namespaceMigrationNames(dataSource)).toHaveLength(1);
      expect(await namespaceMigrationNames(dataSource)).not.toContainEqual(
        expect.stringContaining("ReserbaseTenancyCatalog_"),
      );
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

      expect(migrationOrdinals(await namespaceMigrationNames(dataSource))).toEqual(
        expectedMigrationOrdinals(dialect),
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
      expect(migrationOrdinals(await namespaceMigrationNames(dataSource))).toEqual(
        expectedMigrationOrdinals(dialect),
      );

      await expectParticipantCapacityRollbackBoundary(dataSource, dialect);
      expect(await proofTableExists(dataSource, appliedNamespace)).toBe(true);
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
