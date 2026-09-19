import {
  requireOrganizationContext,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import type { DataSource, QueryRunner } from "typeorm";
import { describe, expect, test, vi } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmTenancyRepositories,
  type DatabaseNamespace,
} from "../src/index.js";
import { namespaceTableName } from "../src/namespace.js";

const modes = [
  "PostgreSQL schema",
  "MySQL database",
  "MySQL prefix",
  "SQLite prefix",
] as const;

const sqliteCatalogDependentBaseNames = [
  "membership_scope_assignment",
  "resource_scope_assignment",
  "resource_pool_membership",
  "offering_assignment_policy",
  "resource_requirement",
  "resource_requirement_eligibility",
  "occurrence",
  "booking_series",
  "booking",
  "booking_allocation",
  "booking_occurrence_override",
  "waitlist_entry",
] as const;

function context(organizationId: string) {
  const requestContext: ReserbaseRequestContext = Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId: `actor-${organizationId}`,
    }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `request-${organizationId}`,
  });
  return requireOrganizationContext(requestContext);
}

function namespaceFor(
  mode: typeof modes[number],
  namespaceDatabaseName: string,
): DatabaseNamespace {
  if (mode === "PostgreSQL schema") {
    return createDatabaseNamespace({
      dialect: "postgres",
      schema: "catalog_authorization",
    });
  }
  if (mode === "MySQL database") {
    return createDatabaseNamespace({
      dialect: "mysql",
      database: namespaceDatabaseName,
    });
  }
  if (mode === "MySQL prefix") {
    return createDatabaseNamespace({
      dialect: "mysql",
      tablePrefix: "catalog_auth_",
    });
  }
  return createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "catalog_auth_",
  });
}

function createCatalogAuthorizationConfiguration(
  namespace: ReturnType<typeof createDatabaseNamespace>,
) {
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  return {
    ...configuration,
    migrations: configuration.migrations.filter(({ name }) => (
      !name.endsWith("0000000000011")
      && !name.endsWith("0000000000012")
      && !name.endsWith("0000000000013")
    )),
  };
}

async function createFixture(mode: typeof modes[number]) {
  const dialect = mode === "PostgreSQL schema"
    ? "postgres"
    : mode.startsWith("MySQL")
      ? "mysql"
      : "sqlite";
  const fixture = await createDatabaseFixture(dialect);
  const namespace = namespaceFor(mode, fixture.namespaceDatabaseName);
  const dataSource = fixture.createDataSource(
    createCatalogAuthorizationConfiguration(namespace),
  );
  await dataSource.initialize();
  await dataSource.runMigrations();
  const repositories = createTypeOrmTenancyRepositories(dataSource);

  for (const organizationId of ["organization-a", "organization-b"]) {
    await repositories.systemOrganizations.insert({
      organizationId,
      displayName: organizationId,
      state: "ACTIVE",
    });
  }
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "principal-a", kind: "principal" },
    { principalId: "principal-b", kind: "principal" },
  ]);
  for (const organizationId of ["organization-a", "organization-b"]) {
    await dataSource.getRepository("ReserbaseScopeNode").insert({
      organizationId,
      scopeNodeId: "scope",
      displayName: "Scope",
      kind: "LOCATION",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbaseScopeAncestry").insert({
      organizationId,
      ancestorScopeNodeId: "scope",
      descendantScopeNodeId: "scope",
      depth: 0,
    });
    await repositories.services.insert(context(organizationId), {
      serviceId: "service",
      displayName: "Service",
      state: "ACTIVE",
    });
  }
  await repositories.memberships.insert(context("organization-a"), {
    membershipId: "membership-a",
    principalId: "principal-a",
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: [],
    permissionIds: ["reserbase.catalog.publish"],
    state: "ACTIVE",
  } as never);
  await repositories.memberships.insert(context("organization-b"), {
    membershipId: "membership-b",
    principalId: "principal-b",
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: [],
    permissionIds: [],
    state: "ACTIVE",
  } as never);

  return { dataSource, fixture, repositories };
}

async function dispose(
  dataSource: DataSource | undefined,
  fixture: Awaited<ReturnType<typeof createDatabaseFixture>> | undefined,
) {
  try {
    if (dataSource?.isInitialized) {
      await dataSource.destroy();
    }
  } finally {
    await fixture?.dispose();
  }
}

function tablePath(namespace: DatabaseNamespace, baseName: string) {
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

function column(namespace: DatabaseNamespace, name: string) {
  return namespace.dialect === "mysql" ? `\`${name}\`` : `"${name}"`;
}

function metadataTablePath(
  namespace: DatabaseNamespace,
  baseName: string,
) {
  const tableName = namespaceTableName(namespace, baseName);
  if (namespace.dialect === "postgres") {
    return `${namespace.schema}.${tableName}`;
  }
  if (namespace.dialect === "mysql" && namespace.strategy === "database") {
    return `${namespace.database}.${tableName}`;
  }
  return tableName;
}

async function insertLegacyRow(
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
    `INSERT INTO ${tablePath(namespace, baseName)} (`
      + columns.map(quote).join(", ")
      + `) VALUES (${placeholders})`,
    Object.values(row),
  );
}

async function catalogSchemaSnapshot(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const queryRunner = dataSource.createQueryRunner();
  try {
    const snapshots = [];
    for (const baseName of ["membership", "resource", "service_offering"]) {
      const table = await queryRunner.getTable(
        metadataTablePath(namespace, baseName),
      );
      if (table === undefined) {
        throw new Error(`Missing ${baseName} table.`);
      }
      snapshots.push({
        baseName,
        columns: table.columns.map((column) => ({
          name: column.name,
          type: column.type,
          length: column.length,
          nullable: column.isNullable,
          primary: column.isPrimary,
          default: column.default,
        })).sort((left, right) => (left.name ?? "").localeCompare(
          right.name ?? "",
        )),
        foreignKeys: table.foreignKeys.map((foreignKey) => ({
          name: foreignKey.name,
          columns: [...foreignKey.columnNames],
          referencedTable: foreignKey.referencedTableName,
          referencedColumns: [...foreignKey.referencedColumnNames],
          onDelete: foreignKey.onDelete,
        })).sort((left, right) => (left.name ?? "").localeCompare(
          right.name ?? "",
        )),
        checks: table.checks.map((check) => ({
          name: check.name,
          expression: (check.expression ?? "").replaceAll(/[()\s]+/g, ""),
        })).sort((left, right) => (left.name ?? "").localeCompare(
          right.name ?? "",
        )),
        indices: table.indices.map((index) => ({
          name: index.name,
          columns: [...index.columnNames],
          unique: index.isUnique,
        })).sort((left, right) => (left.name ?? "").localeCompare(
          right.name ?? "",
        )),
        uniques: table.uniques.map((unique) => ({
          name: unique.name,
          columns: [...unique.columnNames],
        })).sort((left, right) => (left.name ?? "").localeCompare(
          right.name ?? "",
        )),
      });
    }
    return snapshots;
  } finally {
    await queryRunner.release();
  }
}

