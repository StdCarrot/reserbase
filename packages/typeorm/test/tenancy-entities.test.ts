import {
  DataSource,
  EntitySchema,
  getMetadataArgsStorage,
  type EntitySchemaOptions,
  type QueryRunner,
} from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createReserbaseEntities,
  createReserbaseMigrations,
  type DatabaseNamespaceConfig,
} from "../src/index.js";
import { tenancySchemaObjectName } from "../src/entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../src/namespace-fingerprint.js";
import {
  createMysqlAuditIdempotencyMigration,
} from "../src/migrations/mysql/0000000000004-audit-idempotency.js";
import {
  createPostgresAuditIdempotencyMigration,
} from "../src/migrations/postgres/0000000000004-audit-idempotency.js";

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
  ["ReserbaseAuditEntry", "audit_entry"],
  ["ReserbaseIdempotencyRecord", "idempotency_record"],
] as const;

const reservationEntities = [
  ["ReserbaseScheduleRule", "schedule_rule"],
  ["ReserbaseScheduleException", "schedule_exception"],
  ["ReserbaseBooking", "booking"],
  ["ReserbaseBookingAllocation", "booking_allocation"],
  ["ReserbaseInventoryGuard", "inventory_guard"],
  ["ReserbaseOccurrence", "occurrence"],
  ["ReserbaseResourceRequirement", "resource_requirement"],
  [
    "ReserbaseResourceRequirementEligibility",
    "resource_requirement_eligibility",
  ],
  ["ReserbaseOfferingAssignmentPolicy", "offering_assignment_policy"],
  ["ReserbaseBookingSeries", "booking_series"],
  ["ReserbaseBookingOccurrenceOverride", "booking_occurrence_override"],
  ["ReserbaseWaitlistEntry", "waitlist_entry"],
] as const;

const systemOperationEntities = [
  ["ReserbaseSystemAuditEntry", "system_audit_entry"],
  ["ReserbaseSystemIdempotencyRecord", "system_idempotency_record"],
  ["ReserbaseRateLimitBucket", "rate_limit_bucket"],
] as const;

const authEntities = [
  ["ReserbasePrincipalCredential", "principal_credential"],
  ["ReserbaseAuthSession", "auth_session"],
  ["ReserbaseRecoveryCode", "recovery_code"],
] as const;

const protocolConfigurationEntities = [
  ["ReserbaseOAuthClient", "oauth_client"],
  ["ReserbaseOAuthSigningKey", "oauth_signing_key"],
  ["ReserbaseExternalIdentity", "external_identity"],
  [
    "ReserbaseExternalIdentityTransaction",
    "external_identity_transaction",
  ],
] as const;

const exchangeCredentialEntities = [
  ["ReserbaseApiCredential", "api_credential"],
  ["ReserbaseApplicationPassword", "application_password"],
] as const;

const calendarProjectionEntities = [
  ["ReserbaseCalendarObject", "calendar_object"],
  ["ReserbaseCalendarSyncChange", "calendar_sync_change"],
] as const;

