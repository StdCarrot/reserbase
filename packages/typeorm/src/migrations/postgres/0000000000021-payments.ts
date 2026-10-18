import type { MigrationInterface, QueryRunner } from "typeorm";

import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../../namespace.js";
import { downPayments, upPayments } from "../payments.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

export function createPostgresPaymentsMigration(
  namespace: Extract<DatabaseNamespace, { dialect: "postgres" }>,
): MigrationConstructor {
  const name = `ReserbasePayments_${databaseNamespaceFingerprint(namespace)}_0000000000021`;
  return class Payments0000000000021 implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await upPayments(queryRunner, namespace);
    }
    async down(queryRunner: QueryRunner) {
      await downPayments(queryRunner, namespace);
    }
  };
}