async function seedStageTwoCatalog(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  await insertLegacyRow(dataSource, namespace, "compatibility_proof", {
    id: "host-marker",
    value: "host-owned-value",
  });
  await insertLegacyRow(dataSource, namespace, "organization", {
    organization_id: "legacy-organization",
    display_name: "Legacy organization",
    state: "ACTIVE",
  });
  await insertLegacyRow(dataSource, namespace, "principal", {
    principal_id: "legacy-principal",
    kind: "principal",
  });
  await insertLegacyRow(dataSource, namespace, "scope_node", {
    organization_id: "legacy-organization",
    scope_node_id: "legacy-scope",
    display_name: "Legacy scope",
    kind: "LOCATION",
    parent_scope_node_id: null,
    state: "ACTIVE",
  });
  await insertLegacyRow(dataSource, namespace, "membership", {
    organization_id: "legacy-organization",
    membership_id: "legacy-membership",
    principal_id: "legacy-principal",
    roles: '["CUSTOMER"]',
    state: "ACTIVE",
  });
  await insertLegacyRow(dataSource, namespace, "resource", {
    organization_id: "legacy-organization",
    resource_id: "legacy-resource",
    primary_scope_node_id: "legacy-scope",
    display_name: "Legacy resource",
    capacity_state: "VALUE",
    capacity_value: 1,
    state: "ACTIVE",
  });
  await insertLegacyRow(dataSource, namespace, "service", {
    organization_id: "legacy-organization",
    service_id: "legacy-service",
    display_name: "Legacy service",
    state: "ACTIVE",
  });
  await insertLegacyRow(dataSource, namespace, "service_offering", {
    organization_id: "legacy-organization",
    service_offering_id: "legacy-offering",
    service_id: "legacy-service",
    scope_node_id: "legacy-scope",
    display_name: "Legacy offering",
    inventory_mode: "ON_DEMAND",
    state: "ACTIVE",
  });
}

async function seedStageTwoCatalogDependentGraph(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const organizationId = "legacy-organization";
  const scopeNodeId = "legacy-scope";
  const principalId = "legacy-principal";
  const membershipId = "legacy-membership";
  const resourceId = "legacy-resource";
  const serviceOfferingId = "legacy-offering";
  const resourcePoolId = "legacy-pool";
  const resourceRequirementId = "legacy-requirement";
  const occurrenceId = "legacy-occurrence";
  const bookingSeriesId = "legacy-series";
  const bookingId = "legacy-booking";
  const recurrenceId = "20260720T090000Z";
  const startAt = "2026-07-20T09:00:00.000Z";
  const endAt = "2026-07-20T10:00:00.000Z";
  const now = "2026-07-20T00:00:00.000Z";

  await insertLegacyRow(dataSource, namespace, "resource_pool", {
    organization_id: organizationId,
    resource_pool_id: resourcePoolId,
    display_name: "Legacy pool",
    state: "ACTIVE",
  });
  await insertLegacyRow(dataSource, namespace, "membership_scope_assignment", {
    organization_id: organizationId,
    membership_id: membershipId,
    scope_node_id: scopeNodeId,
  });
  await insertLegacyRow(dataSource, namespace, "resource_scope_assignment", {
    organization_id: organizationId,
    resource_id: resourceId,
    scope_node_id: scopeNodeId,
  });
  await insertLegacyRow(dataSource, namespace, "resource_pool_membership", {
    organization_id: organizationId,
    resource_pool_id: resourcePoolId,
    resource_id: resourceId,
  });
  await insertLegacyRow(dataSource, namespace, "offering_assignment_policy", {
    organization_id: organizationId,
    service_offering_id: serviceOfferingId,
    assignment_policy: "ASSIGN_AT_HOLD",
  });
  await insertLegacyRow(dataSource, namespace, "resource_requirement", {
    organization_id: organizationId,
    resource_requirement_id: resourceRequirementId,
    service_offering_id: serviceOfferingId,
    target_kind: "RESOURCE",
    target_resource_id: resourceId,
    target_resource_pool_id: null,
    resource_count: 1,
    capacity_units_per_resource: 1,
    customer_selection_allowed: 1,
    deferred_pool_capacity: null,
    state: "ACTIVE",
  });
  await insertLegacyRow(
    dataSource,
    namespace,
    "resource_requirement_eligibility",
    {
      organization_id: organizationId,
      resource_requirement_id: resourceRequirementId,
      resource_id: resourceId,
    },
  );
  await insertLegacyRow(dataSource, namespace, "occurrence", {
    organization_id: organizationId,
    occurrence_id: occurrenceId,
    service_offering_id: serviceOfferingId,
    scope_node_id: scopeNodeId,
    start_at: startAt,
    end_at: endAt,
    time_zone: "UTC",
    state: "PUBLISHED",
    capacity_state: "FINITE",
    capacity: 4,
    reserved_quantity: 1,
  });
  await insertLegacyRow(dataSource, namespace, "booking_series", {
    organization_id: organizationId,
    booking_series_id: bookingSeriesId,
    service_offering_id: serviceOfferingId,
    scope_node_id: scopeNodeId,
    created_by_principal_id: principalId,
    first_recurrence_id: recurrenceId,
    last_recurrence_id: recurrenceId,
    first_local_date: "2026-07-20",
    local_start_time: "09:00",
    duration_minutes: 60,
    time_zone: "UTC",
    recurrence_rule: '{"frequency":"WEEKLY"}',
    limits_snapshot: '{"maxOccurrences":1}',
    exclusions: "[]",
    created_at: now,
    updated_at: now,
  });
  await insertLegacyRow(dataSource, namespace, "booking", {
    organization_id: organizationId,
    booking_id: bookingId,
    service_offering_id: serviceOfferingId,
    scope_node_id: scopeNodeId,
    created_by_principal_id: principalId,
    occurrence_id: occurrenceId,
    booking_series_id: bookingSeriesId,
    recurrence_id: recurrenceId,
    start_at: startAt,
    end_at: endAt,
    time_zone: "UTC",
    party_size: 1,
    participant_ids: "[]",
    status: "CONFIRMED",
    policy_snapshot: "{}",
    price_snapshot: '{"amount":25000,"currency":"KRW"}',
    unmet_requirements: "[]",
    hold_expires_at: null,
    cancelled_at: null,
    cancelled_by_principal_id: null,
    cancellation_reason: null,
    completed_at: null,
    completed_by_principal_id: null,
    external_identifiers: "{}",
    metadata: "{}",
    created_at: now,
    updated_at: now,
  });
  await insertLegacyRow(dataSource, namespace, "booking_allocation", {
    organization_id: organizationId,
    booking_allocation_id: "legacy-allocation",
    booking_id: bookingId,
    resource_requirement_id: resourceRequirementId,
    target_kind: "RESOURCE",
    target_id: resourceId,
    quantity: 1,
    allocation_start_at: startAt,
    allocation_end_at: endAt,
    time_zone: "UTC",
  });
  await insertLegacyRow(dataSource, namespace, "booking_occurrence_override", {
    organization_id: organizationId,
    override_id: "legacy-override",
    booking_series_id: bookingSeriesId,
    recurrence_id: "20260727T090000Z",
    kind: "EXCLUSION",
    replacement_start_at: null,
    replacement_end_at: null,
    created_at: now,
  });
  await insertLegacyRow(dataSource, namespace, "waitlist_entry", {
    organization_id: organizationId,
    waitlist_entry_id: "legacy-waitlist",
    created_by_principal_id: principalId,
    service_offering_id: serviceOfferingId,
    scope_node_id: scopeNodeId,
    target_kind: "FIXED_OCCURRENCE",
    occurrence_id: occurrenceId,
    booking_series_id: bookingSeriesId,
    recurrence_id: recurrenceId,
    start_at: null,
    end_at: null,
    time_zone: null,
    resource_preferences: `[{"resourceId":"${resourceId}"}]`,
    quantity: 1,
    promotion_policy: "FIFO_HOLD",
    state: "WAITING",
    eligibility_status: "ELIGIBLE",
    eligibility_reason: null,
    offer_expires_at: null,
    promotion_claim_id: null,
    promotion_claimed_at: null,
    created_at: now,
    updated_at: now,
  });
}