const calendarSyncStateEntity = [
  "ReserbaseCalendarSyncState", "calendar_sync_state",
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
  ["ReserbaseAuditEntry", ["organizationId", "auditEntryId"]],
  ["ReserbaseIdempotencyRecord", [
    "organizationId",
    "principalId",
    "operation",
    "route",
    "keyDigest",
  ]],
  ["ReserbaseApiCredential", ["organizationId", "credentialId"]],
  [
    "ReserbaseApplicationPassword",
    ["organizationId", "applicationPasswordId"],
  ],
  ["ReserbaseScheduleRule", ["organizationId", "ownerKind", "ownerId"]],
  ["ReserbaseScheduleException", [
    "organizationId",
    "ownerKind",
    "ownerId",
    "localDate",
  ]],
  ["ReserbaseBooking", ["organizationId", "bookingId"]],
  ["ReserbaseBookingAllocation", [
    "organizationId",
    "bookingAllocationId",
  ]],
  ["ReserbaseInventoryGuard", [
    "organizationId",
    "targetKind",
    "targetId",
    "localDate",
  ]],
  ["ReserbaseOccurrence", ["organizationId", "occurrenceId"]],
  ["ReserbaseResourceRequirement", [
    "organizationId",
    "resourceRequirementId",
  ]],
  ["ReserbaseResourceRequirementEligibility", [
    "organizationId",
    "resourceRequirementId",
    "resourceId",
  ]],
  ["ReserbaseOfferingAssignmentPolicy", [
    "organizationId",
    "serviceOfferingId",
  ]],
  ["ReserbaseBookingSeries", ["organizationId", "bookingSeriesId"]],
  ["ReserbaseBookingOccurrenceOverride", [
    "organizationId",
    "overrideId",
  ]],
  ["ReserbaseWaitlistEntry", [
    "organizationId",
    "waitlistEntryId",
  ]],
  ["ReserbaseCalendarObject", [
    "organizationId",
    "principalId",
    "href",
  ]],
  ["ReserbaseCalendarSyncChange", [
    "organizationId",
    "principalId",
    "sequence",
  ]],
  [calendarSyncStateEntity[0], ["organizationId", "principalId"]],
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
  ["ReserbaseScheduleException", [[
    "organizationId",
    "ownerKind",
    "ownerId",
  ]]],
  ["ReserbaseBooking", [
    ["organizationId", "serviceOfferingId"],
    ["organizationId", "scopeNodeId"],
    ["organizationId", "bookingSeriesId"],
  ]],
  ["ReserbaseBookingAllocation", [
    ["organizationId", "bookingId"],
    ["organizationId", "resourceRequirementId"],
  ]],
  ["ReserbaseOccurrence", [
    ["organizationId", "serviceOfferingId"],
    ["organizationId", "scopeNodeId"],
  ]],
  ["ReserbaseResourceRequirement", [
    ["organizationId", "serviceOfferingId"],
    ["organizationId", "targetResourceId"],
    ["organizationId", "targetResourcePoolId"],
  ]],
  ["ReserbaseResourceRequirementEligibility", [
    ["organizationId", "resourceRequirementId"],
    ["organizationId", "resourceId"],
  ]],
  ["ReserbaseOfferingAssignmentPolicy", [[
    "organizationId",
    "serviceOfferingId",
  ]]],
  ["ReserbaseBookingSeries", [
    ["organizationId", "serviceOfferingId"],
    ["organizationId", "scopeNodeId"],
  ]],
  ["ReserbaseBookingOccurrenceOverride", [[
    "organizationId",
    "bookingSeriesId",
  ]]],
  ["ReserbaseWaitlistEntry", [
    ["organizationId", "serviceOfferingId"],
    ["organizationId", "scopeNodeId"],
    ["organizationId", "occurrenceId"],
    ["organizationId", "bookingSeriesId"],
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
  ] as const)("applies the %s namespace to every repository entity", (
    _label,
    config,
    expected,
  ) => {
    const { entities, options } = optionsByName(config);

    expect(Object.isFrozen(entities)).toBe(true);
    expect(stageOneEntities).toHaveLength(16);
    expect(reservationEntities).toHaveLength(12);
    expect(systemOperationEntities).toHaveLength(3);
    expect(authEntities).toHaveLength(3);
    expect(protocolConfigurationEntities).toHaveLength(4);
    expect(exchangeCredentialEntities).toHaveLength(2);
    expect(calendarProjectionEntities).toHaveLength(2);
    for (const entityGroup of [
      stageOneEntities,
      reservationEntities,
      systemOperationEntities,
      authEntities,
      protocolConfigurationEntities,
      exchangeCredentialEntities,
      calendarProjectionEntities,
      [calendarSyncStateEntity],
      [
        ["ReserbaseBookingDeliveryEffect", "booking_delivery_effect"],
        ["ReserbaseWebhookSecretRetirement", "webhook_secret_retirement"],
      ],
    ]) {
      for (const [entityName, baseTableName] of entityGroup) {
        expect(options.get(entityName)).toMatchObject({
          name: entityName,
          tableName: `${expected.prefix}${baseTableName}`,
        });
        expect(options.get(entityName)?.schema).toBe(expected.schema);
        expect(options.get(entityName)?.database).toBe(expected.database);
      }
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
    for (const [entityName] of systemOperationEntities) {
      expect(options.get(entityName)?.columns.organizationId).toBeUndefined();
    }
    expect(primaryOrUniqueColumns(
      options.get("ReserbaseSystemIdempotencyRecord")!,
    )).toContainEqual(["principalId", "operationId", "keyDigest"]);
  });

  test.each([
    [
      { dialect: "postgres", schema: "reservation_core" },
      "timestamptz",
      undefined,
    ],
    [
      { dialect: "mysql", tablePrefix: "tenant_" },
      "datetime",
      3,
    ],
    [
      { dialect: "sqlite", tablePrefix: "tenant_" },
      "datetime",
      undefined,
    ],
  ] as const)(
    "matches migration 4 timestamp columns for %j",
    (config, expectedType, expectedPrecision) => {
      const { options } = optionsByName(config);
      const auditColumns = options.get("ReserbaseAuditEntry")?.columns;
      const idempotencyColumns = options.get(
        "ReserbaseIdempotencyRecord",
      )?.columns;

      const timestampColumns = [
        auditColumns?.timestamp,
        idempotencyColumns?.createdAt,
        idempotencyColumns?.expiresAt,
        options.get("ReserbaseSystemAuditEntry")?.columns.timestamp,
        options.get("ReserbaseSystemIdempotencyRecord")?.columns.createdAt,
        options.get("ReserbaseSystemIdempotencyRecord")?.columns.expiresAt,
      ];
      for (const column of timestampColumns) {
        expect(column?.type).toBe(expectedType);
        expect(column?.precision).toBe(expectedPrecision);
      }
    },
  );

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
    [{ dialect: "postgres", schema: "reservation_core" }, [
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
    ]],
    [{ dialect: "mysql", tablePrefix: "tenant_" }, [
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
    ]],
    [{ dialect: "sqlite", tablePrefix: "tenant_" }, [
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
    ]],
  ] as const)("orders the current migrations for %j", (config, expectedOrder) => {
    const namespace = createDatabaseNamespace(config);
    const migrations = createReserbaseMigrations(namespace);
    const names = migrations.map(migrationVersion);

    expect(names).toEqual(expectedOrder);
    const fingerprint = databaseNamespaceFingerprint(namespace);
    const PaymentsMigration = migrations.find((Migration) => (
      migrationVersion(Migration) === "0000000000021"
    ))!;
    expect(PaymentsMigration.name).toBe("Payments0000000000021");
    expect(new PaymentsMigration().name).toBe(`ReserbasePayments_${fingerprint}_0000000000021`);
    expect(migrations.slice(-3).map((Migration) => new Migration().name)).toEqual([
      `ReserbaseOutboxOriginalDelay_${fingerprint}_0000000000024`,
      `ReserbaseCalendarSyncState_${fingerprint}_0000000000025`,
      `ReserbaseDeliveryMaintenance_${fingerprint}_0000000000026`,
    ]);
  });

  test("names the PostgreSQL idempotency status check deterministically", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "postgres",
      schema: "reservation_core",
    });
    if (namespace.dialect !== "postgres") {
      throw new Error("Expected a PostgreSQL namespace.");
    }
    const queries: string[] = [];
    const queryBuilder = {
      select() {
        return this;
      },
      from() {
        return this;
      },
      async getRawMany() {
        return [];
      },
    };
    const queryRunner = {
      dataSource: {
        options: {},
        driver: {
          schema: undefined,
          database: undefined,
          buildTableName: () => "migrations",
        },
      },
      manager: {
        createQueryBuilder: () => queryBuilder,
      },
      async query(query: string) {
        queries.push(query);
      },
    } as unknown as QueryRunner;

    const Migration = createPostgresAuditIdempotencyMigration(namespace);
    await new Migration().up(queryRunner);
    const idempotencyTable = queries.find((query) => (
      query.includes("CREATE TABLE") && query.includes("idempotency_record")
    ));
    const constraintName = tenancySchemaObjectName(
      namespace,
      "ck_idempotency_status",
    );

    expect(idempotencyTable).toContain(
      `CONSTRAINT "${constraintName}" CHECK (`
        + `"status" IN ('PENDING', 'COMPLETED'))`,
    );
  });

  test("marks MySQL idempotency scope metadata as case-sensitive", () => {
    const { options } = optionsByName({
      dialect: "mysql",
      tablePrefix: "tenant_",
    });
    const columns = options.get("ReserbaseIdempotencyRecord")?.columns;

    expect(columns?.operation?.collation).toBe("utf8mb4_0900_as_cs");
    expect(columns?.route?.collation).toBe("utf8mb4_0900_as_cs");
    expect(options.get("ReserbaseSystemIdempotencyRecord")
      ?.columns.operationId?.collation).toBe("utf8mb4_0900_as_cs");
  });

  test("creates case-sensitive MySQL idempotency scope columns", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "mysql",
      tablePrefix: "tenant_",
    });
    if (namespace.dialect !== "mysql") {
      throw new Error("Expected a MySQL namespace.");
    }
    const queries: string[] = [];
    const queryBuilder = {
      select() {
        return this;
      },
      from() {
        return this;
      },
      async getRawMany() {
        return [];
      },
    };
    const queryRunner = {
      dataSource: {
        options: {},
        driver: {
          schema: undefined,
          database: undefined,
          buildTableName: () => "migrations",
        },
      },
      manager: {
        createQueryBuilder: () => queryBuilder,
      },
      async query(query: string) {
        queries.push(query);
      },
    } as unknown as QueryRunner;

    const Migration = createMysqlAuditIdempotencyMigration(namespace);
    await new Migration().up(queryRunner);
    const idempotencyTable = queries.find((query) => (
      query.includes("CREATE TABLE") && query.includes("idempotency_record")
    ));

    expect(idempotencyTable).toContain(
      "`operation` varchar(128) COLLATE utf8mb4_0900_as_cs NOT NULL",
    );
    expect(idempotencyTable).toContain(
      "`route` varchar(255) COLLATE utf8mb4_0900_as_cs NOT NULL",
    );
  });

  test("applies and reverses the current SQLite schema after protocol persistence", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "tenant_",
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    let dataSource = new DataSource({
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
      ]);

      const expectedStageOneTableNames = stageOneEntities
        .map(([, tableName]) => `tenant_${tableName}`);
      const expectedReservationTableNames = reservationEntities
        .map(([, tableName]) => `tenant_${tableName}`);
      const expectedSystemOperationTableNames = systemOperationEntities
        .map(([, tableName]) => `tenant_${tableName}`);
      const expectedAuthTableNames = authEntities
        .map(([, tableName]) => `tenant_${tableName}`);
      const expectedProtocolConfigurationTableNames =
        protocolConfigurationEntities
          .map(([, tableName]) => `tenant_${tableName}`);
      const expectedExchangeCredentialTableNames =
        exchangeCredentialEntities
          .map(([, tableName]) => `tenant_${tableName}`);
      const expectedCalendarProjectionTableNames =
        calendarProjectionEntities
          .map(([, tableName]) => `tenant_${tableName}`);
      const expectedTableNames = [
        ...expectedStageOneTableNames,
        ...expectedReservationTableNames,
        ...expectedSystemOperationTableNames,
        ...expectedAuthTableNames,
        ...expectedProtocolConfigurationTableNames,
        ...expectedExchangeCredentialTableNames,
        ...expectedCalendarProjectionTableNames,
        `tenant_${calendarSyncStateEntity[1]}`,
      ];
      expect(await sqliteTableNames(dataSource)).toEqual(
        expect.arrayContaining(expectedTableNames),
      );

      expect(await sqliteForeignKeyColumns(dataSource, "tenant_offering_invitation"))
        .toEqual(expect.arrayContaining([
          ["organization_id", "service_offering_id"],
          ["organization_id", "membership_id"],
        ]));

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
        ["audit_entry", ["organization_id", "audit_entry_id"]],
        ["idempotency_record", ["claim_id"]],
        ["schedule_rule", ["organization_id", "owner_kind", "owner_id"]],
        ["schedule_exception", [
          "organization_id",
          "owner_kind",
          "owner_id",
          "local_date",
        ]],
        ["booking", ["organization_id", "booking_id"]],
        ["booking_allocation", [
          "organization_id",
          "booking_allocation_id",
        ]],
        ["inventory_guard", [
          "organization_id",
          "target_kind",
          "target_id",
          "local_date",
        ]],
        ["occurrence", ["organization_id", "occurrence_id"]],
        ["resource_requirement", [
          "organization_id",
          "resource_requirement_id",
        ]],
        ["resource_requirement_eligibility", [
          "organization_id",
          "resource_requirement_id",
          "resource_id",
        ]],
        ["offering_assignment_policy", [
          "organization_id",
          "service_offering_id",
        ]],
        ["booking_series", ["organization_id", "booking_series_id"]],
        ["booking_occurrence_override", [
          "organization_id",
          "override_id",
        ]],
        ["waitlist_entry", [
          "organization_id",
          "waitlist_entry_id",
        ]],
        ["system_audit_entry", ["audit_entry_id"]],
        ["system_idempotency_record", ["claim_id"]],
        ["rate_limit_bucket", ["bucket_key"]],
        ["principal_credential", ["credential_id"]],
        ["auth_session", ["session_id"]],
        ["recovery_code", ["recovery_code_id"]],
        ["oauth_client", ["client_id"]],
        ["oauth_signing_key", ["key_id"]],
        ["external_identity", ["external_identity_id"]],
        ["external_identity_transaction", ["transaction_id"]],
        ["api_credential", ["credential_id"]],
        ["application_password", ["application_password_id"]],
        ["calendar_object", [
          "organization_id",
          "principal_id",
          "href",
        ]],
        ["calendar_sync_change", [
          "organization_id",
          "principal_id",
          "sequence",
        ]],
        [calendarSyncStateEntity[1], ["organization_id", "principal_id"]],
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
        ["audit_entry", [[
          "organization_id",
          "timestamp",
          "audit_entry_id",
        ]]],
        ["idempotency_record", [["organization_id", "expires_at"]]],
        ["schedule_exception", [[
          "organization_id",
          "owner_kind",
          "owner_id",
          "local_date",
        ]]],
        ["booking", [[
          "organization_id",
          "service_offering_id",
          "start_at",
        ], [
          "organization_id",
          "booking_series_id",
          "recurrence_id",
        ]]],
        ["booking_allocation", [[
          "organization_id",
          "target_kind",
          "target_id",
          "allocation_start_at",
          "allocation_end_at",
        ]]],
        ["occurrence", [[
          "organization_id",
          "service_offering_id",
          "start_at",
        ]]],
        ["resource_requirement_eligibility", [[
          "organization_id",
          "resource_id",
          "resource_requirement_id",
        ]]],
        ["booking_series", [[
          "organization_id",
          "service_offering_id",
          "booking_series_id",
        ]]],
        ["booking_occurrence_override", [[
          "organization_id",
          "booking_series_id",
          "recurrence_id",
        ]]],
        ["waitlist_entry", [[
          "organization_id",
          "occurrence_id",
          "state",
          "eligibility_status",
          "created_at",
          "waitlist_entry_id",
        ], [
          "organization_id",
          "service_offering_id",
          "start_at",
          "state",
          "eligibility_status",
          "created_at",
          "waitlist_entry_id",
        ]]],
        ["system_audit_entry", [["timestamp", "audit_entry_id"]]],
        ["system_idempotency_record", [["expires_at", "claim_id"]]],
        ["rate_limit_bucket", [["expires_at", "bucket_key"]]],
        ["principal_credential", [["principal_id", "kind"]]],
        ["auth_session", [
          ["principal_id", "revoked_at", "expires_at"],
          ["organization_id", "principal_id"],
        ]],
        ["recovery_code", [[
          "principal_id",
          "used_at",
          "revoked_at",
        ]]],
        ["oauth_signing_key", [[
          "revoked_at",
          "retire_after",
          "activated_at",
        ]]],
        ["external_identity", [["subject_key"]]],
        ["external_identity_transaction", [[
          "expires_at",
          "state_key",
        ]]],
        ["calendar_sync_change", [[
          "organization_id",
          "principal_id",
          "href",
          "sequence",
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
        ["audit_entry", [["organization_id"]]],
        ["idempotency_record", [["organization_id"]]],
        ["schedule_rule", [["organization_id"]]],
        ["schedule_exception", [
          ["organization_id"],
          ["organization_id", "owner_kind", "owner_id"],
        ]],
        ["booking", [
          ["organization_id"],
          ["organization_id", "service_offering_id"],
          ["organization_id", "scope_node_id"],
          ["organization_id", "booking_series_id"],
        ]],
        ["booking_allocation", [
          ["organization_id"],
          ["organization_id", "booking_id"],
          ["organization_id", "resource_requirement_id"],
        ]],
        ["inventory_guard", [["organization_id"]]],
        ["occurrence", [
          ["organization_id"],
          ["organization_id", "service_offering_id"],
          ["organization_id", "scope_node_id"],
        ]],
        ["resource_requirement", [
          ["organization_id"],
          ["organization_id", "service_offering_id"],
          ["organization_id", "target_resource_id"],
          ["organization_id", "target_resource_pool_id"],
        ]],
        ["resource_requirement_eligibility", [
          ["organization_id"],
          ["organization_id", "resource_requirement_id"],
          ["organization_id", "resource_id"],
        ]],
        ["offering_assignment_policy", [
          ["organization_id"],
          ["organization_id", "service_offering_id"],
        ]],
        ["booking_series", [
          ["organization_id"],
          ["organization_id", "service_offering_id"],
          ["organization_id", "scope_node_id"],
        ]],
        ["booking_occurrence_override", [
          ["organization_id"],
          ["organization_id", "booking_series_id"],
        ]],
        ["waitlist_entry", [
          ["organization_id"],
          ["organization_id", "service_offering_id"],
          ["organization_id", "scope_node_id"],
          ["organization_id", "occurrence_id"],
          ["organization_id", "booking_series_id"],
        ]],
        ["calendar_object", [
          ["organization_id"],
          ["principal_id"],
        ]],
        ["calendar_sync_change", [
          ["organization_id"],
          ["principal_id"],
        ]],
        [calendarSyncStateEntity[1], [
          ["organization_id"],
          ["principal_id"],
        ]],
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
        `INSERT INTO "tenant_resource" (`
          + `"organization_id", "resource_id", "primary_scope_node_id", `
          + `"display_name", "capacity_state", "capacity_value", "state", `
          + `"owner_kind", "owner_principal_id") VALUES (`
          + `'org', 'invalid-finite', 'scope', 'Resource', 'VALUE', 0, `
          + `'ACTIVE', 'ORGANIZATION', NULL)`,
      )).rejects.toThrow();
      await expect(dataSource.query(
        `INSERT INTO "tenant_resource" (`
          + `"organization_id", "resource_id", "primary_scope_node_id", `
          + `"display_name", "capacity_state", "capacity_value", "state", `
          + `"owner_kind", "owner_principal_id") VALUES (`
          + `'org', 'invalid-fraction', 'scope', 'Resource', 'VALUE', 1.5, `
          + `'ACTIVE', 'ORGANIZATION', NULL)`,
      )).rejects.toThrow();
      await expect(dataSource.query(
        `INSERT INTO "tenant_resource" (`
          + `"organization_id", "resource_id", "primary_scope_node_id", `
          + `"display_name", "capacity_state", "capacity_value", "state", `
          + `"owner_kind", "owner_principal_id") VALUES (`
          + `'org', 'invalid-unlimited', 'scope', 'Resource', 'UNLIMITED', 1, `
          + `'ACTIVE', 'ORGANIZATION', NULL)`,
      )).rejects.toThrow();
      await expect(dataSource.query(
        `INSERT INTO "tenant_policy_assignment" VALUES (`
          + `'org', 'ORGANIZATION', 'org', 'lead-time', 'VALUE', NULL)`,
      )).rejects.toThrow();
      await expect(dataSource.query(
        `INSERT INTO "tenant_policy_assignment" VALUES (`
          + `'org', 'ORGANIZATION', 'org', 'lead-time', 'INHERIT', '{}')`,
      )).rejects.toThrow();

      expect(await sqliteForeignKeyColumns(
        dataSource,
        "tenant_system_audit_entry",
      )).toEqual([["actor_principal_id"]]);
      expect(await sqliteForeignKeyColumns(
        dataSource,
        "tenant_system_idempotency_record",
      )).toEqual([["principal_id"]]);
      expect(await sqliteForeignKeyColumns(
        dataSource,
        "tenant_principal_credential",
      )).toEqual([["principal_id"]]);
      expect(await sqliteForeignKeyColumns(
        dataSource,
        "tenant_auth_session",
      )).toEqual(expect.arrayContaining([
        ["organization_id"],
        ["principal_id"],
      ]));
      expect(await sqliteForeignKeyColumns(
        dataSource,
        "tenant_external_identity",
      )).toEqual([["principal_id"]]);

      const outboxColumns = () => dataSource.query('PRAGMA table_info("tenant_outbox_record")')
        .then((rows: Array<{ name: string }>) => rows.map(({ name }) => name));
      await expect(outboxColumns()).resolves.toContain("original_delay_seconds");
      const maintenanceTables = ["tenant_booking_delivery_effect", "tenant_webhook_secret_retirement"];
      await expect(sqliteTableNames(dataSource)).resolves.toEqual(expect.arrayContaining(maintenanceTables));
      const notificationColumns = () => dataSource.query('PRAGMA table_info("tenant_notification_delivery")')
        .then((rows: Array<{ name: string }>) => rows.map(({ name }) => name));
      await expect(notificationColumns()).resolves.toContain("redacted_at");
      await dataSource.undoLastMigration();
      const tablesAfterDeliveryMaintenanceDown = await sqliteTableNames(dataSource);
      for (const tableName of maintenanceTables) expect(tablesAfterDeliveryMaintenanceDown).not.toContain(tableName);
      await expect(notificationColumns()).resolves.not.toContain("redacted_at");
      await dataSource.undoLastMigration();
      const tablesAfterCalendarSyncStateDown = await sqliteTableNames(dataSource);
      expect(tablesAfterCalendarSyncStateDown)
        .not.toContain(`tenant_${calendarSyncStateEntity[1]}`);
      expect(tablesAfterCalendarSyncStateDown)
        .toEqual(expect.arrayContaining(expectedCalendarProjectionTableNames));
      await dataSource.undoLastMigration();
      await expect(outboxColumns()).resolves.not.toContain("original_delay_seconds");
      await dataSource.undoLastMigration();

      expect(await sqliteTableNames(dataSource)).not.toContain("tenant_offering_invitation");
      await expect(dataSource.undoLastMigration()).rejects.toThrow(
        "Participant capacity is a forward-only migration.",
      );
      await dataSource.destroy();
      // Verify earlier supported down migrations independently of the forward-only boundary.
      dataSource = new DataSource({
        type: "better-sqlite3",
        database: ":memory:",
        ...configuration,
        migrations: configuration.migrations.filter((Migration) => (
          migrationVersion(Migration) <= "0000000000021"
        )),
      });
      await dataSource.initialize();
      await dataSource.runMigrations();
      await dataSource.undoLastMigration();

      const tablesAfterPaymentsDown = await sqliteTableNames(dataSource);
      for (const tableName of [
        "tenant_payment_intent",
        "tenant_refund_intent",
      ]) {
        expect(tablesAfterPaymentsDown).not.toContain(tableName);
      }
      expect(tablesAfterPaymentsDown).toContain("tenant_webhook_subscription");

      await dataSource.undoLastMigration();

      const tablesAfterWebhooksDown = await sqliteTableNames(dataSource);
      for (const tableName of [
        "tenant_webhook_subscription",
        "tenant_webhook_delivery",
      ]) {
        expect(tablesAfterWebhooksDown).not.toContain(tableName);
      }
      expect(tablesAfterWebhooksDown).toContain("tenant_notification_template");

      await dataSource.undoLastMigration();

      const tablesAfterNotificationsDown = await sqliteTableNames(dataSource);
      for (const tableName of [
        "tenant_notification_template",
        "tenant_notification_delivery",
      ]) {
        expect(tablesAfterNotificationsDown).not.toContain(tableName);
      }
      expect(tablesAfterNotificationsDown).toContain("tenant_outbox_record");

      await dataSource.undoLastMigration();

      const tablesAfterOutboxDown = await sqliteTableNames(dataSource);
      for (const tableName of [
        "tenant_outbox_record",
        "tenant_outbox_attempt",
        "tenant_occurrence_template",
        "tenant_occurrence_template_materialization",
      ]) {
        expect(tablesAfterOutboxDown).not.toContain(tableName);
      }
      expect(tablesAfterOutboxDown).toContain("tenant_external_identity");

      await dataSource.undoLastMigration();

      const externalIdentityIndicesAfterIssuerDown =
        await sqliteIndexColumns(
          dataSource,
          "tenant_external_identity",
        );
      expect(externalIdentityIndicesAfterIssuerDown).toContainEqual([
        "issuer",
        "subject_key",
      ]);
      expect(externalIdentityIndicesAfterIssuerDown)
        .not.toContainEqual(["subject_key"]);

      await dataSource.undoLastMigration();

      const tablesAfterCalendarProjectionDown =
        await sqliteTableNames(dataSource);
      for (const tableName of expectedCalendarProjectionTableNames) {
        expect(tablesAfterCalendarProjectionDown).not.toContain(tableName);
      }
      for (const tableName of expectedExchangeCredentialTableNames) {
        expect(tablesAfterCalendarProjectionDown).toContain(tableName);
      }

      await dataSource.undoLastMigration();

      const tablesAfterExchangeCredentialsDown =
        await sqliteTableNames(dataSource);
      for (const tableName of expectedExchangeCredentialTableNames) {
        expect(tablesAfterExchangeCredentialsDown).not.toContain(tableName);
      }
      for (const tableName of expectedProtocolConfigurationTableNames) {
        expect(tablesAfterExchangeCredentialsDown).toContain(tableName);
      }

      await dataSource.undoLastMigration();

      const tablesAfterProtocolConfigurationDown =
        await sqliteTableNames(dataSource);
      for (const tableName of expectedProtocolConfigurationTableNames) {
        expect(tablesAfterProtocolConfigurationDown).not.toContain(tableName);
      }
      for (const tableName of expectedAuthTableNames) {
        expect(tablesAfterProtocolConfigurationDown).toContain(tableName);
      }

      await dataSource.undoLastMigration();

      const tablesAfterAuthDown = await sqliteTableNames(dataSource);
      for (const tableName of expectedAuthTableNames) {
        expect(tablesAfterAuthDown).not.toContain(tableName);
      }
      expect(tablesAfterAuthDown).toContain("tenant_rate_limit_bucket");

      await dataSource.undoLastMigration();

      const tablesAfterRateLimitDown = await sqliteTableNames(dataSource);
      expect(tablesAfterRateLimitDown).not.toContain("tenant_rate_limit_bucket");
      expect(tablesAfterRateLimitDown)
        .toContain("tenant_system_audit_entry");
      expect(tablesAfterRateLimitDown)
        .toContain("tenant_system_idempotency_record");

      await dataSource.undoLastMigration();

      const tablesAfterSystemOperationDown = await sqliteTableNames(dataSource);
      expect(tablesAfterSystemOperationDown)
        .not.toContain("tenant_system_audit_entry");
      expect(tablesAfterSystemOperationDown)
        .not.toContain("tenant_system_idempotency_record");
      expect(tablesAfterSystemOperationDown).toContain("tenant_waitlist_entry");

      await dataSource.undoLastMigration();

      const resourceColumnsAfterCatalogAuthorizationDown = await dataSource.query(
        `PRAGMA table_info("tenant_resource")`,
      ) as Array<{ name: string }>;
      expect(resourceColumnsAfterCatalogAuthorizationDown.map(({ name }) => name))
        .not.toContain("owner_kind");
      expect(await sqliteTableNames(dataSource)).toContain("tenant_waitlist_entry");

      await dataSource.undoLastMigration();

      const tablesAfterWaitlistDown = await sqliteTableNames(dataSource);
      expect(tablesAfterWaitlistDown).not.toContain("tenant_waitlist_entry");
      expect(tablesAfterWaitlistDown).toContain("tenant_booking_series");
      expect(tablesAfterWaitlistDown)
        .toContain("tenant_booking_occurrence_override");

      await dataSource.undoLastMigration();

      const tablesAfterSeriesDown = await sqliteTableNames(dataSource);
      expect(tablesAfterSeriesDown).not.toContain("tenant_booking_series");
      expect(tablesAfterSeriesDown)
        .not.toContain("tenant_booking_occurrence_override");
      expect(tablesAfterSeriesDown).toContain("tenant_resource_requirement");
      expect(tablesAfterSeriesDown)
        .toContain("tenant_resource_requirement_eligibility");
      expect(tablesAfterSeriesDown)
        .toContain("tenant_offering_assignment_policy");

      await dataSource.undoLastMigration();

      const tablesAfterRequirementDown = await sqliteTableNames(dataSource);
      expect(tablesAfterRequirementDown)
        .not.toContain("tenant_resource_requirement");
      expect(tablesAfterRequirementDown)
        .not.toContain("tenant_resource_requirement_eligibility");
      expect(tablesAfterRequirementDown)
        .not.toContain("tenant_offering_assignment_policy");
      for (const tableName of expectedReservationTableNames.slice(0, 6)) {
        expect(tablesAfterRequirementDown).toContain(tableName);
      }

      await dataSource.undoLastMigration();

      const tablesAfterOccurrenceDown = await sqliteTableNames(dataSource);
      expect(tablesAfterOccurrenceDown).not.toContain("tenant_occurrence");
      for (const tableName of expectedReservationTableNames.slice(0, 5)) {
        expect(tablesAfterOccurrenceDown).toContain(tableName);
      }

      await dataSource.undoLastMigration();

      const tablesAfterReservationDown = await sqliteTableNames(dataSource);
      for (const tableName of expectedReservationTableNames) {
        expect(tablesAfterReservationDown).not.toContain(tableName);
      }
      for (const tableName of expectedStageOneTableNames) {
        expect(tablesAfterReservationDown).toContain(tableName);
      }

      await dataSource.undoLastMigration();

      const tablesAfterAuditDown = await sqliteTableNames(dataSource);
      expect(tablesAfterAuditDown).not.toContain("tenant_audit_entry");
      expect(tablesAfterAuditDown).not.toContain("tenant_idempotency_record");
      for (const tableName of expectedStageOneTableNames.slice(0, -2)) {
        expect(tablesAfterAuditDown).toContain(tableName);
      }

      await dataSource.undoLastMigration();

      const tablesAfterFoundationDown = await sqliteTableNames(dataSource);
      expect(tablesAfterFoundationDown).toContain("tenant_protocol_record");
      expect(tablesAfterFoundationDown).toContain(
        "tenant_protocol_protection_guard",
      );
      for (const tableName of expectedStageOneTableNames) {
        expect(tablesAfterFoundationDown).not.toContain(tableName);
      }
      for (const tableName of expectedReservationTableNames) {
        expect(tablesAfterFoundationDown).not.toContain(tableName);
      }
    } finally {
      if (dataSource.isInitialized) await dataSource.destroy();
    }
  });
});
