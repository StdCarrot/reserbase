import { createHash } from "node:crypto";

import {
  requireOrganizationContext,
  resolveInheritedPolicy,
  type IdempotencyStoreClaimInput,
  type PolicyOwnerKind,
  type PolicyOwnerReference,
  type ReserbaseRequestContext,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  createDatabaseFixture,
  createTenantIsolationContractCases,
  type DatabaseFixture,
  type DatabaseFixtureDialect,
} from "@reserbase/testing";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmAuditRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmTenancyRepositories,
  type DatabaseNamespace,
  type TypeOrmTenancyRepositories,
} from "../src/index.js";
import { namespaceTableName } from "../src/namespace.js";

type MatrixMode =
  | "postgres-schema"
  | "mysql-database"
  | "mysql-prefix"
  | "sqlite-prefix";

type MatrixCase = Readonly<{
  fixtureDialect: DatabaseFixtureDialect;
  mode: MatrixMode;
}>;

type StageOneFixture = {
  contextA: TrustedOrganizationContext;
  contextB: TrustedOrganizationContext;
  contextCustomerA: TrustedOrganizationContext;
  dataSource: DataSource;
  databaseFixture: DatabaseFixture;
  idempotencyInputs: Map<string, IdempotencyStoreClaimInput>;
  namespace: DatabaseNamespace;
  prepared: boolean;
  repositories: TypeOrmTenancyRepositories;
};

type StageOneCleanupResources = Readonly<{
  dataSource: Pick<DataSource, "destroy" | "isInitialized">;
  databaseFixture: Pick<DatabaseFixture, "dispose">;
}>;

const matrixCases = [
  { fixtureDialect: "postgres", mode: "postgres-schema" },
  { fixtureDialect: "mysql", mode: "mysql-database" },
  { fixtureDialect: "mysql", mode: "mysql-prefix" },
  { fixtureDialect: "sqlite", mode: "sqlite-prefix" },
] as const satisfies readonly MatrixCase[];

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
  "audit_entry",
  "idempotency_record",
] as const;

const expectedMigrationOrdinals = {
  "mysql-database": [
    "0000000000001", "0000000000003", "0000000000004", "0000000000010",
  ],
  "mysql-prefix": [
    "0000000000001", "0000000000003", "0000000000004", "0000000000010",
  ],
  "postgres-schema": [
    "0000000000001", "0000000000003", "0000000000004", "0000000000010",
  ],
  "sqlite-prefix": [
    "0000000000001",
    "0000000000002",
    "0000000000003",
    "0000000000004",
    "0000000000010",
  ],
} as const satisfies Record<MatrixMode, readonly string[]>;

function context(
  organizationId: string,
  principalId = "principal-shared",
): TrustedOrganizationContext {
  const requestContext: ReserbaseRequestContext = Object.freeze({
    principal: Object.freeze({ kind: "principal", principalId }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `request-${organizationId}-${principalId}`,
  });
  return requireOrganizationContext(requestContext);
}

function namespaceFor(mode: MatrixMode, databaseFixture: DatabaseFixture) {
  if (mode === "postgres-schema") {
    return createDatabaseNamespace({
      dialect: "postgres",
      schema: "stage_one_core",
    });
  }
  if (mode === "mysql-database") {
    return createDatabaseNamespace({
      dialect: "mysql",
      database: databaseFixture.namespaceDatabaseName,
    });
  }
  if (mode === "mysql-prefix") {
    return createDatabaseNamespace({
      dialect: "mysql",
      tablePrefix: "stage_one_",
    });
  }
  return createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "stage_one_",
  });
}

function owner(
  organizationId: string,
  kind: PolicyOwnerKind,
  ownerId: string,
): PolicyOwnerReference {
  return Object.freeze({ organizationId, kind, ownerId });
}

function migrationOrdinals(names: readonly string[]) {
  return names.map((name) => /_([0-9]{13})$/.exec(name)?.[1] ?? name);
}

async function migrationNames(dataSource: DataSource) {
  const tableName = dataSource.options.migrationsTableName ?? "migrations";
  const rows = await dataSource.createQueryBuilder()
    .select("migration.name", "name")
    .from(tableName, "migration")
    .orderBy("migration.id", "ASC")
    .getRawMany<{ name: string }>();
  return rows.map(({ name }) => name);
}

async function createHostMarker(dataSource: DataSource) {
  if (dataSource.options.type === "mysql") {
    await dataSource.query(
      "CREATE TABLE `host_stage_one_marker` (`value` varchar(64) NOT NULL)",
    );
    await dataSource.query(
      "INSERT INTO `host_stage_one_marker` (`value`) VALUES (?)",
      ["preserved"],
    );
    return;
  }
  await dataSource.query(
    'CREATE TABLE "host_stage_one_marker" ("value" varchar(64) NOT NULL)',
  );
  const placeholder = dataSource.options.type === "postgres" ? "$1" : "?";
  await dataSource.query(
    `INSERT INTO "host_stage_one_marker" ("value") VALUES (${placeholder})`,
    ["preserved"],
  );
}

async function hostMarkerValue(dataSource: DataSource) {
  const rows = dataSource.options.type === "mysql"
    ? await dataSource.query(
        "SELECT `value` AS marker FROM `host_stage_one_marker`",
      ) as Array<{ marker: string }>
    : await dataSource.query(
        'SELECT "value" AS marker FROM "host_stage_one_marker"',
      ) as Array<{ marker: string }>;
  return rows[0]?.marker;
}

