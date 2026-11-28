import type { QueryRunner } from "typeorm";

import { outboxRecordBaseTableName } from "../entities/outbox-record.js";
import { quotedColumn } from "../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import type { MigrationConstructor } from "./migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "./namespace-guard.js";

export function createOutboxOriginalDelayMigration(namespace: DatabaseNamespace): MigrationConstructor {
  const name = `ReserbaseOutboxOriginalDelay_${databaseNamespaceFingerprint(namespace)}_0000000000024`;
  const localTable = quotedColumn(namespace, namespaceTableName(namespace, outboxRecordBaseTableName));
  const qualifier = namespace.strategy === "schema" ? namespace.schema
    : namespace.strategy === "database" ? namespace.database : undefined;
  const table = qualifier === undefined ? localTable : `${quotedColumn(namespace, qualifier)}.${localTable}`;
  const column = quotedColumn(namespace, "original_delay_seconds");
  const difference = namespace.dialect === "sqlite"
    ? "ROUND((julianday(available_at) - julianday(occurred_at)) * 86400)"
    : namespace.dialect === "postgres" ? "EXTRACT(EPOCH FROM (available_at - occurred_at))"
      : "TIMESTAMPDIFF(SECOND, occurred_at, available_at)";

  return class OutboxOriginalDelay0000000000024 {
    readonly name = name;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace));
      await queryRunner.query(`ALTER TABLE ${table} ADD COLUMN ${column} integer NULL`);
      // Once a legacy row has been attempted, retry or replay may have replaced its original availability.
      await queryRunner.query(`UPDATE ${table} SET ${column} = ${difference} WHERE attempt_count = 0`);
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
  };
}
