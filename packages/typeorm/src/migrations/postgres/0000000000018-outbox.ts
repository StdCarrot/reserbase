import type { MigrationInterface, QueryRunner } from "typeorm";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../../namespace.js";
import { downOutbox, upOutbox } from "../outbox.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "../namespace-guard.js";

export function createPostgresOutboxMigration(namespace: Extract<DatabaseNamespace, { dialect: "postgres" }>): MigrationConstructor {
  const name = `ReserbaseOutbox_${databaseNamespaceFingerprint(namespace)}_0000000000018`;
  return class Outbox0000000000018 implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) { await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace)); await upOutbox(queryRunner, namespace); }
    async down(queryRunner: QueryRunner) { await downOutbox(queryRunner, namespace); }
  };
}
