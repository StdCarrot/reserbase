import type { MigrationInterface, QueryRunner } from "typeorm";

import { protocolProtectionGuardBaseTableName } from "../../entities/protocol-protection-guard.js";
import { protocolRecordBaseTableName } from "../../entities/protocol-record.js";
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

export function protocolRecordMigrationName(namespace: SqliteNamespace) {
  return "ReserbaseProtocolRecord_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000002";
}

export function createSqliteProtocolRecordMigration(
  namespace: SqliteNamespace,
): MigrationConstructor {
  const tableName = namespaceTableName(namespace, protocolRecordBaseTableName);
  const guardTableName = namespaceTableName(
    namespace,
    protocolProtectionGuardBaseTableName,
  );
  const migrationName = protocolRecordMigrationName(namespace);
  const grantIndex = `${tableName}_grant_id_idx`;
  const userCodeIndex = `${tableName}_model_user_code_key_uq`;
  const uidIndex = `${tableName}_model_uid_key_uq`;
  const expiryIndex = `${tableName}_expires_at_idx`;

  return class ProtocolRecord0000000000002 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE "${guardTableName}" (`
          + `"guard_key" varchar(64) NOT NULL, `
          + `"protection_key_id" varchar(43) NOT NULL, `
          + `PRIMARY KEY ("guard_key"), `
          + `CHECK ("guard_key" = 'protocol-record-v1')`
          + `)`,
      );
      await queryRunner.query(
        `CREATE TABLE "${tableName}" (`
          + `"model" varchar(64) NOT NULL, `
          + `"identifier_key" varchar(43) NOT NULL, `
          + `"record_envelope" text NOT NULL, `
          + `"protection_key_id" varchar(43) NOT NULL, `
          + `"payload" text NOT NULL, `
          + `"grant_id" varchar(255), `
          + `"user_code_key" varchar(43), `
          + `"uid_key" varchar(43), `
          + `"expires_at" datetime, `
          + `"consumed_at" datetime, `
          + `PRIMARY KEY ("model", "identifier_key")`
          + `)`,
      );
      await queryRunner.query(
        `CREATE INDEX "${grantIndex}" ON "${tableName}" ("grant_id")`,
      );
      await queryRunner.query(
        `CREATE UNIQUE INDEX "${userCodeIndex}" `
          + `ON "${tableName}" ("model", "user_code_key")`,
      );
      await queryRunner.query(
        `CREATE UNIQUE INDEX "${uidIndex}" `
          + `ON "${tableName}" ("model", "uid_key")`,
      );
      await queryRunner.query(
        `CREATE INDEX "${expiryIndex}" ON "${tableName}" ("expires_at")`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP INDEX IF EXISTS "${expiryIndex}"`);
      await queryRunner.query(`DROP INDEX IF EXISTS "${uidIndex}"`);
      await queryRunner.query(`DROP INDEX IF EXISTS "${userCodeIndex}"`);
      await queryRunner.query(`DROP INDEX IF EXISTS "${grantIndex}"`);
      await queryRunner.query(`DROP TABLE IF EXISTS "${tableName}"`);
      await queryRunner.query(`DROP TABLE IF EXISTS "${guardTableName}"`);
    }
  };
}
