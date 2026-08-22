import {
  TableCheck,
  TableColumn,
  TableForeignKey,
  type MigrationInterface,
  type QueryRunner,
} from "typeorm";

import { membershipBaseTableName } from "../../entities/membership.js";
import { principalBaseTableName } from "../../entities/principal.js";
import { resourceBaseTableName } from "../../entities/resource.js";
import { serviceOfferingBaseTableName } from "../../entities/service-offering.js";
import {
  catalogOwnershipCheckExpression,
  enumCheckExpression,
  tenancySchemaObjectName,
} from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type SqliteNamespace = Extract<DatabaseNamespace, { dialect: "sqlite" }>;

type SqliteForeignKeyRow = Readonly<{ table: string }>;
type SqliteTableColumnRow = Readonly<{
  name: string;
  hidden: number;
}>;
type SqliteTableBackup = Readonly<{
  tableName: string;
  backupTableName: string;
  columnNames: readonly string[];
  rowIdAlias: string | null;
  rowIdBackupColumnName: string | null;
}>;
type SqliteTrigger = Readonly<{
  name: string;
  sql: string;
}>;

export function sqliteCatalogAuthorizationMigrationName(namespace: SqliteNamespace) {
  return "ReserbaseCatalogAuthorization_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000010";
}

export function createSqliteCatalogAuthorizationMigration(
  namespace: SqliteNamespace,
): MigrationConstructor {
  const table = (baseName: string) => namespaceTableName(namespace, baseName);
  const membership = table(membershipBaseTableName);
  const resource = table(resourceBaseTableName);
  const offering = table(serviceOfferingBaseTableName);
  const principal = table(principalBaseTableName);
  const name = (token: string) => tenancySchemaObjectName(namespace, token);
  const migrationName = sqliteCatalogAuthorizationMigrationName(namespace);

  async function requireColumn(
    queryRunner: QueryRunner,
    tableName: string,
    columnName: string,
  ) {
    const currentTable = await queryRunner.getTable(tableName);
    const column = currentTable?.findColumnByName(columnName);
    if (column === undefined) {
      throw new Error(`Missing migration column ${tableName}.${columnName}.`);
    }
    return column;
  }

  async function finishDeferredForeignKeyValidation(queryRunner: QueryRunner) {
    // Table reconstruction temporarily removes referenced catalog tables.
    // Validate the final graph before clearing those transient deferred checks.
    const violations = await queryRunner.query(
      "PRAGMA foreign_key_check",
    ) as unknown[];
    if (violations.length > 0) {
      throw new Error("Catalog authorization migration violates a foreign key.");
    }
    await queryRunner.query("PRAGMA defer_foreign_keys = OFF");
  }

  function requireActiveMigrationTransaction(queryRunner: QueryRunner) {
    if (!queryRunner.isTransactionActive) {
      throw new Error(
        "Catalog authorization migration requires an active transaction.",
      );
    }
  }

  function quoteIdentifier(identifier: string) {
    return `"${identifier.replaceAll('"', '""')}"`;
  }

  function temporaryRowIdColumnName(columnNames: ReadonlySet<string>) {
    let candidate = "__reserbase_rowid";
    while (columnNames.has(candidate.toLowerCase())) {
      candidate = `_${candidate}`;
    }
    return candidate;
  }

  async function safeImplicitRowIdAlias(
    queryRunner: QueryRunner,
    tableName: string,
    columns: readonly SqliteTableColumnRow[],
  ) {
    const [table] = await queryRunner.query(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      [tableName],
    ) as Array<{ sql: string | null }>;
    if (
      table?.sql === null
      || table?.sql === undefined
      || /\bWITHOUT\s+ROWID\b/i.test(table.sql)
    ) {
      return null;
    }
    const declaredColumns = new Set(columns.map(({ name: columnName }) => (
      columnName.toLowerCase()
    )));
    return ["_rowid_", "rowid", "oid"].find((alias) => (
      !declaredColumns.has(alias)
    )) ?? null;
  }

  async function canonicalSqliteTableName(
    queryRunner: QueryRunner,
    declaredTableName: string,
  ) {
    const matches = await queryRunner.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' "
        + "AND name COLLATE NOCASE = ? ORDER BY name",
      [declaredTableName],
    ) as Array<{ name: string }>;
    if (matches.length > 1) {
      throw new Error(
        `SQLite table name ${declaredTableName} resolves ambiguously.`,
      );
    }
    return matches[0]?.name ?? null;
  }

  async function foreignKeysByTable(queryRunner: QueryRunner) {
    const rows = await queryRunner.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' "
        + "AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ) as Array<{ name: string }>;
    const foreignKeys = new Map<string, readonly SqliteForeignKeyRow[]>();
    for (const { name: tableName } of rows) {
      const declaredForeignKeys = await queryRunner.query(
        `PRAGMA foreign_key_list(${quoteIdentifier(tableName)})`,
      ) as SqliteForeignKeyRow[];
      const canonicalForeignKeys: SqliteForeignKeyRow[] = [];
      for (const foreignKey of declaredForeignKeys) {
        canonicalForeignKeys.push({
          table: await canonicalSqliteTableName(
            queryRunner,
            foreignKey.table,
          ) ?? foreignKey.table,
        });
      }
      foreignKeys.set(
        tableName,
        canonicalForeignKeys,
      );
    }
    return foreignKeys;
  }

  function catalogDependentRestoreOrder(
    foreignKeys: ReadonlyMap<string, readonly SqliteForeignKeyRow[]>,
  ) {
    const catalogTables = new Set([membership, resource, offering]);
    const selected = new Set(catalogTables);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [tableName, tableForeignKeys] of foreignKeys) {
        if (
          !selected.has(tableName)
          && tableForeignKeys.some((foreignKey) => selected.has(foreignKey.table))
        ) {
          selected.add(tableName);
          changed = true;
        }
      }
    }

    const dependentTables = new Set(
      [...selected].filter((tableName) => !catalogTables.has(tableName)),
    );
    const indices = new Map<string, number>();
    const lowLinks = new Map<string, number>();
    const stack: string[] = [];
    const onStack = new Set<string>();
    const components: string[][] = [];
    let nextIndex = 0;

    const visit = (tableName: string) => {
      const tableIndex = nextIndex;
      nextIndex += 1;
      indices.set(tableName, tableIndex);
      lowLinks.set(tableName, tableIndex);
      stack.push(tableName);
      onStack.add(tableName);
      const parents = (foreignKeys.get(tableName) ?? [])
        .map((foreignKey) => foreignKey.table)
        .filter((parent) => dependentTables.has(parent))
        .sort();
      for (const parent of parents) {
        if (!indices.has(parent)) {
          visit(parent);
          lowLinks.set(
            tableName,
            Math.min(lowLinks.get(tableName)!, lowLinks.get(parent)!),
          );
        } else if (onStack.has(parent)) {
          lowLinks.set(
            tableName,
            Math.min(lowLinks.get(tableName)!, indices.get(parent)!),
          );
        }
      }
      if (lowLinks.get(tableName) !== indices.get(tableName)) {
        return;
      }
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
      } while (member !== tableName);
      components.push(component.sort());
    };

    for (const tableName of [...dependentTables].sort()) {
      if (!indices.has(tableName)) {
        visit(tableName);
      }
    }

    const componentByTable = new Map<string, number>();
    for (const [componentIndex, component] of components.entries()) {
      for (const tableName of component) {
        componentByTable.set(tableName, componentIndex);
      }
    }
    const parentComponents = components.map(() => new Set<number>());
    for (const tableName of dependentTables) {
      const childComponent = componentByTable.get(tableName)!;
      for (const foreignKey of foreignKeys.get(tableName) ?? []) {
        const parentComponent = componentByTable.get(foreignKey.table);
        if (
          parentComponent !== undefined
          && parentComponent !== childComponent
        ) {
          parentComponents[childComponent]!.add(parentComponent);
        }
      }
    }

    const remainingComponents = new Set(components.keys());
    const restoredComponents = new Set<number>();
    const ordered: string[] = [];
    while (remainingComponents.size > 0) {
      const ready = [...remainingComponents].filter((componentIndex) => (
        [...parentComponents[componentIndex]!].every((parentComponent) => (
          restoredComponents.has(parentComponent)
        ))
      )).sort((left, right) => (
        components[left]![0]!.localeCompare(components[right]![0]!)
      ));
      if (ready.length === 0) {
        throw new Error("Catalog dependent component ordering failed.");
      }
      for (const componentIndex of ready) {
        remainingComponents.delete(componentIndex);
        restoredComponents.add(componentIndex);
        ordered.push(...components[componentIndex]!);
      }
    }
    return ordered;
  }

  async function preserveCatalogDependentRows(
    queryRunner: QueryRunner,
    operation: () => Promise<void>,
  ) {
    const foreignKeys = await foreignKeysByTable(queryRunner);
    const restoreOrder = catalogDependentRestoreOrder(foreignKeys);
    const affectedTables = new Set([
      membership,
      resource,
      offering,
      ...restoreOrder,
    ]);
    const triggerRows = await queryRunner.query(
      "SELECT name, tbl_name, sql FROM sqlite_master "
        + "WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY name",
    ) as Array<{ name: string; tbl_name: string; sql: string }>;
    const triggers: SqliteTrigger[] = [];
    for (const row of triggerRows) {
      const canonicalTableName = await canonicalSqliteTableName(
        queryRunner,
        row.tbl_name,
      );
      if (
        canonicalTableName !== null
        && affectedTables.has(canonicalTableName)
      ) {
        triggers.push({ name: row.name, sql: row.sql });
      }
    }
    const backups: SqliteTableBackup[] = [];
    try {
      for (const [index, tableName] of restoreOrder.entries()) {
        const columnRows = await queryRunner.query(
          `PRAGMA table_xinfo(${quoteIdentifier(tableName)})`,
        ) as SqliteTableColumnRow[];
        const columnNames = columnRows
          .filter(({ hidden }) => hidden === 0)
          .map(({ name: columnName }) => columnName);
        if (columnNames.length === 0) {
          throw new Error(`Dependent table ${tableName} has no insertable columns.`);
        }
        const backupTableName = `${migrationName}_backup_${index}`;
        const rowIdAlias = await safeImplicitRowIdAlias(
          queryRunner,
          tableName,
          columnRows,
        );
        const rowIdBackupColumnName = rowIdAlias === null
          ? null
          : temporaryRowIdColumnName(new Set(columnRows.map(({ name }) => (
            name.toLowerCase()
          ))));
        const columns = columnNames.map(quoteIdentifier).join(", ");
        const backupSelection = rowIdAlias === null
          ? columns
          : `${quoteIdentifier(rowIdAlias)} AS `
            + `${quoteIdentifier(rowIdBackupColumnName!)}, ${columns}`;
        await queryRunner.query(
          `CREATE TEMP TABLE ${quoteIdentifier(backupTableName)} AS `
            + `SELECT ${backupSelection} FROM ${quoteIdentifier(tableName)}`,
        );
        backups.push({
          tableName,
          backupTableName,
          columnNames,
          rowIdAlias,
          rowIdBackupColumnName,
        });
      }

      for (const trigger of triggers) {
        await queryRunner.query(
          `DROP TRIGGER ${quoteIdentifier(trigger.name)}`,
        );
      }
      for (const { tableName } of [...backups].reverse()) {
        await queryRunner.query(`DELETE FROM ${quoteIdentifier(tableName)}`);
      }
      await operation();
      for (const {
        tableName,
        backupTableName,
        columnNames,
        rowIdAlias,
        rowIdBackupColumnName,
      } of backups) {
        const columns = columnNames.map(quoteIdentifier).join(", ");
        const insertColumns = rowIdAlias === null
          ? columns
          : `${quoteIdentifier(rowIdAlias)}, ${columns}`;
        const selectColumns = rowIdBackupColumnName === null
          ? columns
          : `${quoteIdentifier(rowIdBackupColumnName)}, ${columns}`;
        await queryRunner.query(
          `INSERT INTO ${quoteIdentifier(tableName)} (${insertColumns}) `
            + `SELECT ${selectColumns} FROM ${quoteIdentifier(backupTableName)}`,
        );
      }
      for (const trigger of triggers) {
        await queryRunner.query(trigger.sql);
      }
    } finally {
      for (const { backupTableName } of backups.reverse()) {
        await queryRunner.query(
          `DROP TABLE IF EXISTS ${quoteIdentifier(backupTableName)}`,
        );
      }
    }
  }

  return class CatalogAuthorization0000000000010 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      requireActiveMigrationTransaction(queryRunner);
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query("PRAGMA defer_foreign_keys = ON");
      await preserveCatalogDependentRows(queryRunner, async () => {
        await queryRunner.addColumn(membership, new TableColumn({
          name: "permission_ids",
          type: "text",
          isNullable: true,
        }));
        await queryRunner.query(
          `UPDATE "${membership}" SET "permission_ids" = '[]'`,
        );
        await queryRunner.changeColumn(
          membership,
          await requireColumn(queryRunner, membership, "permission_ids"),
          new TableColumn({
            name: "permission_ids",
            type: "text",
            isNullable: false,
          }),
        );

        await queryRunner.addColumns(resource, [
          new TableColumn({
            name: "owner_kind",
            type: "varchar",
            length: "16",
            isNullable: true,
          }),
          new TableColumn({
            name: "owner_principal_id",
            type: "varchar",
            length: "64",
            isNullable: true,
          }),
        ]);
        await queryRunner.query(
          `UPDATE "${resource}" SET "owner_kind" = 'ORGANIZATION'`,
        );
        await queryRunner.changeColumn(
          resource,
          await requireColumn(queryRunner, resource, "owner_kind"),
          new TableColumn({
            name: "owner_kind",
            type: "varchar",
            length: "16",
            isNullable: false,
          }),
        );
        await queryRunner.createForeignKey(resource, new TableForeignKey({
          name: name("fk_resource_owner_principal"),
          columnNames: ["owner_principal_id"],
          referencedTableName: principal,
          referencedColumnNames: ["principal_id"],
        }));
        await queryRunner.createCheckConstraint(resource, new TableCheck({
          name: name("ck_resource_owner"),
          expression: catalogOwnershipCheckExpression(namespace),
        }));

        await queryRunner.addColumns(offering, [
          new TableColumn({
            name: "owner_kind",
            type: "varchar",
            length: "16",
            isNullable: true,
          }),
          new TableColumn({
            name: "owner_principal_id",
            type: "varchar",
            length: "64",
            isNullable: true,
          }),
          new TableColumn({
            name: "visibility",
            type: "varchar",
            length: "16",
            isNullable: true,
          }),
          new TableColumn({
            name: "price_definition",
            type: "text",
            isNullable: true,
          }),
        ]);
        await queryRunner.query(
          `UPDATE "${offering}" SET "owner_kind" = 'ORGANIZATION', `
            + `"visibility" = 'ORGANIZATION', "price_definition" = 'null'`,
        );
        for (const column of [
          new TableColumn({
            name: "owner_kind",
            type: "varchar",
            length: "16",
            isNullable: false,
          }),
          new TableColumn({
            name: "visibility",
            type: "varchar",
            length: "16",
            isNullable: false,
          }),
          new TableColumn({
            name: "price_definition",
            type: "text",
            isNullable: false,
          }),
        ]) {
          await queryRunner.changeColumn(
            offering,
            await requireColumn(queryRunner, offering, column.name),
            column,
          );
        }
        await queryRunner.createForeignKey(offering, new TableForeignKey({
          name: name("fk_offering_owner_principal"),
          columnNames: ["owner_principal_id"],
          referencedTableName: principal,
          referencedColumnNames: ["principal_id"],
        }));
        await queryRunner.createCheckConstraint(offering, new TableCheck({
          name: name("ck_offering_owner"),
          expression: catalogOwnershipCheckExpression(namespace),
        }));
        await queryRunner.createCheckConstraint(offering, new TableCheck({
          name: name("ck_offering_visibility"),
          expression: enumCheckExpression(
            namespace,
            "visibility",
            ["PUBLIC", "ORGANIZATION", "INVITE_ONLY"],
          ),
        }));
      });
      await finishDeferredForeignKeyValidation(queryRunner);
    }

    async down(queryRunner: QueryRunner) {
      requireActiveMigrationTransaction(queryRunner);
      await queryRunner.query("PRAGMA defer_foreign_keys = ON");
      await preserveCatalogDependentRows(queryRunner, async () => {
        await queryRunner.dropCheckConstraint(
          offering,
          name("ck_offering_visibility"),
        );
        await queryRunner.dropCheckConstraint(offering, name("ck_offering_owner"));
        await queryRunner.dropForeignKey(
          offering,
          name("fk_offering_owner_principal"),
        );
        await queryRunner.dropColumns(offering, [
          "price_definition",
          "visibility",
          "owner_principal_id",
          "owner_kind",
        ]);
        await queryRunner.dropCheckConstraint(resource, name("ck_resource_owner"));
        await queryRunner.dropForeignKey(
          resource,
          name("fk_resource_owner_principal"),
        );
        await queryRunner.dropColumns(resource, [
          "owner_principal_id",
          "owner_kind",
        ]);
        await queryRunner.dropColumn(membership, "permission_ids");
      });
      await finishDeferredForeignKeyValidation(queryRunner);
    }
  };
}
