import type { MigrationInterface, QueryRunner } from "typeorm";

import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../../namespace.js";
import {
  downCalendarProjection,
  upCalendarProjection,
} from "../calendar-projection.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type PostgresNamespace = Extract<DatabaseNamespace, { dialect: "postgres" }>;

export function createPostgresCalendarProjectionMigration(
  namespace: PostgresNamespace,
): MigrationConstructor {
  const name = `ReserbaseCalendarProjection_${databaseNamespaceFingerprint(namespace)}_0000000000016`;
  return class CalendarProjection0000000000016
    implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await upCalendarProjection(queryRunner, namespace);
    }
    async down(queryRunner: QueryRunner) {
      await downCalendarProjection(queryRunner, namespace);
    }
  };
}