async function sqliteCatalogDependentGraphSnapshot(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const snapshots = [];
  for (const baseName of sqliteCatalogDependentBaseNames) {
    const tableName = namespaceTableName(namespace, baseName);
    snapshots.push({
      baseName,
      rows: await dataSource.query(`SELECT * FROM "${tableName}" ORDER BY rowid`),
      schema: await dataSource.query(
        `SELECT type, name, tbl_name, sql FROM sqlite_master `
          + `WHERE tbl_name = ? AND type IN ('table', 'index') `
          + `AND sql IS NOT NULL ORDER BY type, name`,
        [tableName],
      ),
    });
  }
  return snapshots;
}

async function sqliteCatalogMigrationStateSnapshot(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const data = [];
  for (const baseName of [
    "membership",
    "resource",
    "service_offering",
    ...sqliteCatalogDependentBaseNames,
  ]) {
    const tableName = namespaceTableName(namespace, baseName);
    data.push({
      baseName,
      rows: await dataSource.query(
        `SELECT rowid AS "__rowid", * FROM "${tableName}" ORDER BY rowid`,
      ),
    });
  }
  const auditTable = namespaceTableName(namespace, "host_catalog_trigger_audit");
  const [{ table_count: auditTableCount }] = await dataSource.query(
    `SELECT COUNT(*) AS table_count FROM sqlite_master `
      + `WHERE type = 'table' AND name = ?`,
    [auditTable],
  ) as Array<{ table_count: number }>;
  return {
    data,
    triggerAudit: auditTableCount === 0
      ? []
      : await dataSource.query(`SELECT * FROM "${auditTable}" ORDER BY rowid`),
    schema: await dataSource.query(
      `SELECT type, name, tbl_name, sql FROM sqlite_master `
        + `WHERE sql IS NOT NULL ORDER BY type, name`,
    ),
    migrationHistory: await dataSource.query(
      `SELECT * FROM "migrations" ORDER BY "id"`,
    ),
    temporarySchema: await dataSource.query(
      `SELECT type, name, tbl_name, sql FROM sqlite_temp_master `
        + `ORDER BY type, name`,
    ),
  };
}

function injectSqliteCatalogMigrationFailure(
  dataSource: DataSource,
  direction: "up" | "down",
  point: "schema" | "restoration",
) {
  const createQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  return vi.spyOn(dataSource, "createQueryRunner").mockImplementation((mode) => {
    const queryRunner = createQueryRunner(mode);
    let injected = false;
    if (point === "schema") {
      if (direction === "up") {
        const addColumn = queryRunner.addColumn.bind(queryRunner);
        queryRunner.addColumn = (async (...arguments_: Parameters<
          QueryRunner["addColumn"]
        >) => {
          const result = await addColumn(...arguments_);
          if (!injected) {
            injected = true;
            throw new Error("Injected catalog schema failure.");
          }
          return result;
        }) as QueryRunner["addColumn"];
      } else {
        const dropCheckConstraint = queryRunner.dropCheckConstraint.bind(
          queryRunner,
        );
        queryRunner.dropCheckConstraint = (async (...arguments_: Parameters<
          QueryRunner["dropCheckConstraint"]
        >) => {
          const result = await dropCheckConstraint(...arguments_);
          if (!injected) {
            injected = true;
            throw new Error("Injected catalog schema failure.");
          }
          return result;
        }) as QueryRunner["dropCheckConstraint"];
      }
    } else {
      const query = queryRunner.query.bind(queryRunner);
      queryRunner.query = (async (
        statement: string,
        parameters?: unknown[],
        useStructuredResult?: true,
      ) => {
        const result = useStructuredResult === true
          ? await query(statement, parameters, true)
          : await query(statement, parameters);
        if (
          !injected
          && statement.startsWith("INSERT INTO")
          && statement.includes("_backup_")
        ) {
          injected = true;
          throw new Error("Injected catalog restoration failure.");
        }
        return result;
      }) as QueryRunner["query"];
    }
    return queryRunner;
  });
}

async function seedSqliteCatalogMigrationTriggers(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const auditTable = namespaceTableName(namespace, "host_catalog_trigger_audit");
  const resourceTable = namespaceTableName(namespace, "resource");
  const assignmentTable = namespaceTableName(
    namespace,
    "membership_scope_assignment",
  );
  await dataSource.query(
    `CREATE TABLE "${auditTable}" ("event" text NOT NULL)`,
  );
  for (const [token, timing, tableName, event] of [
    ["resource_insert", "INSERT", resourceTable, "resource-insert"],
    ["resource_delete", "DELETE", resourceTable, "resource-delete"],
    ["assignment_insert", "INSERT", assignmentTable, "assignment-insert"],
    ["assignment_delete", "DELETE", assignmentTable, "assignment-delete"],
  ] as const) {
    const triggerName = namespaceTableName(
      namespace,
      `host_catalog_${token}_trigger`,
    );
    await dataSource.query(
      `CREATE TRIGGER "${triggerName}" AFTER ${timing} ON "${tableName}" `
        + `BEGIN INSERT INTO "${auditTable}" ("event") VALUES ('${event}'); END`,
    );
  }
}

