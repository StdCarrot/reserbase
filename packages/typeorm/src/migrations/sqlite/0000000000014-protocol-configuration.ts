import type { MigrationInterface, QueryRunner } from "typeorm";

import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";
import {
  downProtocolConfiguration,
  upProtocolConfiguration,
} from "../protocol-configuration.js";

type SqliteNamespace = Extract<DatabaseNamespace, { dialect: "sqlite" }>;

export function createSqliteProtocolConfigurationMigration(
  namespace: SqliteNamespace,
): MigrationConstructor {
  const name = `ReserbaseProtocolConfiguration_${databaseNamespaceFingerprint(namespace)}_0000000000014`;
  return class ProtocolConfiguration0000000000014 implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await upProtocolConfiguration(queryRunner, namespace, false);
    }
    async down(queryRunner: QueryRunner) {
      await downProtocolConfiguration(queryRunner, namespace, false);
    }
  };
}
