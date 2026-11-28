import type { QueryRunner } from "typeorm";

import { databaseNamespaceFingerprint } from "../namespace-fingerprint.js";
import type { DatabaseNamespace } from "../namespace.js";
import { downCalendarSyncState, upCalendarSyncState } from "./calendar-projection.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "./namespace-guard.js";

export function createCalendarSyncStateMigration(namespace: DatabaseNamespace) {
  const name = `ReserbaseCalendarSyncState_${databaseNamespaceFingerprint(namespace)}_0000000000025`;
  return class CalendarSyncState0000000000025 {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace));
      await upCalendarSyncState(queryRunner, namespace);
    }
    async down(queryRunner: QueryRunner) {
      await downCalendarSyncState(queryRunner, namespace);
    }
  };
}
