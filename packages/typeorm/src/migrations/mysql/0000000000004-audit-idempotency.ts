import type { MigrationInterface, QueryRunner } from "typeorm";

import { auditEntryBaseTableName } from "../../entities/audit-entry.js";
import { idempotencyRecordBaseTableName } from "../../entities/idempotency-record.js";
import { organizationBaseTableName } from "../../entities/organization.js";
import { principalBaseTableName } from "../../entities/principal.js";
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

export function mysqlAuditIdempotencyMigrationName(namespace: MysqlNamespace) {
  return "ReserbaseAuditIdempotency_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000004";
}

export function createMysqlAuditIdempotencyMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const table = (baseName: string) => {
    const tableName = namespaceTableName(namespace, baseName);
    return namespace.strategy === "database"
      ? `\`${namespace.database}\`.\`${tableName}\``
      : `\`${tableName}\``;
  };
  const auditEntry = table(auditEntryBaseTableName);
  const idempotencyRecord = table(idempotencyRecordBaseTableName);
  const organization = table(organizationBaseTableName);
  const principal = table(principalBaseTableName);
  const migrationName = mysqlAuditIdempotencyMigrationName(namespace);

  return class AuditIdempotency0000000000004 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE ${auditEntry} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`audit_entry_id\` varchar(64) NOT NULL, `
          + `\`actor_principal_id\` varchar(64) NOT NULL, `
          + `\`request_id\` varchar(255) NOT NULL, `
          + `\`action\` varchar(128) NOT NULL, `
          + `\`target_type\` varchar(128) NOT NULL, `
          + `\`target_id\` varchar(64) NOT NULL, `
          + `\`change_summary\` text NOT NULL, `
          + `\`timestamp\` datetime(3) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`audit_entry_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_audit_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_audit_actor")}\` `
          + `FOREIGN KEY (\`actor_principal_id\`) REFERENCES ${principal} (`
          + `\`principal_id\`)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_audit_time")}\` `
          + `ON ${auditEntry} (`
          + `\`organization_id\`, \`timestamp\`, \`audit_entry_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${idempotencyRecord} (`
          + `\`claim_id\` varchar(64) NOT NULL PRIMARY KEY, `
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`principal_id\` varchar(64) NOT NULL, `
          + `\`operation\` varchar(128) COLLATE ${mysqlCaseSensitiveCollation} NOT NULL, `
          + `\`route\` varchar(255) COLLATE ${mysqlCaseSensitiveCollation} NOT NULL, `
          + `\`key_digest\` varchar(64) NOT NULL, `
          + `\`request_fingerprint\` varchar(64) NOT NULL, `
          + `\`status\` varchar(16) NOT NULL, `
          + `\`created_at\` datetime(3) NOT NULL, `
          + `\`expires_at\` datetime(3) NOT NULL, `
          + `\`outcome\` text, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_idempotency_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_idempotency_principal")}\` `
          + `FOREIGN KEY (\`principal_id\`) REFERENCES ${principal} (`
          + `\`principal_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_idempotency_status")}\` `
          + `CHECK (\`status\` IN ('PENDING', 'COMPLETED')), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "uq_idempotency_scope")}\` `
          + `UNIQUE (\`organization_id\`, \`principal_id\`, \`operation\`, `
          + `\`route\`, \`key_digest\`)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_idempotency_expiry")}\` `
          + `ON ${idempotencyRecord} (`
          + `\`organization_id\`, \`expires_at\`)`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${idempotencyRecord}`);
      await queryRunner.query(`DROP TABLE ${auditEntry}`);
    }
  };
}
