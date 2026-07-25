import {
  DataSource,
  EntitySchema,
  getMetadataArgsStorage,
  type EntitySchemaOptions,
} from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createReserbaseEntities,
  createReserbaseMigrations,
  type DatabaseNamespaceConfig,
} from "../src/index.js";

type SchemaOptions = EntitySchemaOptions<Record<string, unknown>>;

const stageOneEntities = [
  ["ReserbaseOrganization", "organization"],
  ["ReserbasePrincipal", "principal"],
  ["ReserbasePrincipalSystemRole", "principal_system_role"],
  ["ReserbaseScopeNode", "scope_node"],
  ["ReserbaseScopeAncestry", "scope_ancestry"],
  ["ReserbaseMembership", "membership"],
  ["ReserbaseMembershipScopeAssignment", "membership_scope_assignment"],
  ["ReserbaseResource", "resource"],
  ["ReserbaseResourceScopeAssignment", "resource_scope_assignment"],
  ["ReserbaseResourcePool", "resource_pool"],
  ["ReserbaseResourcePoolMembership", "resource_pool_membership"],
  ["ReserbaseService", "service"],
  ["ReserbaseServiceOffering", "service_offering"],
  ["ReserbasePolicyAssignment", "policy_assignment"],
] as const;

const tenantKeys = new Map<string, readonly string[]>([
  ["ReserbaseOrganization", ["organizationId"]],
  ["ReserbaseScopeNode", ["organizationId", "scopeNodeId"]],
  ["ReserbaseScopeAncestry", [
    "organizationId",
    "ancestorScopeNodeId",
    "descendantScopeNodeId",
  ]],
  ["ReserbaseMembership", ["organizationId", "membershipId"]],
  ["ReserbaseMembershipScopeAssignment", [
    "organizationId",
    "membershipId",
    "scopeNodeId",
  ]],
  ["ReserbaseResource", ["organizationId", "resourceId"]],
  ["ReserbaseResourceScopeAssignment", [
    "organizationId",
    "resourceId",
    "scopeNodeId",
  ]],
  ["ReserbaseResourcePool", ["organizationId", "resourcePoolId"]],
  ["ReserbaseResourcePoolMembership", [
    "organizationId",
    "resourcePoolId",
    "resourceId",
  ]],
  ["ReserbaseService", ["organizationId", "serviceId"]],
  ["ReserbaseServiceOffering", ["organizationId", "serviceOfferingId"]],
  ["ReserbasePolicyAssignment", [
    "organizationId",
    "ownerKind",
    "ownerId",
    "policyKey",
  ]],
]);

const tenantRelations = new Map<string, readonly (readonly string[])[]>([
  ["ReserbaseScopeNode", [["organizationId", "parentScopeNodeId"]]],
  ["ReserbaseScopeAncestry", [
    ["organizationId", "ancestorScopeNodeId"],
    ["organizationId", "descendantScopeNodeId"],
  ]],
  ["ReserbaseMembershipScopeAssignment", [
    ["organizationId", "membershipId"],
    ["organizationId", "scopeNodeId"],
  ]],
  ["ReserbaseResource", [["organizationId", "primaryScopeNodeId"]]],
  ["ReserbaseResourceScopeAssignment", [
    ["organizationId", "resourceId"],
    ["organizationId", "scopeNodeId"],
  ]],
  ["ReserbaseResourcePoolMembership", [
    ["organizationId", "resourcePoolId"],
    ["organizationId", "resourceId"],
  ]],
  ["ReserbaseServiceOffering", [
    ["organizationId", "serviceId"],
    ["organizationId", "scopeNodeId"],
  ]],
]);

function optionsByName(config: DatabaseNamespaceConfig) {
  const entities = createReserbaseEntities(createDatabaseNamespace(config));
  return {
    entities,
    options: new Map(
      entities.map((entity) => [entity.options.name, entity.options as SchemaOptions]),
    ),
  };
}

function primaryOrUniqueColumns(options: SchemaOptions) {
  const primary = Object.entries(options.columns)
    .filter(([, column]) => column?.primary === true)
    .map(([property]) => property);
  const unique = (options.uniques ?? []).flatMap((entry) => (
    Array.isArray(entry.columns) ? [entry.columns] : []
  ));

  return [primary, ...unique];
}

function globalMetadataArrayLengths() {
  return Object.fromEntries(
    Object.entries(getMetadataArgsStorage())
      .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
      .map(([name, values]) => [name, values.length]),
  );
}

function migrationVersion(Migration: ReturnType<typeof createReserbaseMigrations>[number]) {
  const name = new Migration().name;
  if (name === undefined) {
    throw new Error("Reserbase migrations must have stable names");
  }
  return name.slice(-13);
}

