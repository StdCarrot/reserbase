import { QueryFailedError, type QueryRunner } from "typeorm";

import { bookingBaseTableName } from "../entities/booking.js";
import { compatibilityProofBaseTableName } from "../entities/compatibility-proof.js";
import { organizationBaseTableName } from "../entities/organization.js";
import { outboxRecordBaseTableName } from "../entities/outbox-record.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { compatibilityMigrationName } from "./namespace-guard.js";

export class IncompatibleReserbaseSchemaError extends Error {
  constructor() {
    super("Reserbase database schema is incompatible.");
  }
}

/** Compare the configured ledger and validate representative objects without modifying the database. */
export async function inspectReserbaseSchema(runner: QueryRunner, namespace: DatabaseNamespace) {
  const { driver, options, migrations } = runner.dataSource;
  const expected = new Set(migrations.map((migration) => migration.name ?? migration.constructor.name));
  if (expected.size !== migrations.length || !expected.has(compatibilityMigrationName(namespace))) {
    throw new IncompatibleReserbaseSchemaError();
  }
  const ledger = options.migrationsTableName ?? "migrations";
  const ledgerPath = driver.buildTableName(ledger, driver.schema, driver.database);
  if (!await runner.hasTable(ledgerPath)) return { applied: 0, pending: expected.size };

  const rows = await runner.manager.createQueryBuilder()
    .select("migration.name", "name")
    .from(ledgerPath, "migration")
    .limit(expected.size + 1)
    .getRawMany<{ name: string }>();
  const applied = new Set(rows.map(({ name }) => name));
  if (rows.length !== applied.size || [...applied].some((name) => !expected.has(name))
    || (applied.size > 0 && !applied.has(compatibilityMigrationName(namespace)))) {
    throw new IncompatibleReserbaseSchemaError();
  }
  const pending = expected.size - applied.size;
  if (pending === 0) {
    const owner = namespace.strategy === "schema" ? namespace.schema
      : namespace.strategy === "database" ? namespace.database
      : namespace.dialect === "mysql" ? driver.database : undefined;
    try {
      for (const [table, columns] of [
        [compatibilityProofBaseTableName, ["id", "value"]],
        [organizationBaseTableName, ["organization_id", "state"]],
        [bookingBaseTableName, ["organization_id", "booking_id", "status"]],
        [outboxRecordBaseTableName, ["organization_id", "event_id", "original_delay_seconds"]],
      ] as const) {
        const name = namespaceTableName(namespace, table);
        const path = [owner, name].filter(Boolean).map((part) => driver.escape(part!)).join(".");
        const projection = columns.map((column) => driver.escape(column)).join(", ");
        await runner.query(`SELECT ${projection} FROM ${path} WHERE 1 = 0`);
      }
    } catch (error) {
      if (error instanceof QueryFailedError && [
        "42P01", "42703", "3F000", "ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR", "ER_BAD_DB_ERROR", "SQLITE_ERROR",
      ].includes(error.driverError?.code)) {
        throw new IncompatibleReserbaseSchemaError();
      }
      throw error;
    }
  }
  return { applied: applied.size, pending };
}
