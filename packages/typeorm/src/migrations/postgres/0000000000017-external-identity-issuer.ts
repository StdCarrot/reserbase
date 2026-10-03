import type { MigrationInterface, QueryRunner } from "typeorm";

import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../../namespace.js";
import {
  downExternalIdentityIssuer,
  upExternalIdentityIssuer,
} from "../external-identity-issuer.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type PostgresNamespace = Extract<DatabaseNamespace, { dialect: "postgres" }>;

export function createPostgresExternalIdentityIssuerMigration(
  namespace: PostgresNamespace,
): MigrationConstructor {
  const name = `ReserbaseExternalIdentityIssuer_${databaseNamespaceFingerprint(namespace)}_0000000000017`;
  return class ExternalIdentityIssuer0000000000017
    implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await upExternalIdentityIssuer(queryRunner, namespace);
    }
    async down(queryRunner: QueryRunner) {
      await downExternalIdentityIssuer(queryRunner, namespace);
    }
  };
}