function namespaceDatabase(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  return namespace.dialect === "mysql" && namespace.strategy === "database"
    ? namespace.database
    : dataSource.driver.database;
}

async function namespaceTables(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  if (namespace.dialect === "postgres") {
    const rows = await dataSource.query(
      `SELECT table_name AS name
       FROM information_schema.tables
       WHERE table_schema = $1
       ORDER BY table_name`,
      [namespace.schema],
    ) as Array<{ name: string }>;
    return rows.map(({ name }) => name);
  }
  if (namespace.dialect === "mysql") {
    const rows = await dataSource.query(
      `SELECT table_name AS name
       FROM information_schema.tables
       WHERE table_schema = ?
       ORDER BY table_name`,
      [namespaceDatabase(dataSource, namespace)],
    ) as Array<{ name: string }>;
    const prefix = namespace.strategy === "prefix" ? namespace.tablePrefix : "";
    return rows.map(({ name }) => name).filter((name) => (
      namespace.strategy === "database" || name.startsWith(prefix)
    ));
  }
  const rows = await dataSource.query(
    `SELECT name
     FROM sqlite_master
     WHERE type = 'table' AND name LIKE ?
     ORDER BY name`,
    [`${namespace.tablePrefix}%`],
  ) as Array<{ name: string }>;
  return rows.map(({ name }) => name);
}

async function hostStageOneTables(
  dataSource: DataSource,
  databaseFixture: DatabaseFixture,
) {
  let rows: Array<{ name: string }>;
  if (dataSource.options.type === "postgres") {
    rows = await dataSource.query(
      `SELECT table_name AS name
       FROM information_schema.tables
       WHERE table_schema = 'public'
       ORDER BY table_name`,
    ) as Array<{ name: string }>;
  } else if (dataSource.options.type === "mysql") {
    rows = await dataSource.query(
      `SELECT table_name AS name
       FROM information_schema.tables
       WHERE table_schema = ?
       ORDER BY table_name`,
      [databaseFixture.databaseName],
    ) as Array<{ name: string }>;
  } else {
    rows = await dataSource.query(
      `SELECT name
       FROM sqlite_master
       WHERE type = 'table'
       ORDER BY name`,
    ) as Array<{ name: string }>;
  }
  const stageOneNames = new Set<string>(stageOneBaseTableNames);
  return rows.map(({ name }) => name).filter((name) => stageOneNames.has(name));
}

