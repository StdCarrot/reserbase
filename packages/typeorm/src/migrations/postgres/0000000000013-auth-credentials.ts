import type { MigrationInterface, QueryRunner } from "typeorm";

import { authSessionBaseTableName } from "../../entities/auth-session.js";
import { organizationBaseTableName } from "../../entities/organization.js";
import { principalCredentialBaseTableName } from "../../entities/principal-credential.js";
import { principalBaseTableName } from "../../entities/principal.js";
import { recoveryCodeBaseTableName } from "../../entities/recovery-code.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type PostgresNamespace = Extract<DatabaseNamespace, { dialect: "postgres" }>;

export function postgresAuthCredentialsMigrationName(
  namespace: PostgresNamespace,
) {
  return `ReserbaseAuthCredentials_${databaseNamespaceFingerprint(namespace)}_0000000000013`;
}

function table(namespace: PostgresNamespace, baseName: string) {
  return `"${namespace.schema}"."${namespaceTableName(namespace, baseName)}"`;
}

export function createPostgresAuthCredentialsMigration(
  namespace: PostgresNamespace,
): MigrationConstructor {
  const credential = table(namespace, principalCredentialBaseTableName);
  const session = table(namespace, authSessionBaseTableName);
  const recovery = table(namespace, recoveryCodeBaseTableName);
  const principal = table(namespace, principalBaseTableName);
  const organization = table(namespace, organizationBaseTableName);
  const name = postgresAuthCredentialsMigrationName(namespace);

  return class AuthCredentials0000000000013 implements MigrationInterface {
    readonly name = name;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE ${credential} (`
          + `"credential_id" varchar(64) NOT NULL PRIMARY KEY, `
          + `"principal_id" varchar(64) NOT NULL, `
          + `"kind" varchar(16) NOT NULL, `
          + `"secret_hash" text NULL, `
          + `"protected_secret" text NULL, `
          + `"protection_key_id" varchar(64) NULL, `
          + `"status" varchar(16) NOT NULL, `
          + `"last_used_counter" integer NULL, `
          + `"created_at" timestamptz NOT NULL, `
          + `"updated_at" timestamptz NOT NULL, `
          + `"revoked_at" timestamptz NULL, `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "ck_credential_kind")}" `
          + `CHECK ("kind" IN ('PASSWORD', 'TOTP')), `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "ck_credential_status")}" `
          + `CHECK ("status" IN ('PENDING', 'ACTIVE', 'REVOKED')), `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "fk_credential_principal")}" `
          + `FOREIGN KEY ("principal_id") REFERENCES ${principal} ("principal_id") ON DELETE CASCADE, `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "ux_credential_kind")}" `
          + `UNIQUE ("principal_id", "kind"))`,
      );
      await queryRunner.query(
        `CREATE TABLE ${session} (`
          + `"session_id" varchar(64) NOT NULL PRIMARY KEY, `
          + `"session_key" varchar(64) NOT NULL, `
          + `"principal_id" varchar(64) NOT NULL, `
          + `"organization_id" varchar(64) NULL, `
          + `"source" varchar(16) NOT NULL, `
          + `"permission_version" integer NOT NULL, `
          + `"created_at" timestamptz NOT NULL, `
          + `"expires_at" timestamptz NOT NULL, `
          + `"revoked_at" timestamptz NULL, `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "ck_auth_session_source")}" `
          + `CHECK ("source" IN ('PASSWORD', 'EXTERNAL', 'RECOVERY', 'SERVICE')), `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "ck_session_permission")}" `
          + `CHECK ("permission_version" >= 0), `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "ux_session_key")}" `
          + `UNIQUE ("session_key"), `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "fk_session_principal")}" `
          + `FOREIGN KEY ("principal_id") REFERENCES ${principal} ("principal_id") ON DELETE CASCADE, `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "fk_session_org")}" `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} ("organization_id") ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(namespace, "ix_session_principal")}" `
          + `ON ${session} ("principal_id", "revoked_at", "expires_at")`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(namespace, "ix_session_org")}" `
          + `ON ${session} ("organization_id", "principal_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE ${recovery} (`
          + `"recovery_code_id" varchar(64) NOT NULL PRIMARY KEY, `
          + `"principal_id" varchar(64) NOT NULL, `
          + `"code_hash" varchar(64) NOT NULL, `
          + `"created_at" timestamptz NOT NULL, `
          + `"used_at" timestamptz NULL, `
          + `"revoked_at" timestamptz NULL, `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "ux_recovery_code_hash")}" `
          + `UNIQUE ("code_hash"), `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "fk_recovery_principal")}" `
          + `FOREIGN KEY ("principal_id") REFERENCES ${principal} ("principal_id") ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(namespace, "ix_recovery_principal")}" `
          + `ON ${recovery} ("principal_id", "used_at", "revoked_at")`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${recovery}`);
      await queryRunner.query(`DROP TABLE ${session}`);
      await queryRunner.query(`DROP TABLE ${credential}`);
    }
  };
}
