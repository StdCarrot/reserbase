import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { MigrationExecutor, type DataSource, type Table } from "typeorm";

import { createDatabaseFixture, type DatabaseFixtureDataSourceConfiguration } from "../database-fixture.js";
import type { ReleaseDatabaseTarget } from "./database-matrix.js";

type NamespaceInput =
  | { dialect: "postgres"; schema: string }
  | { dialect: "mysql"; database: string }
  | { dialect: "mysql" | "sqlite"; tablePrefix: string };

type ReleaseConfiguration = Omit<DatabaseFixtureDataSourceConfiguration, "migrations"> & {
  readonly migrations: readonly (new () => { readonly name?: string })[];
};

type MigrationFactory<Namespace> = {
  createDatabaseNamespace(input: NamespaceInput): Namespace;
  createReserbaseDataSourceConfiguration(namespace: Namespace): ReleaseConfiguration;
};

type MigrationRow = { readonly id: number; readonly name: string; readonly timestamp: number };
type OwnedObject = {
  readonly kind: string;
  readonly table?: string;
  readonly name: string;
  readonly definition?: string;
};

const hostTable = "host_release_sentinel";
const sentinel = { count: 1, value: "preserved" } as const;
const forwardOnly = 22;

function orderObjects(objects: OwnedObject[]) {
  return objects.sort((first, second) => JSON.stringify(first).localeCompare(JSON.stringify(second)));
}

function migrationName(migration: new () => { readonly name?: string }) {
  return new migration().name ?? migration.name;
}

async function readLedger(source: DataSource): Promise<MigrationRow[]> {
  const rows = await new MigrationExecutor(source).getExecutedMigrations();
  return rows.reverse().map(({ id, name, timestamp }) => {
    assert(Number.isSafeInteger(id) && id! > 0, "Expected a persisted migration ledger identifier");
    return { id: id!, name, timestamp };
  });
}

function assertLedger(ledger: readonly MigrationRow[], names: readonly string[]) {
  assert.deepEqual(ledger.map(({ name }) => name), names);
  assert.deepEqual(ledger.map(({ timestamp }) => timestamp), names.map((name) => Number(name.slice(-13))));
  assert.deepEqual(ledger.map(({ id }) => id), [...new Set(ledger.map(({ id }) => id))].sort((a, b) => a - b));
}

async function hostSentinel(source: DataSource) {
  const rows = await source.query(`SELECT value FROM ${hostTable}`) as Array<{ value: string }>;
  const observed = { count: rows.length, value: rows[0]?.value };
  assert.deepEqual(observed, sentinel);
  return observed;
}

const requirementKey = {
  organizationId: "migration-org",
  resourceRequirementId: "migration-requirement",
} as const;

async function seedRequirement(source: DataSource) {
  const organizationId = requirementKey.organizationId;
  await source.getRepository("ReserbaseOrganization").insert({ organizationId, displayName: "Migration", state: "ACTIVE" });
  await source.getRepository("ReserbaseScopeNode").insert({
    organizationId, scopeNodeId: "migration-location", kind: "LOCATION", displayName: "Migration location", state: "ACTIVE",
  });
  await source.getRepository("ReserbaseService").insert({
    organizationId, serviceId: "migration-service", displayName: "Migration service", state: "ACTIVE",
  });
  await source.getRepository("ReserbaseServiceOffering").insert({
    organizationId, serviceOfferingId: "migration-offering", serviceId: "migration-service",
    scopeNodeId: "migration-location", displayName: "Migration offering", inventoryMode: "ON_DEMAND",
    ownerKind: "ORGANIZATION", visibility: "ORGANIZATION", priceDefinition: null, state: "ACTIVE",
  });
  await source.getRepository("ReserbaseResource").insert({
    organizationId, resourceId: "migration-resource", primaryScopeNodeId: "migration-location",
    displayName: "Migration resource", capacityState: "VALUE", capacityValue: 4, ownerKind: "ORGANIZATION", state: "ACTIVE",
  });
  // The historical table predates capacity_unit_basis. Omit it to exercise the database default.
  const { tablePath } = source.getMetadata("ReserbaseResourceRequirement");
  const table = tablePath.split(".").map((name) => source.driver.escape(name)).join(".");
  await source.query(`INSERT INTO ${table} (
    organization_id, resource_requirement_id, service_offering_id,
    target_kind, target_resource_id, resource_count, capacity_units_per_resource, customer_selection_allowed, state
  ) VALUES (
    'migration-org', 'migration-requirement', 'migration-offering',
    'RESOURCE', 'migration-resource', 1, 1, FALSE, 'ACTIVE'
  )`);
}

