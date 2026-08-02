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

type MysqlNamespace = Extract<DatabaseNamespace, { dialect: "mysql" }>;

export function mysqlOccurrenceInventoryMigrationName(namespace: MysqlNamespace) {
  return "ReserbaseOccurrenceInventory_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000006";
}

export function createMysqlOccurrenceInventoryMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const table = (baseName: string) => {
    const tableName = namespaceTableName(namespace, baseName);
    return namespace.strategy === "database"
      ? `\`${namespace.database}\`.\`${tableName}\``
      : `\`${tableName}\``;
  };
  const occurrence = table(occurrenceBaseTableName);
  const organization = table(organizationBaseTableName);
  const scopeNode = table(scopeNodeBaseTableName);
  const serviceOffering = table(serviceOfferingBaseTableName);
  const constraint = (token: string) => (
    `CONSTRAINT \`${tenancySchemaObjectName(namespace, token)}\` `
  );
  const integer = (column: string, minimum: 0 | 1) => (
    `\`${column}\` = FLOOR(\`${column}\`) AND \`${column}\` BETWEEN ${minimum} `
      + `AND 9007199254740991`
  );
  const migrationName = mysqlOccurrenceInventoryMigrationName(namespace);

  return class OccurrenceInventory0000000000006 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE ${occurrence} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`occurrence_id\` varchar(64) NOT NULL, `
          + `\`service_offering_id\` varchar(64) NOT NULL, `
          + `\`scope_node_id\` varchar(64) NOT NULL, `
          + `\`start_at\` datetime(3) NOT NULL, `
          + `\`end_at\` datetime(3) NOT NULL, `
          + `\`time_zone\` varchar(255) NOT NULL, `
          + `\`state\` varchar(16) NOT NULL, `
          + `\`capacity_state\` varchar(16) NOT NULL, `
          + `\`capacity\` decimal(46,30), `
          + `\`reserved_quantity\` decimal(46,30), `
          + `PRIMARY KEY (\`organization_id\`, \`occurrence_id\`), `
          + `${constraint("fk_occurrence_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_occurrence_offering")}FOREIGN KEY (`
          + `\`organization_id\`, \`service_offering_id\`) REFERENCES `
          + `${serviceOffering} (\`organization_id\`, \`service_offering_id\`), `
          + `${constraint("fk_occurrence_scope")}FOREIGN KEY (`
          + `\`organization_id\`, \`scope_node_id\`) REFERENCES ${scopeNode} (`
          + `\`organization_id\`, \`scope_node_id\`), `
          + `${constraint("ck_occurrence_state")}CHECK (`
          + `\`state\` IN ('PUBLISHED', 'CLOSED')), `
          + `${constraint("ck_occurrence_capacity_state")}CHECK (`
          + `\`capacity_state\` IN ('FINITE', 'UNLIMITED')), `
          + `${constraint("ck_occurrence_range")}CHECK (`
          + `\`start_at\` < \`end_at\`), `
          + `${constraint("ck_occurrence_capacity")}CHECK ((`
          + `\`capacity_state\` = 'FINITE' AND \`capacity\` IS NOT NULL AND `
          + `${integer("capacity", 1)} AND `
          + `\`reserved_quantity\` IS NOT NULL AND `
          + `${integer("reserved_quantity", 0)} AND `
          + `\`reserved_quantity\` <= \`capacity\`) OR (`
          + `\`capacity_state\` = 'UNLIMITED' AND \`capacity\` IS NULL AND `
          + `\`reserved_quantity\` IS NULL))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_occurrence_offering_start")}\` `
          + `ON ${occurrence} (`
          + `\`organization_id\`, \`service_offering_id\`, \`start_at\`)`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${occurrence}`);
    }
  };
}