async function postgresSchemaExists(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  if (namespace.dialect !== "postgres") {
    return undefined;
  }
  const rows = await dataSource.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.schemata WHERE schema_name = $1
     ) AS "exists"`,
    [namespace.schema],
  ) as Array<{ exists: boolean }>;
  return rows[0]?.exists === true;
}

async function mysqlDatabaseExists(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  if (namespace.dialect !== "mysql" || namespace.strategy !== "database") {
    return undefined;
  }
  const rows = await dataSource.query(
    `SELECT COUNT(*) AS database_count
     FROM information_schema.schemata
     WHERE schema_name = ?`,
    [namespace.database],
  ) as Array<{ database_count: number | string }>;
  return Number(rows[0]?.database_count) === 1;
}

function expectedStageOneTables(namespace: DatabaseNamespace) {
  return stageOneBaseTableNames.map((baseName) => (
    namespaceTableName(namespace, baseName)
  )).sort();
}

function expectedConfiguredTables(namespace: DatabaseNamespace) {
  return [
    ...expectedStageZeroTables(namespace),
    ...expectedStageOneTables(namespace),
  ].sort();
}

function expectedCatalogTables(namespace: DatabaseNamespace) {
  return stageOneBaseTableNames.filter((baseName) => (
    baseName !== "audit_entry" && baseName !== "idempotency_record"
  )).map((baseName) => namespaceTableName(namespace, baseName)).sort();
}

function expectedStageZeroTables(
  namespace: DatabaseNamespace,
  includeSqliteProtocol = true,
) {
  const baseNames = ["compatibility_proof"];
  if (namespace.dialect === "sqlite" && includeSqliteProtocol) {
    baseNames.push("protocol_protection_guard", "protocol_record");
  }
  return baseNames.map((baseName) => (
    namespaceTableName(namespace, baseName)
  )).sort();
}

function resourceInput(resourceId: string, displayName: string) {
  return {
    resourceId,
    primaryScopeNodeId: "scope-shared",
    additionalScopeNodeIds: [] as string[],
    displayName,
    capacity: { state: "VALUE" as const, value: 1 },
    ownership: { kind: "ORGANIZATION" as const },
    state: "ACTIVE" as const,
  };
}

function idempotencyInput(
  organizationId: string,
  requestFingerprint: string,
): IdempotencyStoreClaimInput {
  return Object.freeze({
    claimId: `claim-${organizationId}`,
    operation: "stage-one.create",
    route: "/stage-one/resources",
    keyDigest: createHash("sha256").update("shared-raw-key").digest("hex"),
    requestFingerprint,
    retentionSeconds: 86_400,
  });
}

async function createStageOneFixture(matrixCase: MatrixCase) {
  const databaseFixture = await createDatabaseFixture(
    matrixCase.fixtureDialect,
  );
  const namespace = namespaceFor(matrixCase.mode, databaseFixture);
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const selectedOrdinals: ReadonlySet<string> = new Set(
    expectedMigrationOrdinals[matrixCase.mode],
  );
  const dataSource = databaseFixture.createDataSource({
    ...configuration,
    migrations: configuration.migrations.filter((Migration) => {
      const name = new Migration().name;
      const ordinal = name === undefined
        ? undefined
        : /_([0-9]{13})$/.exec(name)?.[1];
      return ordinal !== undefined && selectedOrdinals.has(ordinal);
    }),
  });
  try {
    await dataSource.initialize();
    await createHostMarker(dataSource);
    await dataSource.runMigrations();
    const repositories = createTypeOrmTenancyRepositories(dataSource);
    for (const [organizationId, displayName] of [
      ["organization-a", "Organization A"],
      ["organization-b", "Organization B"],
    ] as const) {
      await repositories.systemOrganizations.insert({
        organizationId,
        displayName,
        state: "ACTIVE",
      });
    }
    await dataSource.getRepository("ReserbasePrincipal").insert([
      { kind: "principal", principalId: "principal-shared" },
      { kind: "principal", principalId: "principal-customer" },
    ]);
    return {
      contextA: context("organization-a"),
      contextB: context("organization-b"),
      contextCustomerA: context("organization-a", "principal-customer"),
      dataSource,
      databaseFixture,
      idempotencyInputs: new Map<string, IdempotencyStoreClaimInput>(),
      namespace,
      prepared: false,
      repositories,
    } satisfies StageOneFixture;
  } catch (error) {
    try {
      await disposeStageOneResources({ dataSource, databaseFixture });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Stage 1 fixture creation and cleanup failed.",
      );
    }
    throw error;
  }
}

async function disposeStageOneResources(
  resources: StageOneCleanupResources,
) {
  let destructionFailed = false;
  let destructionError: unknown;
  try {
    if (resources.dataSource.isInitialized) {
      await resources.dataSource.destroy();
    }
  } catch (error) {
    destructionFailed = true;
    destructionError = error;
  } finally {
    try {
      await resources.databaseFixture.dispose();
    } catch (disposalError) {
      if (destructionFailed) {
        throw new AggregateError(
          [destructionError, disposalError],
          "Stage 1 data source and database fixture cleanup failed.",
        );
      }
      throw disposalError;
    }
  }
  if (destructionFailed) {
    throw destructionError;
  }
}

async function disposeStageOneFixture(fixture: StageOneFixture) {
  await disposeStageOneResources(fixture);
}

async function seedSharedFamilies(fixture: StageOneFixture) {
  if (fixture.prepared) {
    return;
  }
  fixture.prepared = true;
  const {
    contextA,
    contextB,
    dataSource,
    idempotencyInputs,
    repositories,
  } = fixture;
  for (const [activeContext, marker] of [
    [contextA, "a"],
    [contextB, "b"],
  ] as const) {
    await repositories.scopeHierarchy.createScope(activeContext, {
      scopeNodeId: "scope-shared",
      displayName: `Scope ${marker.toUpperCase()}`,
      kind: "REGION",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await repositories.memberships.insert(activeContext, {
      membershipId: "membership-shared",
      principalId: "principal-shared",
      roles: marker === "a" ? ["MANAGER"] : ["EMPLOYEE"],
      assignedScopeNodeIds: marker === "a" ? ["scope-shared"] : [],
      permissionIds: [],
      state: "ACTIVE",
    });
    await repositories.resources.insert(
      activeContext,
      resourceInput("resource-shared", `Resource ${marker.toUpperCase()}`),
    );
    await repositories.resourcePools.insert(activeContext, {
      resourcePoolId: "pool-shared",
      displayName: `Pool ${marker.toUpperCase()}`,
      resourceIds: ["resource-shared"],
      state: "ACTIVE",
    });
    await repositories.services.insert(activeContext, {
      serviceId: "service-shared",
      displayName: `Service ${marker.toUpperCase()}`,
      state: "ACTIVE",
    });
    await repositories.serviceOfferings.insert(activeContext, {
      serviceOfferingId: "offering-shared",
      serviceId: "service-shared",
      scopeNodeId: "scope-shared",
      displayName: `Offering ${marker.toUpperCase()}`,
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    await repositories.policyAssignments.put(activeContext, {
      owner: owner(
        activeContext.organizationId,
        "RESOURCE",
        "resource-shared",
      ),
      policyKey: "shared-policy",
      value: { state: "VALUE", value: marker },
    });

    const audit = createTypeOrmAuditRepository(dataSource);
    await audit.append(activeContext, {
      auditEntryId: "audit-shared",
      action: "stage-one.seeded",
      target: { id: "resource-shared", type: "resource" },
      changeSummary: { marker },
    });

    const input = idempotencyInput(
      activeContext.organizationId,
      createHash("sha256").update(`request-${marker}`).digest("hex"),
    );
    idempotencyInputs.set(activeContext.organizationId, input);
    const idempotency = createTypeOrmIdempotencyRepository(dataSource);
    await expect(idempotency.claim(activeContext, input)).resolves.toEqual({
      state: "STARTED",
      claimId: input.claimId,
    });
    await idempotency.complete(activeContext, {
      claimId: input.claimId,
      outcome: {
        status: 201,
        headers: { "content-type": "application/json" },
        body: { marker },
      },
    });
  }
}

function markerObservation(
  value: Readonly<{ organizationId: string }> | null,
  identifier: string,
  marker: string | undefined,
) {
  return value === null ? null : {
    organizationId: value.organizationId,
    identifier,
    ...(marker === undefined ? {} : { marker }),
  };
}

function tenantContract(fixture: StageOneFixture, name: string) {
  return createTenantIsolationContractCases({
    name,
    createFixture: async () => fixture,
    disposeFixture: async () => {},
    contexts: ({ contextA, contextB }) => ({
      first: contextA,
      second: contextB,
      absent: context("organization-absent"),
    }),
    organizations: {
      organizationIds: ["organization-a", "organization-b"],
      currentAdapter: ({ repositories }) => repositories.currentOrganization,
      findCurrent: ({ repositories }, activeContext) => (
        repositories.currentOrganization.findCurrent(activeContext)
      ),
      findSystem: ({ repositories }, organizationId) => (
        repositories.systemOrganizations.findById(organizationId)
      ),
    },
    childFamilies: [
      {
        name: "scope",
        sharedIdentifier: "scope-shared",
        expectedMarkers: ["Scope A", "Scope B"],
        prepare: seedSharedFamilies,
        read: async ({ repositories }, activeContext) => {
          const value = await repositories.scopes.findById(
            activeContext,
            "scope-shared",
          );
          return markerObservation(
            value,
            "scope-shared",
            value?.displayName,
          );
        },
      },
      {
        name: "membership",
        sharedIdentifier: "membership-shared",
        expectedMarkers: ["MANAGER", "EMPLOYEE"],
        prepare: seedSharedFamilies,
        read: async ({ repositories }, activeContext) => {
          const value = await repositories.memberships.findById(
            activeContext,
            "membership-shared",
          );
          return markerObservation(
            value,
            "membership-shared",
            value?.roles.join(","),
          );
        },
      },
      {
        name: "resource",
        sharedIdentifier: "resource-shared",
        expectedMarkers: ["Resource A", "Resource B"],
        prepare: seedSharedFamilies,
        read: async ({ repositories }, activeContext) => {
          const value = await repositories.resources.findById(
            activeContext,
            "resource-shared",
          );
          return markerObservation(
            value,
            "resource-shared",
            value?.displayName,
          );
        },
      },
      {
        name: "resource pool",
        sharedIdentifier: "pool-shared",
        expectedMarkers: ["Pool A", "Pool B"],
        prepare: seedSharedFamilies,
        read: async ({ repositories }, activeContext) => {
          const value = await repositories.resourcePools.findById(
            activeContext,
            "pool-shared",
          );
          return markerObservation(value, "pool-shared", value?.displayName);
        },
      },
      {
        name: "service",
        sharedIdentifier: "service-shared",
        expectedMarkers: ["Service A", "Service B"],
        prepare: seedSharedFamilies,
        read: async ({ repositories }, activeContext) => {
          const value = await repositories.services.findById(
            activeContext,
            "service-shared",
          );
          return markerObservation(
            value,
            "service-shared",
            value?.displayName,
          );
        },
      },
      {
        name: "offering",
        sharedIdentifier: "offering-shared",
        expectedMarkers: ["Offering A", "Offering B"],
        prepare: seedSharedFamilies,
        read: async ({ repositories }, activeContext) => {
          const value = await repositories.serviceOfferings.findById(
            activeContext,
            "offering-shared",
          );
          return markerObservation(
            value,
            "offering-shared",
            value?.displayName,
          );
        },
      },
      {
        name: "policy assignment",
        sharedIdentifier: "RESOURCE:resource-shared:shared-policy",
        expectedMarkers: ["a", "b"],
        prepare: seedSharedFamilies,
        read: async ({ repositories }, activeContext) => {
          const value = await repositories.policyAssignments.find(
            activeContext,
            owner(
              activeContext.organizationId,
              "RESOURCE",
              "resource-shared",
            ),
            "shared-policy",
          );
          return value === null ? null : {
            organizationId: value.owner.organizationId,
            identifier: "RESOURCE:resource-shared:shared-policy",
            marker: value.value.state === "VALUE"
              ? String(value.value.value)
              : value.value.state,
          };
        },
      },
      {
        name: "audit",
        sharedIdentifier: "audit-shared",
        expectedMarkers: ["a", "b"],
        prepare: seedSharedFamilies,
        read: async ({ dataSource }, activeContext) => {
          const entry = (await createTypeOrmAuditRepository(dataSource)
            .list(activeContext)).find(({ auditEntryId }) => (
              auditEntryId === "audit-shared"
            ));
          return entry === undefined ? null : {
            organizationId: entry.organizationId,
            identifier: entry.auditEntryId,
            marker: String(entry.changeSummary.marker),
          };
        },
      },
      {
        name: "idempotency",
        sharedIdentifier: "idempotency-shared",
        expectedMarkers: ["a", "b"],
        prepare: seedSharedFamilies,
        read: async ({ dataSource, idempotencyInputs }, activeContext) => {
          const input = idempotencyInputs.get(activeContext.organizationId);
          if (input === undefined) {
            throw new Error("Expected a seeded idempotency input.");
          }
          const claim = await createTypeOrmIdempotencyRepository(dataSource)
            .claim(activeContext, input);
          if (claim.state !== "REPLAY") {
            return null;
          }
          const body = claim.outcome.body as Readonly<{ marker?: unknown }>;
          return {
            organizationId: activeContext.organizationId,
            identifier: "idempotency-shared",
            marker: String(body.marker),
          };
        },
      },
    ],
  });
}

async function verifyHierarchy(fixture: StageOneFixture) {
  const { contextA, contextB, contextCustomerA, repositories } = fixture;
  await repositories.scopeHierarchy.createScope(contextA, {
    scopeNodeId: "hierarchy-region",
    displayName: "Hierarchy Region",
    kind: "REGION",
    parentScopeNodeId: "scope-shared",
    state: "ACTIVE",
  });
  await repositories.scopeHierarchy.createScope(contextA, {
    scopeNodeId: "hierarchy-location",
    displayName: "Hierarchy Location",
    kind: "LOCATION",
    parentScopeNodeId: "hierarchy-region",
    state: "ACTIVE",
  });
  await repositories.scopeHierarchy.createScope(contextA, {
    scopeNodeId: "hierarchy-sibling",
    displayName: "Hierarchy Sibling",
    kind: "REGION",
    parentScopeNodeId: "scope-shared",
    state: "ACTIVE",
  });
  await repositories.scopeHierarchy.createScope(contextB, {
    scopeNodeId: "hierarchy-b-only",
    displayName: "Hierarchy B",
    kind: "REGION",
    parentScopeNodeId: "scope-shared",
    state: "ACTIVE",
  });

  await expect(repositories.scopeHierarchy.moveScope(
    contextA,
    "hierarchy-region",
    "hierarchy-sibling",
  )).resolves.toMatchObject({ parentScopeNodeId: "hierarchy-sibling" });
  await expect(repositories.scopeHierarchy.moveScope(
    contextA,
    "hierarchy-sibling",
    "hierarchy-location",
  )).rejects.toMatchObject({ code: "SCOPE_CYCLE" });
  await expect(repositories.scopeHierarchy.moveScope(
    contextA,
    "hierarchy-region",
    "hierarchy-b-only",
  )).rejects.toMatchObject({ code: "SCOPE_PARENT_NOT_FOUND" });

  await repositories.memberships.insert(contextA, {
    membershipId: "membership-customer",
    principalId: "principal-customer",
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: ["scope-shared"],
    permissionIds: [],
    state: "ACTIVE",
  });
  await expect(repositories.scopeHierarchy.managerCanManageScope(
    contextA,
    "hierarchy-location",
  )).resolves.toBe(true);
  await expect(repositories.scopeHierarchy.managerCanManageScope(
    contextCustomerA,
    "hierarchy-location",
  )).resolves.toBe(false);
}

async function verifyPolicies(fixture: StageOneFixture) {
  const { contextA, repositories } = fixture;
  const states = [
    ["policy-inherit", { state: "INHERIT" }],
    ["policy-value", { state: "VALUE", value: { limit: 7 } }],
    ["policy-disabled", { state: "DISABLED" }],
    ["policy-unlimited", { state: "UNLIMITED" }],
  ] as const;
  for (const [policyKey, value] of states) {
    const assignment = {
      owner: owner("organization-a", "RESOURCE", "resource-shared"),
      policyKey,
      value,
    };
    await expect(repositories.policyAssignments.put(contextA, assignment))
      .resolves.toEqual(assignment);
    await expect(repositories.policyAssignments.find(
      contextA,
      assignment.owner,
      policyKey,
    )).resolves.toEqual(assignment);
  }

  const policyKey = "resolution-policy";
  await repositories.policyAssignments.put(contextA, {
    owner: owner("organization-a", "ORGANIZATION", "organization-a"),
    policyKey,
    value: { state: "VALUE", value: 10 },
  });
  let input = await repositories.policyAssignments.loadResolutionInput(
    contextA,
    { localOwner: { kind: "RESOURCE", ownerId: "resource-shared" }, policyKey },
  );
  expect(resolveInheritedPolicy(input)).toEqual({
    policyKey,
    source: { ownerId: "organization-a", ownerKind: "ORGANIZATION" },
    state: "VALUE",
    value: 10,
  });

  await repositories.policyAssignments.put(contextA, {
    owner: owner("organization-a", "SCOPE", "scope-shared"),
    policyKey,
    value: { state: "DISABLED" },
  });
  await repositories.policyAssignments.put(contextA, {
    owner: owner("organization-a", "RESOURCE", "resource-shared"),
    policyKey,
    value: { state: "INHERIT" },
  });
  input = await repositories.policyAssignments.loadResolutionInput(
    contextA,
    { localOwner: { kind: "RESOURCE", ownerId: "resource-shared" }, policyKey },
  );
  expect(resolveInheritedPolicy(input)).toEqual({
    policyKey,
    source: { ownerId: "scope-shared", ownerKind: "SCOPE" },
    state: "DISABLED",
  });

  await repositories.policyAssignments.put(contextA, {
    owner: owner("organization-a", "RESOURCE", "resource-shared"),
    policyKey,
    value: { state: "VALUE", value: 25 },
  });
  input = await repositories.policyAssignments.loadResolutionInput(
    contextA,
    { localOwner: { kind: "RESOURCE", ownerId: "resource-shared" }, policyKey },
  );
  expect(resolveInheritedPolicy(input)).toEqual({
    policyKey,
    source: { ownerId: "resource-shared", ownerKind: "RESOURCE" },
    state: "VALUE",
    value: 25,
  });
}

async function verifyOperationalPersistence(fixture: StageOneFixture) {
  const { contextA, contextB, contextCustomerA, dataSource } = fixture;
  const audit = createTypeOrmAuditRepository(dataSource);
  await audit.append(contextA, {
    auditEntryId: "audit-operational",
    action: "stage-one.verified",
    target: { id: "resource-shared", type: "resource" },
    changeSummary: { result: "verified" },
  });
  await expect(audit.list(contextA)).resolves.toEqual(expect.arrayContaining([
    expect.objectContaining({
      auditEntryId: "audit-operational",
      organizationId: "organization-a",
    }),
  ]));

  const idempotency = createTypeOrmIdempotencyRepository(dataSource);
  const rawKey = "stage-one-operational-key";
  const input = {
    claimId: "claim-operational-a",
    operation: "stage-one.verify",
    route: "/stage-one/verify",
    keyDigest: createHash("sha256").update(rawKey).digest("hex"),
    requestFingerprint: createHash("sha256").update("request-one").digest("hex"),
    retentionSeconds: 86_400,
  } satisfies IdempotencyStoreClaimInput;
  await expect(idempotency.claim(contextA, input)).resolves.toEqual({
    claimId: input.claimId,
    state: "STARTED",
  });
  const outcome = {
    status: 201,
    headers: { "content-type": "application/json" },
    body: { resourceId: "resource-shared" },
  } as const;
  await expect(idempotency.complete(contextA, {
    claimId: input.claimId,
    outcome,
  })).resolves.toEqual(outcome);
  await expect(idempotency.claim(contextA, input)).resolves.toEqual({
    outcome,
    state: "REPLAY",
  });
  await expect(idempotency.claim(contextA, {
    ...input,
    claimId: "claim-operational-conflict",
    requestFingerprint: createHash("sha256").update("request-two").digest("hex"),
  })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

  const independentClaims = [
    {
      context: contextB,
      input: { ...input, claimId: "claim-operational-b" },
    },
    {
      context: contextCustomerA,
      input: { ...input, claimId: "claim-operational-principal" },
    },
    {
      context: contextA,
      input: {
        ...input,
        claimId: "claim-operational-operation",
        operation: "stage-one.verify-alternate",
      },
    },
    {
      context: contextA,
      input: {
        ...input,
        claimId: "claim-operational-route",
        route: "/stage-one/verify-alternate",
      },
    },
  ] as const;
  for (const claim of independentClaims) {
    await expect(idempotency.claim(claim.context, claim.input)).resolves.toEqual({
      claimId: claim.input.claimId,
      state: "STARTED",
    });
  }

  const operationalClaimIds = [
    input.claimId,
    ...independentClaims.map(({ input: claimInput }) => claimInput.claimId),
  ];
  const operationalRows = await dataSource
    .getRepository("ReserbaseIdempotencyRecord")
    .find({
      where: operationalClaimIds.map((claimId) => ({ claimId })),
    });
  expect(operationalRows).toHaveLength(5);
  const scopeTuples = operationalRows.map((row) => ({
    claimId: row.claimId as string,
    keyDigest: row.keyDigest as string,
    operation: row.operation as string,
    organizationId: row.organizationId as string,
    principalId: row.principalId as string,
    requestFingerprint: row.requestFingerprint as string,
    route: row.route as string,
  })).sort((left, right) => left.claimId.localeCompare(right.claimId));
  expect(new Set(scopeTuples.map((row) => JSON.stringify([
    row.organizationId,
    row.principalId,
    row.operation,
    row.route,
    row.keyDigest,
  ]) as string)).size).toBe(5);
  expect(scopeTuples).toEqual([
    {
      claimId: "claim-operational-a",
      keyDigest: input.keyDigest,
      operation: input.operation,
      organizationId: "organization-a",
      principalId: "principal-shared",
      requestFingerprint: input.requestFingerprint,
      route: input.route,
    },
    {
      claimId: "claim-operational-b",
      keyDigest: input.keyDigest,
      operation: input.operation,
      organizationId: "organization-b",
      principalId: "principal-shared",
      requestFingerprint: input.requestFingerprint,
      route: input.route,
    },
    {
      claimId: "claim-operational-operation",
      keyDigest: input.keyDigest,
      operation: "stage-one.verify-alternate",
      organizationId: "organization-a",
      principalId: "principal-shared",
      requestFingerprint: input.requestFingerprint,
      route: input.route,
    },
    {
      claimId: "claim-operational-principal",
      keyDigest: input.keyDigest,
      operation: input.operation,
      organizationId: "organization-a",
      principalId: "principal-customer",
      requestFingerprint: input.requestFingerprint,
      route: input.route,
    },
    {
      claimId: "claim-operational-route",
      keyDigest: input.keyDigest,
      operation: input.operation,
      organizationId: "organization-a",
      principalId: "principal-shared",
      requestFingerprint: input.requestFingerprint,
      route: "/stage-one/verify-alternate",
    },
  ]);

  const row = await dataSource.getRepository("ReserbaseIdempotencyRecord")
    .findOneByOrFail({ claimId: input.claimId });
  expect((row.expiresAt as Date).getTime() - (row.createdAt as Date).getTime())
    .toBe(86_400_000);
  const persistedIdempotency = JSON.stringify(
    await dataSource.getRepository("ReserbaseIdempotencyRecord").find(),
  );
  const persistedAudit = JSON.stringify(
    await dataSource.getRepository("ReserbaseAuditEntry").find(),
  );
  expect(persistedIdempotency).not.toContain(rawKey);
  expect(persistedAudit).not.toMatch(
    /password|token|credential|cookie|secret/i,
  );
}

async function capturedError(operation: Promise<unknown>) {
  try {
    await operation;
    return null;
  } catch (error) {
    return error instanceof Error
      ? { message: error.message, name: error.name }
      : error;
  }
}

async function verifyBoundaries(fixture: StageOneFixture) {
  const { contextA, dataSource, repositories } = fixture;
  const identifier64 = "i".repeat(64);
  const display255 = "d".repeat(255);
  const policyKey128 = "k".repeat(128);
  await repositories.systemOrganizations.insert({
    organizationId: "x",
    displayName: "x",
    state: "ACTIVE",
  });
  await repositories.systemOrganizations.insert({
    organizationId: identifier64,
    displayName: display255,
    state: "ACTIVE",
  });
  await repositories.policyAssignments.put(contextA, {
    owner: owner("organization-a", "ORGANIZATION", "organization-a"),
    policyKey: "k",
    value: { state: "VALUE", value: 1 },
  });
  await repositories.policyAssignments.put(contextA, {
    owner: owner("organization-a", "ORGANIZATION", "organization-a"),
    policyKey: policyKey128,
    value: { state: "VALUE", value: 128 },
  });

  const minimumOrganization = await repositories.systemOrganizations.findById(
    "x",
  );
  expect(minimumOrganization).toEqual({
    displayName: "x",
    organizationId: "x",
    state: "ACTIVE",
  });
  expect(minimumOrganization?.organizationId).toHaveLength(1);
  expect(minimumOrganization?.displayName).toHaveLength(1);

  const maximumOrganization = await repositories.systemOrganizations.findById(
    identifier64,
  );
  expect(maximumOrganization).toEqual({
    displayName: display255,
    organizationId: identifier64,
    state: "ACTIVE",
  });
  expect(maximumOrganization?.organizationId).toHaveLength(64);
  expect(maximumOrganization?.displayName).toHaveLength(255);

  const organizationOwner = owner(
    "organization-a",
    "ORGANIZATION",
    "organization-a",
  );
  const minimumPolicy = await repositories.policyAssignments.find(
    contextA,
    organizationOwner,
    "k",
  );
  expect(minimumPolicy).toEqual({
    owner: organizationOwner,
    policyKey: "k",
    value: { state: "VALUE", value: 1 },
  });
  expect(minimumPolicy?.policyKey).toHaveLength(1);

  const maximumPolicy = await repositories.policyAssignments.find(
    contextA,
    organizationOwner,
    policyKey128,
  );
  expect(maximumPolicy).toEqual({
    owner: organizationOwner,
    policyKey: policyKey128,
    value: { state: "VALUE", value: 128 },
  });
  expect(maximumPolicy?.policyKey).toHaveLength(128);

  const organizations = dataSource.getRepository("ReserbaseOrganization");
  const policies = dataSource.getRepository("ReserbasePolicyAssignment");
  const organizationCount = await organizations.count();
  const policyCount = await policies.count();
  const invalidOrganizations = [
    { organizationId: "", displayName: "valid", state: "ACTIVE" as const },
    {
      organizationId: "i".repeat(65),
      displayName: "valid",
      state: "ACTIVE" as const,
    },
    {
      organizationId: "invalid-display-empty",
      displayName: "",
      state: "ACTIVE" as const,
    },
    {
      organizationId: "invalid-display-long",
      displayName: "d".repeat(256),
      state: "ACTIVE" as const,
    },
  ];
  const errors = [];
  for (const input of invalidOrganizations) {
    errors.push(await capturedError(
      repositories.systemOrganizations.insert(input),
    ));
  }
  errors.push(await capturedError(repositories.policyAssignments.put(
    contextA,
    {
      owner: owner("organization-a", "ORGANIZATION", "organization-a"),
      policyKey: "",
      value: { state: "VALUE", value: 1 },
    },
  )));
  errors.push(await capturedError(repositories.policyAssignments.put(
    contextA,
    {
      owner: owner("organization-a", "ORGANIZATION", "organization-a"),
      policyKey: "k".repeat(129),
      value: { state: "VALUE", value: 1 },
    },
  )));
  expect(errors).toEqual([
    { message: "Identifier must contain 1 through 64 characters.", name: "TypeError" },
    { message: "Identifier must contain 1 through 64 characters.", name: "TypeError" },
    { message: "Display name must contain 1 through 255 characters.", name: "TypeError" },
    { message: "Display name must contain 1 through 255 characters.", name: "TypeError" },
    { message: "Policy key must contain 1 through 128 characters.", name: "TypeError" },
    { message: "Policy key must contain 1 through 128 characters.", name: "TypeError" },
  ]);
  await expect(organizations.count()).resolves.toBe(organizationCount);
  await expect(policies.count()).resolves.toBe(policyCount);
}

async function verifyRollback(
  fixture: StageOneFixture,
  matrixCase: MatrixCase,
) {
  const { dataSource, namespace } = fixture;
  const stageOneOrdinals = expectedMigrationOrdinals[matrixCase.mode]
    .filter((ordinal) => ordinal !== "0000000000010");
  await dataSource.undoLastMigration();
  expect(migrationOrdinals(await migrationNames(dataSource)))
    .toEqual(stageOneOrdinals);
  expect(await namespaceTables(dataSource, namespace))
    .toEqual(expectedConfiguredTables(namespace));

  await dataSource.undoLastMigration();
  expect(migrationOrdinals(await migrationNames(dataSource))).toEqual(
    stageOneOrdinals.slice(0, -1),
  );
  const afterOperationalRollback = await namespaceTables(dataSource, namespace);
  expect(afterOperationalRollback).toEqual([
    ...expectedCatalogTables(namespace),
    ...expectedStageZeroTables(namespace),
  ].sort());
  expect(afterOperationalRollback).not.toContain(
    namespaceTableName(namespace, "audit_entry"),
  );
  expect(afterOperationalRollback).not.toContain(
    namespaceTableName(namespace, "idempotency_record"),
  );
  if (matrixCase.mode === "postgres-schema") {
    expect(await postgresSchemaExists(dataSource, namespace)).toBe(true);
  }

  await dataSource.undoLastMigration();
  expect(migrationOrdinals(await migrationNames(dataSource))).toEqual(
    matrixCase.mode === "sqlite-prefix"
      ? ["0000000000001", "0000000000002"]
      : ["0000000000001"],
  );
  const afterCatalogRollback = await namespaceTables(dataSource, namespace);
  expect(afterCatalogRollback).toEqual(expectedStageZeroTables(namespace));
  for (const tableName of expectedStageOneTables(namespace)) {
    expect(afterCatalogRollback).not.toContain(tableName);
  }
  if (matrixCase.mode === "postgres-schema") {
    expect(await postgresSchemaExists(dataSource, namespace)).toBe(true);
  }

  if (matrixCase.mode === "sqlite-prefix") {
    await dataSource.undoLastMigration();
    expect(migrationOrdinals(await migrationNames(dataSource)))
      .toEqual(["0000000000001"]);
    const afterProtocolRollback = await namespaceTables(dataSource, namespace);
    expect(afterProtocolRollback).toEqual(
      expectedStageZeroTables(namespace, false),
    );
    expect(afterProtocolRollback).not.toContain(
      namespaceTableName(namespace, "protocol_protection_guard"),
    );
    expect(afterProtocolRollback).not.toContain(
      namespaceTableName(namespace, "protocol_record"),
    );
  }
  await dataSource.undoLastMigration();
  expect(await migrationNames(dataSource)).toEqual([]);
  expect(await namespaceTables(dataSource, namespace)).toEqual([]);
  if (matrixCase.mode === "postgres-schema") {
    expect(await postgresSchemaExists(dataSource, namespace)).toBe(false);
  }
  if (matrixCase.mode === "mysql-database") {
    expect(await mysqlDatabaseExists(dataSource, namespace)).toBe(true);
  }
  await expect(hostMarkerValue(dataSource)).resolves.toBe("preserved");
}

describe("Stage 1 tenancy persistence matrix", () => {
  test("disposes the database fixture after data source destruction fails", async () => {
    const calls: string[] = [];
    const destroyError = new Error("data source destroy failed");
    const resources = {
      dataSource: {
        isInitialized: true,
        destroy: async () => {
          calls.push("destroy");
          throw destroyError;
        },
      },
      databaseFixture: {
        dispose: async () => {
          calls.push("dispose");
        },
      },
    } satisfies StageOneCleanupResources;

    await expect(disposeStageOneResources(resources)).rejects.toBe(destroyError);
    expect(calls).toEqual(["destroy", "dispose"]);
  });

  test.each(matrixCases)(
    "verifies $mode",
    async (matrixCase) => {
      const fixture = await createStageOneFixture(matrixCase);
      try {
        expect(migrationOrdinals(await migrationNames(fixture.dataSource)))
          .toEqual(expectedMigrationOrdinals[matrixCase.mode]);
        expect(await namespaceTables(fixture.dataSource, fixture.namespace))
          .toEqual(expectedConfiguredTables(fixture.namespace));
        expect(await hostStageOneTables(
          fixture.dataSource,
          fixture.databaseFixture,
        )).toEqual([]);
        expect(await hostMarkerValue(fixture.dataSource)).toBe("preserved");

        for (const contractCase of tenantContract(
          fixture,
          `Stage 1 ${matrixCase.mode}`,
        )) {
          await contractCase.run();
        }
        await verifyHierarchy(fixture);
        await verifyPolicies(fixture);
        await verifyOperationalPersistence(fixture);
        await verifyBoundaries(fixture);
        await verifyRollback(fixture, matrixCase);
      } finally {
        await disposeStageOneFixture(fixture);
      }
    },
    120_000,
  );
});