async function sqliteCatalogTriggerSnapshot(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const auditTable = namespaceTableName(namespace, "host_catalog_trigger_audit");
  const triggerPrefix = namespaceTableName(namespace, "host_catalog_");
  return {
    auditRows: await dataSource.query(
      `SELECT * FROM "${auditTable}" ORDER BY rowid`,
    ),
    triggers: await dataSource.query(
      `SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' `
        + `AND name LIKE ? ORDER BY name`,
      [`${triggerPrefix}%_trigger`],
    ),
  };
}

async function seedSqliteCaseInsensitiveCatalogDependent(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const childTable = namespaceTableName(
    namespace,
    "host_catalog_case_child",
  );
  const resourceTable = namespaceTableName(namespace, "resource");
  const auditTable = namespaceTableName(
    namespace,
    "host_catalog_case_audit",
  );
  const triggerName = namespaceTableName(
    namespace,
    "host_catalog_case_trigger",
  );
  await dataSource.query(
    `CREATE TABLE "${childTable}" (`
      + `"id" text PRIMARY KEY, "organization_id" text NOT NULL, `
      + `"resource_id" text NOT NULL, `
      + `FOREIGN KEY ("organization_id", "resource_id") REFERENCES `
      + `"${resourceTable.toUpperCase()}" ("organization_id", "resource_id") `
      + `ON DELETE CASCADE)`,
  );
  await dataSource.query(
    `CREATE TABLE "${auditTable}" ("event" text NOT NULL)`,
  );
  await dataSource.query(
    `INSERT INTO "${childTable}" (`
      + `rowid, id, organization_id, resource_id) VALUES (`
      + `921, 'case-child', 'legacy-organization', 'legacy-resource')`,
  );
  await dataSource.query(
    `CREATE TRIGGER "${triggerName}" AFTER DELETE ON `
      + `"${childTable.toUpperCase()}" BEGIN INSERT INTO "${auditTable}" `
      + `("event") VALUES ('case-delete'); END`,
  );
}

async function sqliteCaseInsensitiveCatalogDependentSnapshot(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const childTable = namespaceTableName(
    namespace,
    "host_catalog_case_child",
  );
  const auditTable = namespaceTableName(
    namespace,
    "host_catalog_case_audit",
  );
  const triggerName = namespaceTableName(
    namespace,
    "host_catalog_case_trigger",
  );
  return {
    childRows: await dataSource.query(
      `SELECT rowid AS "__rowid", * FROM "${childTable}" ORDER BY rowid`,
    ),
    auditRows: await dataSource.query(
      `SELECT * FROM "${auditTable}" ORDER BY rowid`,
    ),
    trigger: await dataSource.query(
      `SELECT name, tbl_name, sql FROM sqlite_master `
        + `WHERE type = 'trigger' AND name = ?`,
      [triggerName],
    ),
  };
}

async function seedSqliteCyclicCatalogDependents(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const tableA = namespaceTableName(namespace, "host_catalog_cycle_a");
  const tableB = namespaceTableName(namespace, "host_catalog_cycle_b");
  const resourceTable = namespaceTableName(namespace, "resource");
  await dataSource.query(
    `CREATE TABLE "${tableA}" (`
      + `"id" text PRIMARY KEY, "organization_id" text NOT NULL, `
      + `"resource_id" text NOT NULL, "b_id" text NOT NULL, `
      + `FOREIGN KEY ("organization_id", "resource_id") REFERENCES `
      + `"${resourceTable}" ("organization_id", "resource_id") `
      + `ON DELETE CASCADE, FOREIGN KEY ("b_id") REFERENCES `
      + `"${tableB}" ("id") ON DELETE CASCADE)`,
  );
  await dataSource.query(
    `CREATE TABLE "${tableB}" (`
      + `"id" text PRIMARY KEY, "a_id" text NOT NULL, `
      + `FOREIGN KEY ("a_id") REFERENCES "${tableA}" ("id") `
      + `ON DELETE CASCADE)`,
  );
  await dataSource.transaction(async (manager) => {
    await manager.query("PRAGMA defer_foreign_keys = ON");
    await manager.query(
      `INSERT INTO "${tableA}" (rowid, id, organization_id, resource_id, b_id) `
        + `VALUES (701, 'a', 'legacy-organization', 'legacy-resource', 'b')`,
    );
    await manager.query(
      `INSERT INTO "${tableB}" (rowid, id, a_id) VALUES (702, 'b', 'a')`,
    );
  });
}

async function sqliteCyclicCatalogDependentSnapshot(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const snapshots = [];
  for (const baseName of ["host_catalog_cycle_a", "host_catalog_cycle_b"]) {
    const tableName = namespaceTableName(namespace, baseName);
    snapshots.push({
      baseName,
      rows: await dataSource.query(
        `SELECT rowid AS "__rowid", * FROM "${tableName}" ORDER BY rowid`,
      ),
      schema: await dataSource.query(
        `SELECT type, name, tbl_name, sql FROM sqlite_master `
          + `WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type, name`,
        [tableName],
      ),
    });
  }
  return snapshots;
}

async function seedSqliteCatalogRowIdentityDependents(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const rowidTable = namespaceTableName(namespace, "host_catalog_rowid");
  const generatedTable = namespaceTableName(namespace, "host_catalog_generated");
  const withoutRowidTable = namespaceTableName(
    namespace,
    "host_catalog_without_rowid",
  );
  const membershipTable = namespaceTableName(namespace, "membership");
  const offeringTable = namespaceTableName(namespace, "service_offering");
  await dataSource.query(
    `CREATE TABLE "${rowidTable}" (`
      + `"id" text PRIMARY KEY, "organization_id" text NOT NULL, `
      + `"membership_id" text NOT NULL, "label" text NOT NULL, `
      + `FOREIGN KEY ("organization_id", "membership_id") REFERENCES `
      + `"${membershipTable}" ("organization_id", "membership_id") `
      + `ON DELETE CASCADE)`,
  );
  await dataSource.query(
    `CREATE TABLE "${generatedTable}" (`
      + `"id" text PRIMARY KEY, "organization_id" text NOT NULL, `
      + `"service_offering_id" text NOT NULL, "base_value" integer NOT NULL, `
      + `"derived_value" integer GENERATED ALWAYS AS ("base_value" * 2) STORED, `
      + `FOREIGN KEY ("organization_id", "service_offering_id") REFERENCES `
      + `"${offeringTable}" ("organization_id", "service_offering_id") `
      + `ON DELETE CASCADE)`,
  );
  await dataSource.query(
    `CREATE TABLE "${withoutRowidTable}" (`
      + `"organization_id" text NOT NULL, "membership_id" text NOT NULL, `
      + `"id" text NOT NULL, "label" text NOT NULL, `
      + `PRIMARY KEY ("organization_id", "id"), `
      + `FOREIGN KEY ("organization_id", "membership_id") REFERENCES `
      + `"${membershipTable}" ("organization_id", "membership_id") `
      + `ON DELETE CASCADE) WITHOUT ROWID`,
  );
  await dataSource.query(
    `INSERT INTO "${rowidTable}" (rowid, id, organization_id, membership_id, label) `
      + `VALUES (911, 'rowid', 'legacy-organization', 'legacy-membership', 'kept')`,
  );
  await dataSource.query(
    `INSERT INTO "${generatedTable}" (`
      + `rowid, id, organization_id, service_offering_id, base_value) `
      + `VALUES (912, 'generated', 'legacy-organization', `
      + `'legacy-offering', 21)`,
  );
  await dataSource.query(
    `INSERT INTO "${withoutRowidTable}" (`
      + `organization_id, membership_id, id, label) VALUES (`
      + `'legacy-organization', 'legacy-membership', 'without-rowid', 'kept')`,
  );
}

