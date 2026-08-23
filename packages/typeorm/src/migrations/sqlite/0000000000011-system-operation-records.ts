import type { MigrationInterface, QueryRunner } from "typeorm";

import { principalBaseTableName } from "../../entities/principal.js";
import { systemAuditEntryBaseTableName } from "../../entities/system-audit-entry.js";
import {
  MAX_SYSTEM_OPERATION_OUTCOME_LENGTH,
  systemIdempotencyRecordBaseTableName,
} from "../../entities/system-idempotency-record.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type SqliteNamespace = Extract<DatabaseNamespace, { dialect: "sqlite" }>;

export function sqliteSystemOperationRecordsMigrationName(
  namespace: SqliteNamespace,
) {
  return "ReserbaseSystemOperationRecords_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000011";
}

export function createSqliteSystemOperationRecordsMigration(
  namespace: SqliteNamespace,
): MigrationConstructor {
  const table = (baseName: string) => namespaceTableName(namespace, baseName);
  const systemAudit = table(systemAuditEntryBaseTableName);
  const systemIdempotency = table(systemIdempotencyRecordBaseTableName);
  const principal = table(principalBaseTableName);
  const constraint = (token: string) => (
    `CONSTRAINT "${tenancySchemaObjectName(namespace, token)}" `
  );
  const migrationName = sqliteSystemOperationRecordsMigrationName(namespace);

  return class SystemOperationRecords0000000000011
    implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE "${systemAudit}" (`
          + `"audit_entry_id" varchar(64) NOT NULL PRIMARY KEY, `
          + `"actor_principal_id" varchar(64) NOT NULL, `
          + `"request_id" varchar(255) NOT NULL, `
          + `"action" varchar(128) NOT NULL, `
          + `"target_type" varchar(128) NOT NULL, `
          + `"target_id" varchar(64) NOT NULL, `
          + `"change_summary" text NOT NULL, `
          + `"timestamp" datetime NOT NULL, `
          + `${constraint("fk_system_audit_actor")}FOREIGN KEY (`
          + `"actor_principal_id") REFERENCES "${principal}" (`
          + `"principal_id")`
          + `)`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(
          namespace,
          "ix_system_audit_time",
        )}" ON "${systemAudit}" ("timestamp", "audit_entry_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE "${systemIdempotency}" (`
          + `"claim_id" varchar(64) NOT NULL PRIMARY KEY, `
          + `"principal_id" varchar(64) NOT NULL, `
          + `"operation_id" varchar(128) COLLATE BINARY NOT NULL, `
          + `"key_digest" varchar(64) NOT NULL, `
          + `"request_fingerprint" varchar(64) NOT NULL, `
          + `"status" varchar(16) NOT NULL, `
          + `"created_at" datetime NOT NULL, `
          + `"expires_at" datetime NOT NULL, `
          + `"outcome" text, `
          + `${constraint("fk_system_idempotency_actor")}FOREIGN KEY (`
          + `"principal_id") REFERENCES "${principal}" ("principal_id"), `
          + `${constraint("ck_system_idempotency_status")}CHECK (`
          + `"status" IN ('PENDING', 'COMPLETED')), `
          + `${constraint("ck_system_idempotency_outcome")}CHECK (`
          + `"outcome" IS NULL OR length("outcome") <= `
          + `${MAX_SYSTEM_OPERATION_OUTCOME_LENGTH}), `
          + `${constraint("uq_system_idempotency_scope")}UNIQUE (`
          + `"principal_id", "operation_id", "key_digest")`
          + `)`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(
          namespace,
          "ix_system_idempotency_expiry",
        )}" ON "${systemIdempotency}" ("expires_at", "claim_id")`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${systemIdempotency}"`);
      await queryRunner.query(`DROP TABLE IF EXISTS "${systemAudit}"`);
    }
  };
}
