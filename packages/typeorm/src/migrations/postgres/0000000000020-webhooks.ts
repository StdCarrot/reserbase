import type { MigrationInterface, QueryRunner } from "typeorm";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../../namespace.js";
import { downWebhooks, upWebhooks } from "../webhooks.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "../namespace-guard.js";

export function createPostgresWebhooksMigration(namespace: Extract<DatabaseNamespace, { dialect: "postgres" }>): MigrationConstructor {
  const name = `ReserbaseWebhooks_${databaseNamespaceFingerprint(namespace)}_0000000000020`;
  return class Webhooks0000000000020 implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) { await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace)); await upWebhooks(queryRunner, namespace); }
    async down(queryRunner: QueryRunner) { await downWebhooks(queryRunner, namespace); }
  };
}
