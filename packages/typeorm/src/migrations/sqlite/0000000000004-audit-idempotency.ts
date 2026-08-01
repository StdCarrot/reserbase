import type { MigrationInterface, QueryRunner } from "typeorm";

import { auditEntryBaseTableName } from "../../entities/audit-entry.js";
import { idempotencyRecordBaseTableName } from "../../entities/idempotency-record.js";
import { organizationBaseTableName } from "../../entities/organization.js";
import { principalBaseTableName } from "../../entities/principal.js";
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

export function sqliteAuditIdempotencyMigrationName(
  namespace: SqliteNamespace,
) {
  return "ReserbaseAuditIdempotency_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000004";
}

export function createSqliteAuditIdempotencyMigration(
  namespace: SqliteNamespace,
): MigrationConstructor {
  const table = (baseName: string) => namespaceTableName(namespace, baseName);
  const auditEntry = table(auditEntryBaseTableName);
  const idempotencyRecord = table(idempotencyRecordBaseTableName);
  const organization = table(organizationBaseTableName);
  const principal = table(principalBaseTableName);
  const constraint = (token: string) =>
    `CONSTRAINT "${tenancySchemaObjectName(namespace, token)}" `;
  const migrationName = sqliteAuditIdempotencyMigrationName(namespace);

  return class AuditIdempotency0000000000004 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE "${auditEntry}" (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"audit_entry_id" varchar(64) NOT NULL, `
          + `"actor_principal_id" varchar(64) NOT NULL, `
          + `"request_id" varchar(255) NOT NULL, `
          + `"action" varchar(128) NOT NULL, `
          + `"target_type" varchar(128) NOT NULL, `
          + `"target_id" varchar(64) NOT NULL, `
          + `"change_summary" text NOT NULL, `
          + `"timestamp" datetime NOT NULL, `
          + `PRIMARY KEY ("organization_id", "audit_entry_id"), `
          + `${constraint("fk_audit_org")}FOREIGN KEY (`
          + `"organization_id") REFERENCES "${organization}" (`
          + `"organization_id") ON DELETE CASCADE, `
          + `${constraint("fk_audit_actor")}FOREIGN KEY (`
          + `"actor_principal_id") REFERENCES "${principal}" (`
          + `"principal_id")`
          + `)`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(namespace, "ix_audit_time")}" `
          + `ON "${auditEntry}" (`
          + `"organization_id", "timestamp", "audit_entry_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE "${idempotencyRecord}" (`
          + `"claim_id" varchar(64) NOT NULL PRIMARY KEY, `
          + `"organization_id" varchar(64) NOT NULL, `
          + `"principal_id" varchar(64) NOT NULL, `
          + `"operation" varchar(128) NOT NULL, `
          + `"route" varchar(255) NOT NULL, `
          + `"key_digest" varchar(64) NOT NULL, `
          + `"request_fingerprint" varchar(64) NOT NULL, `
          + `"status" varchar(16) NOT NULL, `
          + `"created_at" datetime NOT NULL, `
          + `"expires_at" datetime NOT NULL, `
          + `"outcome" text, `
          + `${constraint("fk_idempotency_org")}FOREIGN KEY (`
          + `"organization_id") REFERENCES "${organization}" (`
          + `"organization_id") ON DELETE CASCADE, `
          + `${constraint("fk_idempotency_principal")}FOREIGN KEY (`
          + `"principal_id") REFERENCES "${principal}" ("principal_id"), `
          + `${constraint("ck_idempotency_status")}CHECK (`
          + `"status" IN ('PENDING', 'COMPLETED')), `
          + `${constraint("uq_idempotency_scope")}UNIQUE (`
          + `"organization_id", "principal_id", "operation", "route", `
          + `"key_digest")`
          + `)`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(namespace, "ix_idempotency_expiry")}" `
          + `ON "${idempotencyRecord}" (`
          + `"organization_id", "expires_at")`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${idempotencyRecord}"`);
      await queryRunner.query(`DROP TABLE IF EXISTS "${auditEntry}"`);
    }
  };
}