async function readRequirementBasis(source: DataSource) {
  const row = await source.getRepository("ReserbaseResourceRequirement").findOneByOrFail(requirementKey);
  return row.capacityUnitBasis as unknown;
}

async function databaseSnapshot(source: DataSource, target: ReleaseDatabaseTarget, hostDatabase: string, coreDatabase: string) {
  if (target.dialect === "sqlite") {
    const catalog = await source.query(`
      SELECT type AS kind, tbl_name AS "table", name, coalesce(sql, '') AS definition
      FROM sqlite_schema WHERE substr(name, 1, 7) <> 'sqlite_' AND type <> 'index'`) as OwnedObject[];
    const runner = source.createQueryRunner();
    try {
      const names = catalog.filter(({ kind }) => kind === "table").map(({ name }) => name);
      const tables = await runner.getTables(names);
      return orderObjects([
        ...catalog.map((object) => object.kind === "table" ? { kind: "table", name: object.name } : object),
        ...tables.flatMap((table) => describeTable(table)),
      ]);
    } finally {
      await runner.release();
    }
  }
  if (target.dialect === "postgres") {
    const rows = await source.query(`
      SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'i' THEN 'index'
        WHEN 'S' THEN 'sequence' ELSE c.relkind::text END AS kind,
        n.nspname || '.' || c.relname AS name,
        CASE WHEN c.relkind = 'i' THEN pg_get_indexdef(c.oid) END AS definition
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'i', 'S', 'v', 'm', 'p')
      UNION ALL
      SELECT 'constraint', n.nspname || '.' || c.relname || '.' || k.conname, pg_get_constraintdef(k.oid)
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      UNION ALL
      SELECT 'column', n.nspname || '.' || c.relname || '.' || a.attname,
        format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull || ':' ||
        coalesce(pg_get_expr(d.adbin, d.adrelid), '') || ':' || a.attidentity::text
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p')
        AND a.attnum > 0 AND NOT a.attisdropped
      UNION ALL SELECT 'schema', nspname, NULL FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public', 'information_schema')`) as OwnedObject[];
    return orderObjects(rows);
  }
  const databases = [hostDatabase, coreDatabase];
  const rows = await source.query(`
    SELECT CASE TABLE_TYPE WHEN 'BASE TABLE' THEN 'table' ELSE 'view' END AS kind,
      concat(TABLE_SCHEMA, '.', TABLE_NAME) AS name,
      concat_ws(':', ENGINE, TABLE_COLLATION) AS definition
      FROM information_schema.TABLES WHERE TABLE_SCHEMA IN (?, ?)
    UNION ALL
    SELECT 'column', concat(TABLE_SCHEMA, '.', TABLE_NAME, '.', COLUMN_NAME),
      JSON_ARRAY(COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, GENERATION_EXPRESSION, COLLATION_NAME)
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA IN (?, ?)
    UNION ALL
    SELECT 'index', concat(TABLE_SCHEMA, '.', TABLE_NAME, '.', INDEX_NAME, '.', SEQ_IN_INDEX),
      JSON_ARRAY(COLUMN_NAME, EXPRESSION, NON_UNIQUE, SUB_PART, COLLATION, INDEX_TYPE, IS_VISIBLE)
      FROM information_schema.STATISTICS WHERE TABLE_SCHEMA IN (?, ?)
    UNION ALL
    SELECT 'constraint', concat(t.TABLE_SCHEMA, '.', t.TABLE_NAME, '.', t.CONSTRAINT_NAME),
      JSON_ARRAY(t.CONSTRAINT_TYPE, t.ENFORCED, c.CHECK_CLAUSE, f.UPDATE_RULE, f.DELETE_RULE)
      FROM information_schema.TABLE_CONSTRAINTS t
      LEFT JOIN information_schema.CHECK_CONSTRAINTS c
        USING (CONSTRAINT_SCHEMA, CONSTRAINT_NAME)
      LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS f
        USING (CONSTRAINT_SCHEMA, CONSTRAINT_NAME, TABLE_NAME)
      WHERE t.TABLE_SCHEMA IN (?, ?)
    UNION ALL
    SELECT 'constraint-column', concat(TABLE_SCHEMA, '.', TABLE_NAME, '.', CONSTRAINT_NAME, '.', ORDINAL_POSITION),
      JSON_ARRAY(COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME)
      FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA IN (?, ?)`,
    Array.from({ length: 5 }, () => databases).flat(),
  ) as OwnedObject[];
  return orderObjects(rows);
}

