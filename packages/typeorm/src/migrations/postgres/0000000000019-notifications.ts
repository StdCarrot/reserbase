import type { MigrationInterface, QueryRunner } from "typeorm";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../../namespace.js";
import { downNotifications, upNotifications } from "../notifications.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "../namespace-guard.js";

export function createPostgresNotificationsMigration(namespace: Extract<DatabaseNamespace, { dialect: "postgres" }>): MigrationConstructor {
  const name = `ReserbaseNotifications_${databaseNamespaceFingerprint(namespace)}_0000000000019`;
  return class Notifications0000000000019 implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) { await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace)); await upNotifications(queryRunner, namespace); }
    async down(queryRunner: QueryRunner) { await downNotifications(queryRunner, namespace); }
  };
}
