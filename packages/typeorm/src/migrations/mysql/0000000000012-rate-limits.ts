import type { MigrationInterface, QueryRunner } from "typeorm";

import { rateLimitBucketBaseTableName } from "../../entities/rate-limit-bucket.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "../namespace-guard.js";

type MysqlNamespace = Extract<DatabaseNamespace, { dialect: "mysql" }>;

export function mysqlRateLimitsMigrationName(namespace: MysqlNamespace) {
  return `ReserbaseRateLimits_${databaseNamespaceFingerprint(namespace)}_0000000000012`;
}

export function createMysqlRateLimitsMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const tableName = namespaceTableName(namespace, rateLimitBucketBaseTableName);
  const table = namespace.strategy === "database"
    ? `\`${namespace.database}\`.\`${tableName}\``
    : `\`${tableName}\``;
  const name = mysqlRateLimitsMigrationName(namespace);
  return class RateLimits0000000000012 implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace));
      const database = namespace.strategy === "database"
        ? namespace.database
        : String(queryRunner.connection.options.database);
      const existing = await queryRunner.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND table_name = ?",
        [database, tableName],
      ) as unknown[];
      if (existing.length !== 0) throw new TypeError("Rate limit target table already exists.");
      await queryRunner.query(
        `CREATE TABLE ${table} (`
          + "`bucket_key` varchar(64) NOT NULL PRIMARY KEY, "
          + "`window_started_at` datetime(3) NOT NULL, "
          + "`request_count` integer unsigned NOT NULL, "
          + "`expires_at` datetime(3) NOT NULL, "
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_rate_limit_count")}\` `
          + "CHECK (`request_count` >= 0)) ENGINE=InnoDB",
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_rate_limit_expiry")}\` `
          + `ON ${table} (\`expires_at\`, \`bucket_key\`)`,
      );
    }
    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${table}`);
    }
  };
}