async function sqliteCatalogRowIdentitySnapshot(
  dataSource: DataSource,
  namespace: DatabaseNamespace,
) {
  const snapshots = [];
  for (const [baseName, hasRowid] of [
    ["host_catalog_rowid", true],
    ["host_catalog_generated", true],
    ["host_catalog_without_rowid", false],
  ] as const) {
    const tableName = namespaceTableName(namespace, baseName);
    snapshots.push({
      baseName,
      rows: await dataSource.query(
        hasRowid
          ? `SELECT rowid AS "__rowid", * FROM "${tableName}" ORDER BY rowid`
          : `SELECT * FROM "${tableName}" ORDER BY "organization_id", "id"`,
      ),
      schema: await dataSource.query(
        `SELECT type, name, tbl_name, sql FROM sqlite_master `
          + `WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type, name`,
        [tableName],
      ),
    });
  }
  return snapshots;
}

describe("catalog authorization persistence", () => {
  test.each(modes)("round-trips explicit catalog state in %s mode", async (mode) => {
    let dataSource: DataSource | undefined;
    let databaseFixture: Awaited<ReturnType<typeof createDatabaseFixture>>
      | undefined;
    try {
      const created = await createFixture(mode);
      dataSource = created.dataSource;
      databaseFixture = created.fixture;
      const { repositories } = created;
      const activeContext = context("organization-a");
      const callerPrice = {
        amount: 25_000,
        currency: "KRW",
        tiers: [{ partySize: 2, amount: 45_000 }],
      };

      await repositories.resources.insert(activeContext, {
        resourceId: "resource-organization",
        primaryScopeNodeId: "scope",
        additionalScopeNodeIds: [],
        displayName: "Organization resource",
        capacity: { state: "VALUE", value: 1 },
        ownership: { kind: "ORGANIZATION" },
        state: "ACTIVE",
      } as never);
      await repositories.resources.insert(activeContext, {
        resourceId: "resource-principal",
        primaryScopeNodeId: "scope",
        additionalScopeNodeIds: [],
        displayName: "Principal resource",
        capacity: { state: "VALUE", value: 1 },
        ownership: { kind: "PRINCIPAL", principalId: "principal-a" },
        state: "ACTIVE",
      } as never);

      for (const [index, visibility] of [
        "PUBLIC",
        "ORGANIZATION",
        "INVITE_ONLY",
      ].entries()) {
        await repositories.serviceOfferings.insert(activeContext, {
          serviceOfferingId: `offering-${visibility.toLowerCase()}`,
          serviceId: "service",
          scopeNodeId: "scope",
          displayName: visibility,
          inventoryMode: "ON_DEMAND",
          ownership: index === 0
            ? { kind: "PRINCIPAL", principalId: "principal-a" }
            : { kind: "ORGANIZATION" },
          visibility,
          priceDefinition: index === 1 ? null : callerPrice,
          state: "ACTIVE",
        } as never);
      }
      callerPrice.amount = 1;
      callerPrice.tiers[0]!.amount = 1;

      await expect(repositories.memberships.findById(
        activeContext,
        "membership-a",
      )).resolves.toMatchObject({
        permissionIds: ["reserbase.catalog.publish"],
      });
      await expect(repositories.resources.findById(
        activeContext,
        "resource-organization",
      )).resolves.toMatchObject({ ownership: { kind: "ORGANIZATION" } });
      await expect(repositories.resources.findById(
        activeContext,
        "resource-principal",
      )).resolves.toMatchObject({
        ownership: { kind: "PRINCIPAL", principalId: "principal-a" },
      });
      await expect(repositories.serviceOfferings.findById(
        activeContext,
        "offering-public",
      )).resolves.toMatchObject({
        ownership: { kind: "PRINCIPAL", principalId: "principal-a" },
        visibility: "PUBLIC",
        priceDefinition: {
          amount: 25_000,
          tiers: [{ partySize: 2, amount: 45_000 }],
        },
      });
      await expect(repositories.serviceOfferings.findById(
        activeContext,
        "offering-organization",
      )).resolves.toMatchObject({
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: null,
      });
      await expect(repositories.serviceOfferings.findById(
        activeContext,
        "offering-invite_only",
      )).resolves.toMatchObject({ visibility: "INVITE_ONLY" });
    } finally {
      await dispose(dataSource, databaseFixture);
    }
  }, 30_000);

  test.each(modes)(
    "round-trips the maximum bounded price payload in %s mode",
    async (mode) => {
      let dataSource: DataSource | undefined;
      let databaseFixture: Awaited<ReturnType<typeof createDatabaseFixture>>
        | undefined;
      try {
        const created = await createFixture(mode);
        dataSource = created.dataSource;
        databaseFixture = created.fixture;
        const priceDefinition = {
          components: Array.from({ length: 64 }, (_, index) => (
            String(index).padStart(4, "0") + "x".repeat(4_092)
          )),
        };
        expect(JSON.stringify(priceDefinition).length).toBeGreaterThan(65_535);

        await created.repositories.serviceOfferings.insert(
          context("organization-a"),
          {
            serviceOfferingId: "maximum-price-offering",
            serviceId: "service",
            scopeNodeId: "scope",
            displayName: "Maximum price offering",
            inventoryMode: "ON_DEMAND",
            ownership: { kind: "ORGANIZATION" },
            visibility: "ORGANIZATION",
            priceDefinition,
            state: "ACTIVE",
          } as never,
        );

        await expect(created.repositories.serviceOfferings.findById(
          context("organization-a"),
          "maximum-price-offering",
        )).resolves.toMatchObject({ priceDefinition });
        const namespace = namespaceFor(mode, databaseFixture.namespaceDatabaseName);
        const queryRunner = dataSource.createQueryRunner();
        try {
          const offeringTable = await queryRunner.getTable(
            metadataTablePath(namespace, "service_offering"),
          );
          expect(offeringTable?.findColumnByName("price_definition")?.type)
            .toBe(mode.startsWith("MySQL") ? "longtext" : "text");
        } finally {
          await queryRunner.release();
        }
      } finally {
        await dispose(dataSource, databaseFixture);
      }
    },
    30_000,
  );

  test.each(modes)(
    "persists grant revocation without changing catalog or booking state in %s mode",
    async (mode) => {
      let dataSource: DataSource | undefined;
      let databaseFixture: Awaited<ReturnType<typeof createDatabaseFixture>>
        | undefined;
      try {
        const created = await createFixture(mode);
        dataSource = created.dataSource;
        databaseFixture = created.fixture;
        const activeContext = context("organization-a");
        const namespace = namespaceFor(mode, databaseFixture.namespaceDatabaseName);
        await created.repositories.resources.insert(activeContext, {
          resourceId: "published-resource",
          primaryScopeNodeId: "scope",
          additionalScopeNodeIds: [],
          displayName: "Published resource",
          capacity: { state: "VALUE", value: 1 },
          ownership: { kind: "PRINCIPAL", principalId: "principal-a" },
          state: "ACTIVE",
        } as never);
        await created.repositories.serviceOfferings.insert(activeContext, {
          serviceOfferingId: "published-offering",
          serviceId: "service",
          scopeNodeId: "scope",
          displayName: "Published offering",
          inventoryMode: "ON_DEMAND",
          ownership: { kind: "PRINCIPAL", principalId: "principal-a" },
          visibility: "PUBLIC",
          priceDefinition: { amount: 25_000, currency: "KRW" },
          state: "ACTIVE",
        } as never);
        await insertLegacyRow(dataSource, namespace, "booking", {
          organization_id: "organization-a",
          booking_id: "existing-booking",
          service_offering_id: "published-offering",
          scope_node_id: "scope",
          created_by_principal_id: "principal-a",
          occurrence_id: null,
          booking_series_id: null,
          recurrence_id: null,
          start_at: "2026-07-20 09:00:00.000",
          end_at: "2026-07-20 10:00:00.000",
          time_zone: "UTC",
          party_size: 1,
          participant_ids: "[]",
          status: "CONFIRMED",
          policy_snapshot: "{}",
          price_snapshot: '{"amount":25000,"currency":"KRW"}',
          unmet_requirements: "[]",
          hold_expires_at: null,
          cancelled_at: null,
          cancelled_by_principal_id: null,
          cancellation_reason: null,
          completed_at: null,
          completed_by_principal_id: null,
          external_identifiers: "{}",
          metadata: "{}",
          created_at: "2026-07-20 00:00:00.000",
          updated_at: "2026-07-20 00:00:00.000",
        });

        const resourceBefore = await created.repositories.resources.findById(
          activeContext,
          "published-resource",
        );
        const offeringBefore = await created.repositories.serviceOfferings.findById(
          activeContext,
          "published-offering",
        );
        const bookingBefore = await dataSource.query(
          `SELECT * FROM ${tablePath(namespace, "booking")} WHERE `
            + `${column(namespace, "booking_id")} = `
            + `${mode === "PostgreSQL schema" ? "$1" : "?"}`,
          ["existing-booking"],
        );
        await expect(created.repositories.memberships.findById(
          activeContext,
          "membership-a",
        )).resolves.toMatchObject({
          roles: ["CUSTOMER"],
          permissionIds: ["reserbase.catalog.publish"],
        });

        await expect(created.repositories.memberships.update(
          activeContext,
          "membership-a",
          {
            roles: ["CUSTOMER"],
            assignedScopeNodeIds: [],
            permissionIds: [],
          },
        )).resolves.toMatchObject({
          roles: ["CUSTOMER"],
          permissionIds: [],
        });
        await expect(created.repositories.resources.findById(
          activeContext,
          "published-resource",
        )).resolves.toEqual(resourceBefore);
        await expect(created.repositories.serviceOfferings.findById(
          activeContext,
          "published-offering",
        )).resolves.toEqual(offeringBefore);
        await expect(dataSource.query(
          `SELECT * FROM ${tablePath(namespace, "booking")} WHERE `
            + `${column(namespace, "booking_id")} = `
            + `${mode === "PostgreSQL schema" ? "$1" : "?"}`,
          ["existing-booking"],
        )).resolves.toEqual(bookingBefore);
      } finally {
        await dispose(dataSource, databaseFixture);
      }
    },
    30_000,
  );

  test.each(modes)(
    "rejects a cross-organization owner principal without disclosure in %s mode",
    async (mode) => {
      let dataSource: DataSource | undefined;
      let databaseFixture: Awaited<ReturnType<typeof createDatabaseFixture>>
        | undefined;
      try {
        const created = await createFixture(mode);
        dataSource = created.dataSource;
        databaseFixture = created.fixture;
        const { repositories } = created;
        const activeContext = context("organization-a");

        await expect(repositories.resources.insert(activeContext, {
          resourceId: "cross-tenant-resource",
          primaryScopeNodeId: "scope",
          additionalScopeNodeIds: [],
          displayName: "Hidden owner",
          capacity: { state: "VALUE", value: 1 },
          ownership: { kind: "PRINCIPAL", principalId: "principal-b" },
          state: "ACTIVE",
        } as never)).rejects.toMatchObject({
          name: "StableError",
          code: "TENANT_RECORD_NOT_FOUND",
        });

        await expect(repositories.serviceOfferings.insert(activeContext, {
          serviceOfferingId: "cross-tenant-offering",
          serviceId: "service",
          scopeNodeId: "scope",
          displayName: "Hidden owner",
          inventoryMode: "ON_DEMAND",
          ownership: { kind: "PRINCIPAL", principalId: "principal-b" },
          visibility: "INVITE_ONLY",
          priceDefinition: null,
          state: "ACTIVE",
        } as never)).rejects.toMatchObject({
          name: "StableError",
          code: "TENANT_RECORD_NOT_FOUND",
        });

        await expect(repositories.resources.findById(
          activeContext,
          "cross-tenant-resource",
        )).resolves.toBeNull();
        await expect(repositories.serviceOfferings.findById(
          activeContext,
          "cross-tenant-offering",
        )).resolves.toBeNull();
      } finally {
        await dispose(dataSource, databaseFixture);
      }
    },
    30_000,
  );

  test.each(modes)(
    "backfills and exactly reverses Stage 2 catalog state in %s mode",
    async (mode) => {
      const dialect = mode === "PostgreSQL schema"
        ? "postgres"
        : mode.startsWith("MySQL")
          ? "mysql"
          : "sqlite";
      const fixture = await createDatabaseFixture(dialect);
      const namespace = namespaceFor(mode, fixture.namespaceDatabaseName);
      const fullConfiguration = createCatalogAuthorizationConfiguration(namespace);
      let stageTwoDataSource: DataSource | undefined;
      let dataSource: DataSource | undefined;
      try {
        stageTwoDataSource = fixture.createDataSource({
          ...fullConfiguration,
          migrations: fullConfiguration.migrations.slice(0, -1),
        });
        await stageTwoDataSource.initialize();
        await stageTwoDataSource.runMigrations();
        await seedStageTwoCatalog(stageTwoDataSource, namespace);
        const stageTwoSchema = await catalogSchemaSnapshot(
          stageTwoDataSource,
          namespace,
        );
        await stageTwoDataSource.destroy();
        stageTwoDataSource = undefined;

        dataSource = fixture.createDataSource(fullConfiguration);
        await dataSource.initialize();
        await expect(dataSource.runMigrations()).resolves.toHaveLength(1);

        const [membership] = await dataSource.query(
          `SELECT ${column(namespace, "permission_ids")} FROM `
            + `${tablePath(namespace, "membership")} WHERE `
            + `${column(namespace, "membership_id")} = `
            + `${namespace.dialect === "postgres" ? "$1" : "?"}`,
          ["legacy-membership"],
        ) as Array<{ permission_ids: string }>;
        const [resource] = await dataSource.query(
          `SELECT ${column(namespace, "owner_kind")}, `
            + `${column(namespace, "owner_principal_id")} FROM `
            + `${tablePath(namespace, "resource")} WHERE `
            + `${column(namespace, "resource_id")} = `
            + `${namespace.dialect === "postgres" ? "$1" : "?"}`,
          ["legacy-resource"],
        ) as Array<{ owner_kind: string; owner_principal_id: string | null }>;
        const [offering] = await dataSource.query(
          `SELECT ${column(namespace, "owner_kind")}, `
            + `${column(namespace, "owner_principal_id")}, `
            + `${column(namespace, "visibility")}, `
            + `${column(namespace, "price_definition")} FROM `
            + `${tablePath(namespace, "service_offering")} WHERE `
            + `${column(namespace, "service_offering_id")} = `
            + `${namespace.dialect === "postgres" ? "$1" : "?"}`,
          ["legacy-offering"],
        ) as Array<{
          owner_kind: string;
          owner_principal_id: string | null;
          visibility: string;
          price_definition: string;
        }>;

        expect(JSON.parse(membership!.permission_ids)).toEqual([]);
        expect(resource).toEqual({
          owner_kind: "ORGANIZATION",
          owner_principal_id: null,
        });
        expect(offering).toEqual({
          owner_kind: "ORGANIZATION",
          owner_principal_id: null,
          visibility: "ORGANIZATION",
          price_definition: "null",
        });

        await dataSource.undoLastMigration();
        expect(await catalogSchemaSnapshot(dataSource, namespace))
          .toEqual(stageTwoSchema);
        const [marker] = await dataSource.query(
          `SELECT ${column(namespace, "value")} FROM `
            + `${tablePath(namespace, "compatibility_proof")} WHERE `
            + `${column(namespace, "id")} = `
            + `${namespace.dialect === "postgres" ? "$1" : "?"}`,
          ["host-marker"],
        ) as Array<{ value: string }>;
        expect(marker).toEqual({ value: "host-owned-value" });
      } finally {
        try {
          if (stageTwoDataSource?.isInitialized) {
            await stageTwoDataSource.destroy();
          }
          if (dataSource?.isInitialized) {
            await dataSource.destroy();
          }
        } finally {
          await fixture.dispose();
        }
      }
    },
    30_000,
  );

  test(
    "preserves the populated SQLite dependent graph while migration 10 applies",
    async () => {
      const fixture = await createDatabaseFixture("sqlite");
      const namespace = namespaceFor("SQLite prefix", fixture.namespaceDatabaseName);
      const fullConfiguration = createCatalogAuthorizationConfiguration(namespace);
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...fullConfiguration,
          migrations: fullConfiguration.migrations.slice(0, -1),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedStageTwoCatalog(dataSource, namespace);
        await seedStageTwoCatalogDependentGraph(dataSource, namespace);
        const before = await sqliteCatalogDependentGraphSnapshot(
          dataSource,
          namespace,
        );
        await dataSource.destroy();

        dataSource = fixture.createDataSource(fullConfiguration);
        await dataSource.initialize();
        await expect(dataSource.runMigrations()).resolves.toHaveLength(1);
        await expect(sqliteCatalogDependentGraphSnapshot(dataSource, namespace))
          .resolves.toEqual(before);
      } finally {
        await dispose(dataSource, fixture);
      }
    },
    30_000,
  );

  test(
    "preserves the populated SQLite dependent graph while migration 10 reverses",
    async () => {
      const fixture = await createDatabaseFixture("sqlite");
      const namespace = namespaceFor("SQLite prefix", fixture.namespaceDatabaseName);
      const fullConfiguration = createCatalogAuthorizationConfiguration(namespace);
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...fullConfiguration,
          migrations: fullConfiguration.migrations.slice(0, -1),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedStageTwoCatalog(dataSource, namespace);
        await dataSource.destroy();

        dataSource = fixture.createDataSource(fullConfiguration);
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedStageTwoCatalogDependentGraph(dataSource, namespace);
        const before = await sqliteCatalogDependentGraphSnapshot(
          dataSource,
          namespace,
        );
        await dataSource.undoLastMigration();
        await expect(sqliteCatalogDependentGraphSnapshot(dataSource, namespace))
          .resolves.toEqual(before);
      } finally {
        await dispose(dataSource, fixture);
      }
    },
    30_000,
  );

  test.each(["up", "down"] as const)(
    "preserves SQLite catalog triggers without side effects during migration 10 %s",
    async (direction) => {
      const fixture = await createDatabaseFixture("sqlite");
      const namespace = namespaceFor("SQLite prefix", fixture.namespaceDatabaseName);
      const fullConfiguration = createCatalogAuthorizationConfiguration(namespace);
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...fullConfiguration,
          migrations: fullConfiguration.migrations.slice(0, -1),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedStageTwoCatalog(dataSource, namespace);
        await seedStageTwoCatalogDependentGraph(dataSource, namespace);
        await dataSource.destroy();

        dataSource = fixture.createDataSource(fullConfiguration);
        await dataSource.initialize();
        if (direction === "down") {
          await dataSource.runMigrations();
        }
        await seedSqliteCatalogMigrationTriggers(dataSource, namespace);
        const before = await sqliteCatalogTriggerSnapshot(dataSource, namespace);
        expect(before.auditRows).toEqual([]);

        if (direction === "up") {
          await dataSource.runMigrations();
        } else {
          await dataSource.undoLastMigration();
        }
        await expect(sqliteCatalogTriggerSnapshot(dataSource, namespace))
          .resolves.toEqual(before);
      } finally {
        await dispose(dataSource, fixture);
      }
    },
    30_000,
  );

  test.each(["up", "down"] as const)(
    "preserves SQLite NOCASE catalog dependents during migration 10 %s",
    async (direction) => {
      const fixture = await createDatabaseFixture("sqlite");
      const namespace = namespaceFor("SQLite prefix", fixture.namespaceDatabaseName);
      const fullConfiguration = createCatalogAuthorizationConfiguration(namespace);
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...fullConfiguration,
          migrations: fullConfiguration.migrations.slice(0, -1),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedStageTwoCatalog(dataSource, namespace);
        await dataSource.destroy();

        dataSource = fixture.createDataSource(fullConfiguration);
        await dataSource.initialize();
        if (direction === "down") {
          await dataSource.runMigrations();
        }
        await seedSqliteCaseInsensitiveCatalogDependent(dataSource, namespace);
        const before = await sqliteCaseInsensitiveCatalogDependentSnapshot(
          dataSource,
          namespace,
        );
        expect(before.auditRows).toEqual([]);

        if (direction === "up") {
          await dataSource.runMigrations();
        } else {
          await dataSource.undoLastMigration();
        }
        await expect(sqliteCaseInsensitiveCatalogDependentSnapshot(
          dataSource,
          namespace,
        )).resolves.toEqual(before);
      } finally {
        await dispose(dataSource, fixture);
      }
    },
    30_000,
  );

  test.each(["up", "down"] as const)(
    "preserves cyclic SQLite catalog dependents during migration 10 %s",
    async (direction) => {
      const fixture = await createDatabaseFixture("sqlite");
      const namespace = namespaceFor("SQLite prefix", fixture.namespaceDatabaseName);
      const fullConfiguration = createCatalogAuthorizationConfiguration(namespace);
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...fullConfiguration,
          migrations: fullConfiguration.migrations.slice(0, -1),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedStageTwoCatalog(dataSource, namespace);
        await dataSource.destroy();

        dataSource = fixture.createDataSource(fullConfiguration);
        await dataSource.initialize();
        if (direction === "down") {
          await dataSource.runMigrations();
        }
        await seedSqliteCyclicCatalogDependents(dataSource, namespace);
        const before = await sqliteCyclicCatalogDependentSnapshot(
          dataSource,
          namespace,
        );

        if (direction === "up") {
          await dataSource.runMigrations();
        } else {
          await dataSource.undoLastMigration();
        }
        await expect(sqliteCyclicCatalogDependentSnapshot(dataSource, namespace))
          .resolves.toEqual(before);
      } finally {
        await dispose(dataSource, fixture);
      }
    },
    30_000,
  );

  test.each(["up", "down"] as const)(
    "preserves SQLite dependent row identity during migration 10 %s",
    async (direction) => {
      const fixture = await createDatabaseFixture("sqlite");
      const namespace = namespaceFor("SQLite prefix", fixture.namespaceDatabaseName);
      const fullConfiguration = createCatalogAuthorizationConfiguration(namespace);
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...fullConfiguration,
          migrations: fullConfiguration.migrations.slice(0, -1),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedStageTwoCatalog(dataSource, namespace);
        await dataSource.destroy();

        dataSource = fixture.createDataSource(fullConfiguration);
        await dataSource.initialize();
        if (direction === "down") {
          await dataSource.runMigrations();
        }
        await seedSqliteCatalogRowIdentityDependents(dataSource, namespace);
        const before = await sqliteCatalogRowIdentitySnapshot(
          dataSource,
          namespace,
        );

        if (direction === "up") {
          await dataSource.runMigrations();
        } else {
          await dataSource.undoLastMigration();
        }
        await expect(sqliteCatalogRowIdentitySnapshot(dataSource, namespace))
          .resolves.toEqual(before);
      } finally {
        await dispose(dataSource, fixture);
      }
    },
    30_000,
  );

  test.each(["up", "down"] as const)(
    "fails closed before migration 10 %s without a transaction",
    async (direction) => {
      const fixture = await createDatabaseFixture("sqlite");
      const namespace = namespaceFor("SQLite prefix", fixture.namespaceDatabaseName);
      const fullConfiguration = createCatalogAuthorizationConfiguration(namespace);
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...fullConfiguration,
          migrations: fullConfiguration.migrations.slice(0, -1),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedStageTwoCatalog(dataSource, namespace);
        await seedStageTwoCatalogDependentGraph(dataSource, namespace);
        await dataSource.destroy();

        if (direction === "down") {
          dataSource = fixture.createDataSource(fullConfiguration);
          await dataSource.initialize();
          await dataSource.runMigrations();
          await dataSource.destroy();
        }
        const noTransactionConfiguration = {
          ...fullConfiguration,
          migrationsTransactionMode: "none" as const,
        };
        dataSource = fixture.createDataSource(noTransactionConfiguration);
        await dataSource.initialize();
        const before = await sqliteCatalogMigrationStateSnapshot(
          dataSource,
          namespace,
        );

        const migration = direction === "up"
          ? dataSource.runMigrations()
          : dataSource.undoLastMigration({ transaction: "none" });
        await expect(migration).rejects.toThrow(/active transaction/i);
        await expect(sqliteCatalogMigrationStateSnapshot(dataSource, namespace))
          .resolves.toEqual(before);
      } finally {
        await dispose(dataSource, fixture);
      }
    },
    30_000,
  );

  test.each([
    ["up", "schema"],
    ["up", "restoration"],
    ["down", "schema"],
    ["down", "restoration"],
  ] as const)(
    "rolls back migration 10 %s after an injected %s failure",
    async (direction, point) => {
      const fixture = await createDatabaseFixture("sqlite");
      const namespace = namespaceFor("SQLite prefix", fixture.namespaceDatabaseName);
      const fullConfiguration = createCatalogAuthorizationConfiguration(namespace);
      let dataSource: DataSource | undefined;
      try {
        dataSource = fixture.createDataSource({
          ...fullConfiguration,
          migrations: fullConfiguration.migrations.slice(0, -1),
        });
        await dataSource.initialize();
        await dataSource.runMigrations();
        await seedStageTwoCatalog(dataSource, namespace);
        await seedStageTwoCatalogDependentGraph(dataSource, namespace);
        await dataSource.destroy();

        dataSource = fixture.createDataSource(fullConfiguration);
        await dataSource.initialize();
        if (direction === "down") {
          await dataSource.runMigrations();
        }
        await seedSqliteCatalogMigrationTriggers(dataSource, namespace);
        const before = await sqliteCatalogMigrationStateSnapshot(
          dataSource,
          namespace,
        );
        const failure = injectSqliteCatalogMigrationFailure(
          dataSource,
          direction,
          point,
        );
        const migration = direction === "up"
          ? dataSource.runMigrations()
          : dataSource.undoLastMigration();
        await expect(migration).rejects.toThrow(`Injected catalog ${point} failure.`);
        failure.mockRestore();

        await expect(sqliteCatalogMigrationStateSnapshot(dataSource, namespace))
          .resolves.toEqual(before);
      } finally {
        await dispose(dataSource, fixture);
      }
    },
    30_000,
  );
});
