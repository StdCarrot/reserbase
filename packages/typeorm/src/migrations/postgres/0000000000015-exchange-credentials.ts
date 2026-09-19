import type { MigrationInterface, QueryRunner } from "typeorm";

import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../../namespace.js";
import {
  downExchangeCredentials,
  upExchangeCredentials,
} from "../exchange-credentials.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type PostgresNamespace = Extract<DatabaseNamespace, { dialect: "postgres" }>;

export function createPostgresExchangeCredentialsMigration(
  namespace: PostgresNamespace,
): MigrationConstructor {
  const name = `ReserbaseExchangeCredentials_${databaseNamespaceFingerprint(namespace)}_0000000000015`;
  return class ExchangeCredentials0000000000015
    implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await upExchangeCredentials(queryRunner, namespace);
    }
    async down(queryRunner: QueryRunner) {
      await downExchangeCredentials(queryRunner, namespace);
    }
  };
}
