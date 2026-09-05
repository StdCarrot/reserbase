import type { MigrationInterface, QueryRunner } from "typeorm";

import { rateLimitBucketBaseTableName } from "../../entities/rate-limit-bucket.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "../namespace-guard.js";

type SqliteNamespace = Extract<DatabaseNamespace, { dialect: "sqlite" }>;

export function sqliteRateLimitsMigrationName(namespace: SqliteNamespace) {
  return `ReserbaseRateLimits_${databaseNamespaceFingerprint(namespace)}_0000000000012`;
}

export function createSqliteRateLimitsMigration(
  namespace: SqliteNamespace,
): MigrationConstructor {
  const table = namespaceTableName(namespace, rateLimitBucketBaseTableName);
  const name = sqliteRateLimitsMigrationName(namespace);
  return class RateLimits0000000000012 implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace));
      await queryRunner.query(
        `CREATE TABLE "${table}" (`
          + `"bucket_key" varchar(64) NOT NULL PRIMARY KEY, `
          + `"window_started_at" datetime NOT NULL, `
          + `"request_count" integer NOT NULL, `
          + `"expires_at" datetime NOT NULL, `
          + `CONSTRAINT "${tenancySchemaObjectName(namespace, "ck_rate_limit_count")}" `
          + `CHECK ("request_count" >= 0))`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(namespace, "ix_rate_limit_expiry")}" `
          + `ON "${table}" ("expires_at", "bucket_key")`,
      );
    }
    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${table}"`);
    }
  };
}