function trimCheck(expression: string | undefined) {
  let trimmed = (expression ?? "").trim();
  // A SQLite table rebuild wraps existing CHECK expressions in extra parentheses.
  while (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    let depth = 0;
    const tokens = trimmed.match(/'(?:[^']|'')*'|"(?:[^"]|"")*"|[()]/g) ?? [];
    if (tokens.slice(0, -1).some((token) => {
      if (token === "(") depth++;
      if (token === ")") depth--;
      return depth === 0;
    })) break;
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function describeTable(table: Table): OwnedObject[] {
  return [
    ...table.columns.map(({ name, type, length, precision, scale, isNullable, isPrimary, default: value, isGenerated }) => ({
      kind: "column", table: table.name, name,
      definition: JSON.stringify({ type, length, precision, scale, isNullable, isPrimary, value, isGenerated }),
    })),
    ...table.indices.map(({ name, columnNames, isUnique, where }) => ({
      kind: "index", table: table.name, name: name ?? columnNames.join(","), definition: JSON.stringify({ columnNames, isUnique, where: where?.trim() || undefined }),
    })),
    ...table.foreignKeys.map(({ name, columnNames, referencedTableName, referencedColumnNames, onDelete, onUpdate }) => ({
      kind: "constraint", table: table.name, name: name ?? "foreign key",
      definition: JSON.stringify({ columnNames, referencedTableName, referencedColumnNames, onDelete, onUpdate }),
    })),
    ...table.checks.map(({ name, expression }) => ({
      kind: "constraint", table: table.name, name: name ?? "check", definition: trimCheck(expression),
    })),
    ...table.uniques.map(({ name, columnNames }) => ({
      kind: "constraint", table: table.name, name: name ?? "unique", definition: columnNames.join(","),
    })),
  ];
}

function assertOwnedTables(source: DataSource, objects: OwnedObject[], target: ReleaseDatabaseTarget) {
  const expectedTables = source.entityMetadatas.map(({ tablePath, tableName }) => (
    target.key === "mysql-prefix" ? `${source.options.database}.${tableName}` : tablePath
  )).sort();
  const ledgerTable = target.dialect === "postgres" ? "public.migrations"
    : target.dialect === "mysql" ? `${source.options.database}.migrations` : "migrations";
  const neighbor = target.dialect === "postgres" ? `public.${hostTable}`
    : target.dialect === "mysql" ? `${source.options.database}.${hostTable}` : hostTable;
  assert.deepEqual(
    objects.filter(({ kind, name }) => kind === "table" && name !== neighbor && name !== ledgerTable)
      .map(({ name }) => name).sort(),
    expectedTables,
    "Migrated tables must match the configured entity inventory",
  );
}

export async function runMigrationMatrix<Namespace>(target: ReleaseDatabaseTarget, factory: MigrationFactory<Namespace>) {
  const fixture = await createDatabaseFixture(target.dialect);
  let source: DataSource | undefined;
  try {
    const namespace = factory.createDatabaseNamespace(target.dialect === "postgres"
      ? { dialect: "postgres", schema: "release_core" }
      : target.namespaceStrategy === "database"
        ? { dialect: "mysql", database: fixture.namespaceDatabaseName }
        : { dialect: target.dialect, tablePrefix: "rb_" });
    const configuration = factory.createReserbaseDataSourceConfiguration(namespace);
    const names = configuration.migrations.map(migrationName);
    const boundary = names.findIndex((name) => Number(name.slice(-13)) === forwardOnly);
    assert(boundary > 0, "Missing migration 22");
    const snapshot = (source: DataSource) => databaseSnapshot(source, target, fixture.databaseName, fixture.namespaceDatabaseName);
    const open = (endpoint: number) => fixture.createDataSource({
      ...configuration,
      migrations: configuration.migrations.slice(0, endpoint),
    });
    source = open(names.length);
    await source.initialize();
    const engineRows = await source.query(target.dialect === "sqlite"
      ? "SELECT sqlite_version() AS version" : "SELECT version() AS version") as Array<{ version: string }>;
    const engineVersion = engineRows[0]?.version;
    assert(engineVersion);
    assert.deepEqual(await snapshot(source), []);
    assert.deepEqual(await readLedger(source), []);
    await source.query(`CREATE TABLE ${hostTable} (value varchar(32) PRIMARY KEY)`);
    await source.query(`INSERT INTO ${hostTable} (value) VALUES ('preserved')`);
    const hostObjects = await snapshot(source);
    assert.deepEqual((await source.runMigrations()).map(({ name }) => name), names);
    const applied = await readLedger(source);
    assertLedger(applied, names);
    const latest = await snapshot(source);
    const hostInventory = latest.filter(({ name, table }) => name.includes(hostTable) || table === hostTable);
    assert.deepEqual(hostInventory, hostObjects);
    assertOwnedTables(source, latest, target);
    const ownedObjects = latest.filter((object) => !hostInventory.includes(object));
    const repeatApplied = await source.runMigrations();
    assert.deepEqual(repeatApplied, []);
    assert.deepEqual(await snapshot(source), latest);
    assert.deepEqual(await readLedger(source), applied);
    await hostSentinel(source);

    await seedRequirement(source);
    assert.equal(await readRequirementBasis(source), "PER_BOOKING");
    const requirements = source.getRepository("ReserbaseResourceRequirement");
    await assert.rejects(requirements.update(requirementKey, { capacityUnitBasis: "INVALID_BASIS" }));
    await requirements.update(requirementKey, { capacityUnitBasis: "PER_PARTICIPANT" });

    const reversedLatest: MigrationRow[] = [];
    for (let index = applied.length - 1; index > boundary; index--) {
      await source.undoLastMigration();
      assert.deepEqual(await readLedger(source), applied.slice(0, index));
      await hostSentinel(source);
      reversedLatest.push(applied[index]!);
    }
    const beforeRefusal = await snapshot(source);
    const invitationTable = source.getMetadata("ReserbaseOfferingInvitation").tableName;
    assert(!beforeRefusal.some(({ kind, name }) => kind === "table" && name.split(".").at(-1) === invitationTable));
    const beforeRefusalLedger = await readLedger(source);
    await assert.rejects(source.undoLastMigration(), /Participant capacity is a forward-only migration/);
    assert.deepEqual(await snapshot(source), beforeRefusal);
    assert.deepEqual(await readLedger(source), beforeRefusalLedger);
    assert.equal(await readRequirementBasis(source), "PER_PARTICIPANT");
    await hostSentinel(source);
    const invitationRecovery = (await source.runMigrations()).map(({ timestamp, name }) => ({ timestamp, name }));
    assert.deepEqual(invitationRecovery.map(({ name }) => name), names.slice(boundary + 1));
    assert.deepEqual(await snapshot(source), latest);
    assert.equal(await readRequirementBasis(source), "PER_PARTICIPANT");
    await source.destroy();

    const historical = await createDatabaseFixture(target.dialect);
    try {
      const historicalNamespace = factory.createDatabaseNamespace(target.namespaceStrategy === "database"
        ? { dialect: "mysql", database: historical.namespaceDatabaseName }
        : target.dialect === "postgres"
          ? { dialect: "postgres", schema: "release_core" }
          : { dialect: target.dialect, tablePrefix: "rb_" });
      const historicalConfiguration = factory.createReserbaseDataSourceConfiguration(historicalNamespace);
      const prefixNames = historicalConfiguration.migrations.slice(0, boundary).map(migrationName);
      const historicalSnapshot = (connection: DataSource) => databaseSnapshot(connection, target, historical.databaseName, historical.namespaceDatabaseName);
      const history: OwnedObject[][] = [];
      for (let endpoint = 1; endpoint <= boundary; endpoint++) {
        source = historical.createDataSource({
          ...historicalConfiguration,
          migrations: historicalConfiguration.migrations.slice(0, endpoint),
        });
        await source.initialize();
        if (endpoint === 1) {
          assert.deepEqual(await historicalSnapshot(source), []);
          await source.query(`CREATE TABLE ${hostTable} (value varchar(32) PRIMARY KEY)`);
          await source.query(`INSERT INTO ${hostTable} (value) VALUES ('preserved')`);
          assert.equal(await source.showMigrations(), true);
          assert.deepEqual(await readLedger(source), []);
          history.push(await historicalSnapshot(source));
        }
        assert.deepEqual((await source.runMigrations()).map(({ name }) => name), [prefixNames[endpoint - 1]]);
        assertLedger(await readLedger(source), prefixNames.slice(0, endpoint));
        history.push(await historicalSnapshot(source));
        if (endpoint < boundary) await source.destroy();
      }
      assert(source?.isInitialized);
      const historicalLedger = await readLedger(source);
      const historicalBoundaries = history.map((objects, index) => ({
        through: historicalLedger[index - 1]?.timestamp ?? null,
        objectCount: objects.length,
        catalogDigest: createHash("sha256").update(JSON.stringify(objects)).digest("hex"),
      }));
      const reversedHistorical: MigrationRow[] = [];
      const preUpgrade = history.at(-1);
      for (let index = boundary - 1; index >= 0; index--) {
        await source.undoLastMigration();
        assert.deepEqual(await readLedger(source), historicalLedger.slice(0, index));
        const current = await historicalSnapshot(source);
        assert.deepEqual(current, history[index], `Schema drift reversing migration ${historicalLedger[index]?.timestamp}`);
        await hostSentinel(source);
        reversedHistorical.push(historicalLedger[index]!);
      }
      assert.deepEqual((await source.runMigrations()).map(({ name }) => name), prefixNames);
      assert.deepEqual(await historicalSnapshot(source), preUpgrade);
      await seedRequirement(source);
      await source.destroy();
      source = historical.createDataSource({ ...historicalConfiguration, migrations: [...historicalConfiguration.migrations] });
      await source.initialize();
      const reapplied = (await source.runMigrations()).map(({ name, timestamp }) => ({ name, timestamp }));
      assert.deepEqual(reapplied.map(({ name }) => name), historicalConfiguration.migrations.slice(boundary).map(migrationName));
      assert.deepEqual(await source.runMigrations(), []);
      assertLedger(await readLedger(source), historicalConfiguration.migrations.map(migrationName));
      assert.equal(await readRequirementBasis(source), "PER_BOOKING");
      return {
        engineVersion, applied, repeatApplied, reversedLatest, reversedHistorical, historicalBoundaries, ownedObjects,
        forwardOnly: { ...applied[boundary]!, refused: true },
        recovery: { reapplied, invitationRecovery, existingRequirement: "PER_BOOKING", retainedRequirement: "PER_PARTICIPANT" },
        hostSentinel: await hostSentinel(source),
        hostObjects,
      };
    } finally {
      try {
        if (source?.isInitialized) await source.destroy();
      } finally {
        await historical.dispose();
      }
    }
  } finally {
    try {
      if (source?.isInitialized) await source.destroy();
    } finally {
      await fixture.dispose();
    }
  }
}
