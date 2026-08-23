import type { MigrationInterface, QueryRunner } from "typeorm";

import { principalBaseTableName } from "../../entities/principal.js";
import { systemAuditEntryBaseTableName } from "../../entities/system-audit-entry.js";
import {
  MAX_SYSTEM_OPERATION_OUTCOME_LENGTH,
  systemIdempotencyRecordBaseTableName,
} from "../../entities/system-idempotency-record.js";
import {
  mysqlCaseSensitiveCollation,
  tenancySchemaObjectName,
} from "../../entities/tenancy-schema.js";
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

type MysqlNamespace = Extract<DatabaseNamespace, { dialect: "mysql" }>;

export function mysqlSystemOperationRecordsMigrationName(
  namespace: MysqlNamespace,
) {
  return "ReserbaseSystemOperationRecords_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000011";
}

export function createMysqlSystemOperationRecordsMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const tableName = (baseName: string) => namespaceTableName(namespace, baseName);
  const table = (baseName: string) => namespace.strategy === "database"
    ? `\`${namespace.database}\`.\`${tableName(baseName)}\``
    : `\`${tableName(baseName)}\``;
  const systemAudit = table(systemAuditEntryBaseTableName);
  const systemIdempotency = table(systemIdempotencyRecordBaseTableName);
  const principal = table(principalBaseTableName);
  const database = namespace.strategy === "database"
    ? namespace.database
    : undefined;
  const migrationName = mysqlSystemOperationRecordsMigrationName(namespace);

  return class SystemOperationRecords0000000000011
    implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      const targetDatabase = database ?? String(queryRunner.connection.options.database);
      const targetTables = [
        tableName(systemAuditEntryBaseTableName),
        tableName(systemIdempotencyRecordBaseTableName),
      ];
      const existing = await queryRunner.query(
        `SELECT table_name FROM information_schema.tables `
          + `WHERE table_schema = ? AND table_name IN (?, ?)`,
        [targetDatabase, ...targetTables],
      ) as Array<{ table_name: string }>;
      if (existing.length !== 0) {
        throw new TypeError("System operation record target tables already exist.");
      }

      await queryRunner.query(
        `CREATE TABLE ${systemAudit} (`
          + `\`audit_entry_id\` varchar(64) NOT NULL PRIMARY KEY, `
          + `\`actor_principal_id\` varchar(64) NOT NULL, `
          + `\`request_id\` varchar(255) NOT NULL, `
          + `\`action\` varchar(128) NOT NULL, `
          + `\`target_type\` varchar(128) NOT NULL, `
          + `\`target_id\` varchar(64) NOT NULL, `
          + `\`change_summary\` text NOT NULL, `
          + `\`timestamp\` datetime(3) NOT NULL, `
          + `CONSTRAINT \`${tenancySchemaObjectName(
            namespace,
            "fk_system_audit_actor",
          )}\` FOREIGN KEY (\`actor_principal_id\`) REFERENCES ${principal} (`
          + `\`principal_id\`)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(
          namespace,
          "ix_system_audit_time",
        )}\` ON ${systemAudit} (\`timestamp\`, \`audit_entry_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${systemIdempotency} (`
          + `\`claim_id\` varchar(64) NOT NULL PRIMARY KEY, `
          + `\`principal_id\` varchar(64) NOT NULL, `
          + `\`operation_id\` varchar(128) COLLATE `
          + `${mysqlCaseSensitiveCollation} NOT NULL, `
          + `\`key_digest\` varchar(64) NOT NULL, `
          + `\`request_fingerprint\` varchar(64) NOT NULL, `
          + `\`status\` varchar(16) NOT NULL, `
          + `\`created_at\` datetime(3) NOT NULL, `
          + `\`expires_at\` datetime(3) NOT NULL, `
          + `\`outcome\` longtext, `
          + `CONSTRAINT \`${tenancySchemaObjectName(
            namespace,
            "fk_system_idempotency_actor",
          )}\` FOREIGN KEY (\`principal_id\`) REFERENCES ${principal} (`
          + `\`principal_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(
            namespace,
            "ck_system_idempotency_status",
          )}\` CHECK (\`status\` IN ('PENDING', 'COMPLETED')), `
          + `CONSTRAINT \`${tenancySchemaObjectName(
            namespace,
            "ck_system_idempotency_outcome",
          )}\` CHECK (\`outcome\` IS NULL OR CHAR_LENGTH(\`outcome\`) <= `
          + `${MAX_SYSTEM_OPERATION_OUTCOME_LENGTH}), `
          + `CONSTRAINT \`${tenancySchemaObjectName(
            namespace,
            "uq_system_idempotency_scope",
          )}\` UNIQUE (\`principal_id\`, \`operation_id\`, \`key_digest\`)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(
          namespace,
          "ix_system_idempotency_expiry",
        )}\` ON ${systemIdempotency} (\`expires_at\`, \`claim_id\`)`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${systemIdempotency}`);
      await queryRunner.query(`DROP TABLE ${systemAudit}`);
    }
  };
}