async function sqliteTableNames(dataSource: DataSource) {
  const rows = await dataSource.query(
    `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`,
  ) as Array<{ name: string }>;
  return rows.map(({ name }) => name);
}

async function sqlitePrimaryKey(dataSource: DataSource, tableName: string) {
  const rows = await dataSource.query(
    `PRAGMA table_info("${tableName}")`,
  ) as Array<{ name: string; pk: number }>;
  return rows
    .filter(({ pk }) => pk > 0)
    .sort((left, right) => left.pk - right.pk)
    .map(({ name }) => name);
}

async function sqliteIndexColumns(dataSource: DataSource, tableName: string) {
  const indices = await dataSource.query(
    `PRAGMA index_list("${tableName}")`,
  ) as Array<{ name: string }>;
  const columns: string[][] = [];
  for (const index of indices) {
    const entries = await dataSource.query(
      `PRAGMA index_info("${index.name}")`,
    ) as Array<{ name: string; seqno: number }>;
    columns.push(entries
      .sort((left, right) => left.seqno - right.seqno)
      .map(({ name }) => name));
  }
  return columns;
}

async function sqliteForeignKeyColumns(dataSource: DataSource, tableName: string) {
  const rows = await dataSource.query(
    `PRAGMA foreign_key_list("${tableName}")`,
  ) as Array<{ id: number; seq: number; from: string }>;
  const grouped = new Map<number, Array<{ seq: number; from: string }>>();
  for (const row of rows) {
    const entries = grouped.get(row.id) ?? [];
    entries.push(row);
    grouped.set(row.id, entries);
  }
  return [...grouped.values()].map((entries) => entries
    .sort((left, right) => left.seq - right.seq)
    .map(({ from }) => from));
}

