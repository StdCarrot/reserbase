import type { MigrationInterface, QueryRunner } from "typeorm";

import { occurrenceBaseTableName } from "../../entities/occurrence.js";
import { organizationBaseTableName } from "../../entities/organization.js";
import { scopeNodeBaseTableName } from "../../entities/scope-node.js";
import { serviceOfferingBaseTableName } from "../../entities/service-offering.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type SqliteNamespace = Extract<DatabaseNamespace, { dialect: "sqlite" }>;

export function sqliteOccurrenceInventoryMigrationName(
  namespace: SqliteNamespace,
) {
  return "ReserbaseOccurrenceInventory_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000006";
}

export function createSqliteOccurrenceInventoryMigration(
  namespace: SqliteNamespace,
): MigrationConstructor {
  const table = (baseName: string) => namespaceTableName(namespace, baseName);
  const occurrence = table(occurrenceBaseTableName);
  const organization = table(organizationBaseTableName);
  const scopeNode = table(scopeNodeBaseTableName);
  const serviceOffering = table(serviceOfferingBaseTableName);
  const constraint = (token: string) => (
    `CONSTRAINT "${tenancySchemaObjectName(namespace, token)}" `
  );
  const migrationName = sqliteOccurrenceInventoryMigrationName(namespace);
  const positiveInteger = (column: string) => (
    `typeof("${column}") = 'integer' AND "${column}" >= 1 `
      + `AND "${column}" <= 9007199254740991`
  );
  const nonnegativeInteger = (column: string) => (
    `typeof("${column}") = 'integer' AND "${column}" >= 0 `
      + `AND "${column}" <= 9007199254740991`
  );

  return class OccurrenceInventory0000000000006 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE "${occurrence}" (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"occurrence_id" varchar(64) NOT NULL, `
          + `"service_offering_id" varchar(64) NOT NULL, `
          + `"scope_node_id" varchar(64) NOT NULL, `
          + `"start_at" datetime NOT NULL, `
          + `"end_at" datetime NOT NULL, `
          + `"time_zone" varchar(255) NOT NULL, `
          + `"state" varchar(16) NOT NULL, `
          + `"capacity_state" varchar(16) NOT NULL, `
          + `"capacity" decimal(46,30), `
          + `"reserved_quantity" decimal(46,30), `
          + `PRIMARY KEY ("organization_id", "occurrence_id"), `
          + `${constraint("fk_occurrence_org")}FOREIGN KEY (`
          + `"organization_id") REFERENCES "${organization}" (`
          + `"organization_id") ON DELETE CASCADE, `
          + `${constraint("fk_occurrence_offering")}FOREIGN KEY (`
          + `"organization_id", "service_offering_id") REFERENCES `
          + `"${serviceOffering}" (`
          + `"organization_id", "service_offering_id"), `
          + `${constraint("fk_occurrence_scope")}FOREIGN KEY (`
          + `"organization_id", "scope_node_id") REFERENCES "${scopeNode}" (`
          + `"organization_id", "scope_node_id"), `
          + `${constraint("ck_occurrence_state")}CHECK (`
          + `"state" IN ('PUBLISHED', 'CLOSED')), `
          + `${constraint("ck_occurrence_capacity_state")}CHECK (`
          + `"capacity_state" IN ('FINITE', 'UNLIMITED')), `
          + `${constraint("ck_occurrence_range")}CHECK (`
          + `"start_at" < "end_at"), `
          + `${constraint("ck_occurrence_capacity")}CHECK ((`
          + `"capacity_state" = 'FINITE' AND "capacity" IS NOT NULL AND `
          + `${positiveInteger("capacity")} AND `
          + `"reserved_quantity" IS NOT NULL AND `
          + `${nonnegativeInteger("reserved_quantity")} AND `
          + `"reserved_quantity" <= "capacity") OR (`
          + `"capacity_state" = 'UNLIMITED' AND "capacity" IS NULL AND `
          + `"reserved_quantity" IS NULL))`
          + `)`,
      );
      await queryRunner.query(
        `CREATE INDEX "${tenancySchemaObjectName(namespace, "ix_occurrence_offering_start")}" `
          + `ON "${occurrence}" (`
          + `"organization_id", "service_offering_id", "start_at")`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE IF EXISTS "${occurrence}"`);
    }
  };
}
