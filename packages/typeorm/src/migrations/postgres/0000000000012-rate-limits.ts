import type { MigrationInterface, QueryRunner } from "typeorm";

import { rateLimitBucketBaseTableName } from "../../entities/rate-limit-bucket.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "../namespace-guard.js";

type PostgresNamespace = Extract<DatabaseNamespace, { dialect: "postgres" }>;

export function postgresRateLimitsMigrationName(namespace: PostgresNamespace) {
  return `ReserbaseRateLimits_${databaseNamespaceFingerprint(namespace)}_0000000000012`;
}

export function createPostgresRateLimitsMigration(
  namespace: PostgresNamespace,
): MigrationConstructor {
  const table = `"${namespace.schema}"."${namespaceTableName(
    namespace,
    rateLimitBucketBaseTableName,
  )}"`;
  const name = postgresRateLimitsMigrationName(namespace);
  return class RateLimits0000000000012 implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace));
      await queryRunner.query(
        `CREATE TABLE ${table} (`
          + `"bucket_key" varchar(64) NOT NULL PRIMARY KEY, `
          + `"window_started_at" timestamptz NOT NULL, `
          + `"request_count" integer NOT NULL, `
          + `"expires_at" timestamptz NOT NULL, `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "ck_rate_limit_count")}" `
          + `CHECK ("request_count" >= 0))`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(namespace, "ix_rate_limit_expiry")}" `
          + `ON ${table} ("expires_at", "bucket_key")`,
      );
    }
    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${table}`);
    }
  };
}