describe("tenancy entity schemas", () => {
  test.each([
    [
      "PostgreSQL schema",
      { dialect: "postgres", schema: "reservation_core" },
      { schema: "reservation_core", database: undefined, prefix: "" },
    ],
    [
      "MySQL database",
      { dialect: "mysql", database: "reservation_core" },
      { schema: undefined, database: "reservation_core", prefix: "" },
    ],
    [
      "MySQL prefix",
      { dialect: "mysql", tablePrefix: "tenant_" },
      { schema: undefined, database: undefined, prefix: "tenant_" },
    ],
    [
      "SQLite prefix",
      { dialect: "sqlite", tablePrefix: "tenant_" },
      { schema: undefined, database: undefined, prefix: "tenant_" },
    ],
  ] as const)("applies the %s namespace to all 14 Stage 1 entities", (
    _label,
    config,
    expected,
  ) => {
    const { entities, options } = optionsByName(config);

    expect(Object.isFrozen(entities)).toBe(true);
    expect(stageOneEntities).toHaveLength(14);
    for (const [entityName, baseTableName] of stageOneEntities) {
      expect(options.get(entityName)).toMatchObject({
        name: entityName,
        tableName: `${expected.prefix}${baseTableName}`,
      });
      expect(options.get(entityName)?.schema).toBe(expected.schema);
      expect(options.get(entityName)?.database).toBe(expected.database);
    }
  });

  test("uses globally unique entity names and composite tenant keys", () => {
    const namespace = createDatabaseNamespace({ dialect: "sqlite" });
    const entities = createReserbaseEntities(namespace);
    const names = entities.map(({ options }) => options.name);
    const options = new Map(
      entities.map((entity) => [entity.options.name, entity.options as SchemaOptions]),
    );

    expect(new Set(names).size).toBe(names.length);
    for (const [entityName, expectedColumns] of tenantKeys) {
      const entityOptions = options.get(entityName);
      expect(entityOptions, `${entityName} must exist`).toBeDefined();
      expect(primaryOrUniqueColumns(entityOptions!)).toContainEqual(expectedColumns);
      expect(entityOptions?.columns.organizationId?.name).toBe("organization_id");
    }
    expect(options.get("ReserbasePrincipal")?.columns.organizationId).toBeUndefined();
    expect(options.get("ReserbasePrincipalSystemRole")?.columns.organizationId)
      .toBeUndefined();
    expect(primaryOrUniqueColumns(options.get("ReserbasePrincipal")!))
      .toContainEqual(["principalId"]);
    expect(primaryOrUniqueColumns(options.get("ReserbasePrincipalSystemRole")!))
      .toContainEqual(["principalId", "role"]);
  });

  test("includes organization_id in every organization-owned relation", () => {
    const { options } = optionsByName({ dialect: "sqlite" });

    for (const entityName of tenantKeys.keys()) {
      if (entityName === "ReserbaseOrganization") {
        continue;
      }
      const actualForeignKeys = (options.get(entityName)?.foreignKeys ?? [])
        .map(({ columnNames }) => columnNames);
      expect(actualForeignKeys, entityName).toContainEqual(["organizationId"]);
    }
    for (const [entityName, expectedForeignKeys] of tenantRelations) {
      const actualForeignKeys = (options.get(entityName)?.foreignKeys ?? [])
        .map(({ columnNames }) => columnNames);
      for (const expectedColumns of expectedForeignKeys) {
        expect(actualForeignKeys, entityName).toContainEqual(expectedColumns);
      }
    }

    const membershipForeignKeys = options.get("ReserbaseMembership")?.foreignKeys;
    expect(membershipForeignKeys).toContainEqual(expect.objectContaining({
      columnNames: ["principalId"],
      referencedColumnNames: ["principalId"],
      target: "ReserbasePrincipal",
    }));
  });

  test("keeps synchronization disabled and leaves host metadata untouched", () => {
    const hostEntity = new EntitySchema({
      name: "HostStageOneRecord",
      tableName: "host_stage_one_record",
      columns: { id: { type: String, primary: true } },
    });
    const hostOptions = { ...hostEntity.options, columns: hostEntity.options.columns };
    const globalMetadataBefore = globalMetadataArrayLengths();

    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({ dialect: "sqlite" }),
    );

    expect(configuration.synchronize).toBe(false);
    expect(Object.isFrozen(configuration)).toBe(true);
    expect(Object.isFrozen(configuration.entities)).toBe(true);
    expect(hostEntity.options).toEqual(hostOptions);
    expect(globalMetadataArrayLengths()).toEqual(globalMetadataBefore);
  });

  test.each([
    [{ dialect: "postgres", schema: "reservation_core" }, ["0000000000001", "0000000000003"]],
    [{ dialect: "mysql", tablePrefix: "tenant_" }, ["0000000000001", "0000000000003"]],
    [{ dialect: "sqlite", tablePrefix: "tenant_" }, [
      "0000000000001",
      "0000000000002",
      "0000000000003",
    ]],
  ] as const)("orders the Stage 1 migration for %j", (config, expectedOrder) => {
    const names = createReserbaseMigrations(createDatabaseNamespace(config))
      .map(migrationVersion);

    expect(names).toEqual(expectedOrder);
  });

  test("applies and reverses all 14 SQLite tenancy tables after protocol persistence", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "tenant_",
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      ...configuration,
    });

    await dataSource.initialize();
    try {
      const applied = await dataSource.runMigrations();
      expect(applied.map(({ name }) => name.slice(-13))).toEqual([
        "0000000000001",
        "0000000000002",
        "0000000000003",
      ]);

      const expectedTableNames = stageOneEntities
        .map(([, tableName]) => `tenant_${tableName}`);
      expect(await sqliteTableNames(dataSource)).toEqual(
        expect.arrayContaining(expectedTableNames),
      );

      const expectedPrimaryKeys = new Map([
        ["organization", ["organization_id"]],
        ["principal", ["principal_id"]],
        ["principal_system_role", ["principal_id", "role"]],
        ["scope_node", ["organization_id", "scope_node_id"]],
        ["scope_ancestry", [
          "organization_id",
          "ancestor_scope_node_id",
          "descendant_scope_node_id",
        ]],
        ["membership", ["organization_id", "membership_id"]],
        ["membership_scope_assignment", [
          "organization_id",
          "membership_id",
          "scope_node_id",
        ]],
        ["resource", ["organization_id", "resource_id"]],
        ["resource_scope_assignment", [
          "organization_id",
          "resource_id",
          "scope_node_id",
        ]],
        ["resource_pool", ["organization_id", "resource_pool_id"]],
        ["resource_pool_membership", [
          "organization_id",
          "resource_pool_id",
          "resource_id",
        ]],
        ["service", ["organization_id", "service_id"]],
        ["service_offering", ["organization_id", "service_offering_id"]],
        ["policy_assignment", [
          "organization_id",
          "owner_kind",
          "owner_id",
          "policy_key",
        ]],
      ]);
      for (const [tableName, columns] of expectedPrimaryKeys) {
        await expect(sqlitePrimaryKey(dataSource, `tenant_${tableName}`))
          .resolves.toEqual(columns);
      }

      const expectedLookupIndices = new Map([
        ["scope_node", [["organization_id", "parent_scope_node_id"]]],
        ["scope_ancestry", [
          ["organization_id", "ancestor_scope_node_id", "depth"],
          ["organization_id", "descendant_scope_node_id", "depth"],
        ]],
        ["membership", [["organization_id", "principal_id"]]],
        ["membership_scope_assignment", [[
          "organization_id",
          "scope_node_id",
          "membership_id",
        ]]],
        ["resource", [["organization_id", "primary_scope_node_id"]]],
        ["resource_scope_assignment", [[
          "organization_id",
          "scope_node_id",
          "resource_id",
        ]]],
        ["resource_pool_membership", [[
          "organization_id",
          "resource_id",
          "resource_pool_id",
        ]]],
        ["service_offering", [
          ["organization_id", "service_id"],
          ["organization_id", "scope_node_id"],
        ]],
        ["policy_assignment", [[
          "organization_id",
          "owner_kind",
          "owner_id",
        ]]],
      ]);
      for (const [tableName, expectedIndices] of expectedLookupIndices) {
        const actualIndices = await sqliteIndexColumns(
          dataSource,
          `tenant_${tableName}`,
        );
        for (const expectedColumns of expectedIndices) {
          expect(actualIndices, tableName).toContainEqual(expectedColumns);
        }
      }

      const expectedTenantForeignKeys = new Map([
        ["scope_node", [
          ["organization_id"],
          ["organization_id", "parent_scope_node_id"],
        ]],
        ["scope_ancestry", [
          ["organization_id"],
          ["organization_id", "ancestor_scope_node_id"],
          ["organization_id", "descendant_scope_node_id"],
        ]],
        ["membership", [["organization_id"]]],
        ["membership_scope_assignment", [
          ["organization_id"],
          ["organization_id", "membership_id"],
          ["organization_id", "scope_node_id"],
        ]],
        ["resource", [
          ["organization_id"],
          ["organization_id", "primary_scope_node_id"],
        ]],
        ["resource_scope_assignment", [
          ["organization_id"],
          ["organization_id", "resource_id"],
          ["organization_id", "scope_node_id"],
        ]],
        ["resource_pool", [["organization_id"]]],
        ["resource_pool_membership", [
          ["organization_id"],
          ["organization_id", "resource_pool_id"],
          ["organization_id", "resource_id"],
        ]],
        ["service", [["organization_id"]]],
        ["service_offering", [
          ["organization_id"],
          ["organization_id", "service_id"],
          ["organization_id", "scope_node_id"],
        ]],
        ["policy_assignment", [["organization_id"]]],
      ]);
      for (const [tableName, expectedForeignKeys] of expectedTenantForeignKeys) {
        const actualForeignKeys = await sqliteForeignKeyColumns(
          dataSource,
          `tenant_${tableName}`,
        );
        for (const expectedColumns of expectedForeignKeys) {
          expect(actualForeignKeys, tableName).toContainEqual(expectedColumns);
        }
      }

      await dataSource.query(
        `INSERT INTO "tenant_organization" VALUES ('org', 'Org', 'ACTIVE')`,
      );
      await dataSource.query(
        `INSERT INTO "tenant_scope_node" VALUES (`
          + `'org', 'scope', 'Scope', 'LOCATION', NULL, 'ACTIVE')`,
      );
      await expect(dataSource.query(
        `INSERT INTO "tenant_resource" VALUES (`
          + `'org', 'invalid-finite', 'scope', 'Resource', 'VALUE', 0, 'ACTIVE')`,
      )).rejects.toThrow();
      await expect(dataSource.query(
        `INSERT INTO "tenant_resource" VALUES (`
          + `'org', 'invalid-fraction', 'scope', 'Resource', 'VALUE', 1.5, 'ACTIVE')`,
      )).rejects.toThrow();
      await expect(dataSource.query(
        `INSERT INTO "tenant_resource" VALUES (`
          + `'org', 'invalid-unlimited', 'scope', 'Resource', 'UNLIMITED', 1, 'ACTIVE')`,
      )).rejects.toThrow();
      await expect(dataSource.query(
        `INSERT INTO "tenant_policy_assignment" VALUES (`
          + `'org', 'ORGANIZATION', 'org', 'lead-time', 'VALUE', NULL)`,
      )).rejects.toThrow();
      await expect(dataSource.query(
        `INSERT INTO "tenant_policy_assignment" VALUES (`
          + `'org', 'ORGANIZATION', 'org', 'lead-time', 'INHERIT', '{}')`,
      )).rejects.toThrow();

      await dataSource.undoLastMigration();

      const tablesAfterDown = await sqliteTableNames(dataSource);
      expect(tablesAfterDown).toContain("tenant_protocol_record");
      expect(tablesAfterDown).toContain("tenant_protocol_protection_guard");
      for (const tableName of expectedTableNames) {
        expect(tablesAfterDown).not.toContain(tableName);
      }
    } finally {
      await dataSource.destroy();
    }
  });
});
