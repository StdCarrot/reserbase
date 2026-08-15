import { TableForeignKey, type MigrationInterface, type QueryRunner } from "typeorm";

import { bookingAllocationBaseTableName } from "../../entities/booking-allocation.js";
import { offeringAssignmentPolicyBaseTableName } from "../../entities/offering-assignment-policy.js";
import { organizationBaseTableName } from "../../entities/organization.js";
import { resourcePoolBaseTableName } from "../../entities/resource-pool.js";
import { resourceRequirementBaseTableName } from "../../entities/resource-requirement.js";
import { resourceRequirementEligibilityBaseTableName } from "../../entities/resource-requirement-eligibility.js";
import { resourceBaseTableName } from "../../entities/resource.js";
import { serviceOfferingBaseTableName } from "../../entities/service-offering.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "../namespace-guard.js";

type MysqlNamespace = Extract<DatabaseNamespace, { dialect: "mysql" }>;

export function mysqlResourceRequirementsMigrationName(namespace: MysqlNamespace) {
  return "ReserbaseResourceRequirements_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000007";
}

export function createMysqlResourceRequirementsMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const bare = (baseName: string) => namespaceTableName(namespace, baseName);
  const path = (baseName: string) => namespace.strategy === "database"
    ? `${namespace.database}.${bare(baseName)}`
    : bare(baseName);
  const table = (baseName: string) => namespace.strategy === "database"
    ? `\`${namespace.database}\`.\`${bare(baseName)}\``
    : `\`${bare(baseName)}\``;
  const requirement = table(resourceRequirementBaseTableName);
  const eligibility = table(resourceRequirementEligibilityBaseTableName);
  const policy = table(offeringAssignmentPolicyBaseTableName);
  const organization = table(organizationBaseTableName);
  const offering = table(serviceOfferingBaseTableName);
  const resource = table(resourceBaseTableName);
  const pool = table(resourcePoolBaseTableName);
  const constraint = (token: string) => (
    `CONSTRAINT \`${tenancySchemaObjectName(namespace, token)}\` `
  );
  const positive = (column: string) => (
    `\`${column}\` = FLOOR(\`${column}\`) AND \`${column}\` BETWEEN 1 `
      + `AND 9007199254740991`
  );
  const allocationForeignKeyName = tenancySchemaObjectName(
    namespace,
    "fk_allocation_requirement",
  );
  const migrationName = mysqlResourceRequirementsMigrationName(namespace);

  return class ResourceRequirements0000000000007 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE ${requirement} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`resource_requirement_id\` varchar(64) NOT NULL, `
          + `\`service_offering_id\` varchar(64) NOT NULL, `
          + `\`target_kind\` varchar(32) NOT NULL, `
          + `\`target_resource_id\` varchar(64), `
          + `\`target_resource_pool_id\` varchar(64), `
          + `\`resource_count\` decimal(46,30) NOT NULL, `
          + `\`capacity_units_per_resource\` decimal(46,30) NOT NULL, `
          + `\`customer_selection_allowed\` boolean NOT NULL, `
          + `\`deferred_pool_capacity\` decimal(46,30), `
          + `\`state\` varchar(16) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`resource_requirement_id\`), `
          + `${constraint("fk_requirement_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_requirement_offering")}FOREIGN KEY (`
          + `\`organization_id\`, \`service_offering_id\`) REFERENCES ${offering} (`
          + `\`organization_id\`, \`service_offering_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_requirement_resource")}FOREIGN KEY (`
          + `\`organization_id\`, \`target_resource_id\`) REFERENCES ${resource} (`
          + `\`organization_id\`, \`resource_id\`), `
          + `${constraint("fk_requirement_pool")}FOREIGN KEY (`
          + `\`organization_id\`, \`target_resource_pool_id\`) REFERENCES ${pool} (`
          + `\`organization_id\`, \`resource_pool_id\`), `
          + `${constraint("ck_requirement_target_kind")}CHECK (`
          + `\`target_kind\` IN ('RESOURCE', 'RESOURCE_POOL')), `
          + `${constraint("ck_requirement_count")}CHECK (`
          + `${positive("resource_count")}), `
          + `${constraint("ck_requirement_units")}CHECK (`
          + `${positive("capacity_units_per_resource")}), `
          + `${constraint("ck_requirement_deferred")}CHECK (`
          + `\`deferred_pool_capacity\` IS NULL OR (`
          + `${positive("deferred_pool_capacity")})), `
          + `${constraint("ck_requirement_target")}CHECK ((`
          + `\`target_kind\` = 'RESOURCE' AND \`target_resource_id\` IS NOT NULL `
          + `AND \`target_resource_pool_id\` IS NULL AND \`resource_count\` = 1 `
          + `AND \`deferred_pool_capacity\` IS NULL) OR (`
          + `\`target_kind\` = 'RESOURCE_POOL' AND \`target_resource_id\` IS NULL `
          + `AND \`target_resource_pool_id\` IS NOT NULL `
          + `AND \`deferred_pool_capacity\` IS NOT NULL))`
          + `, ${constraint("ck_requirement_state")}CHECK (`
          + `\`state\` IN ('ACTIVE', 'RETIRED'))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_requirement_offering")}\` `
          + `ON ${requirement} (\`organization_id\`, \`service_offering_id\`, `
          + `\`resource_requirement_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${eligibility} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`resource_requirement_id\` varchar(64) NOT NULL, `
          + `\`resource_id\` varchar(64) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`resource_requirement_id\`, `
          + `\`resource_id\`), `
          + `${constraint("fk_requirement_eligible_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_requirement_eligible_req")}FOREIGN KEY (`
          + `\`organization_id\`, \`resource_requirement_id\`) REFERENCES `
          + `${requirement} (\`organization_id\`, `
          + `\`resource_requirement_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_requirement_eligible_res")}FOREIGN KEY (`
          + `\`organization_id\`, \`resource_id\`) REFERENCES ${resource} (`
          + `\`organization_id\`, \`resource_id\`)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_requirement_eligible_res")}\` `
          + `ON ${eligibility} (\`organization_id\`, \`resource_id\`, `
          + `\`resource_requirement_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${policy} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`service_offering_id\` varchar(64) NOT NULL, `
          + `\`assignment_policy\` varchar(32) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`service_offering_id\`), `
          + `${constraint("fk_assignment_policy_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_assignment_policy_offering")}FOREIGN KEY (`
          + `\`organization_id\`, \`service_offering_id\`) REFERENCES ${offering} (`
          + `\`organization_id\`, \`service_offering_id\`) ON DELETE CASCADE, `
          + `${constraint("ck_assignment_policy_value")}CHECK (`
          + `\`assignment_policy\` IN ('ASSIGN_AT_HOLD', `
          + `'ASSIGN_AT_APPROVAL', 'MANUAL_ASSIGNMENT'))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `UPDATE ${table(bookingAllocationBaseTableName)} AS allocation `
          + `SET allocation.\`resource_requirement_id\` = NULL `
          + `WHERE allocation.\`resource_requirement_id\` IS NOT NULL `
          + `AND NOT EXISTS (`
          + `SELECT 1 FROM ${requirement} AS requirement `
          + `WHERE requirement.\`organization_id\` = allocation.\`organization_id\` `
          + `AND requirement.\`resource_requirement_id\` = `
          + `allocation.\`resource_requirement_id\`)`,
      );
      await queryRunner.createForeignKey(
        path(bookingAllocationBaseTableName),
        new TableForeignKey({
          name: allocationForeignKeyName,
          columnNames: ["organization_id", "resource_requirement_id"],
          referencedTableName: path(resourceRequirementBaseTableName),
          referencedColumnNames: ["organization_id", "resource_requirement_id"],
        }),
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.dropForeignKey(
        path(bookingAllocationBaseTableName),
        allocationForeignKeyName,
      );
      await queryRunner.query(
        `DROP INDEX \`${allocationForeignKeyName}\` `
          + `ON ${table(bookingAllocationBaseTableName)}`,
      );
      await queryRunner.query(`DROP TABLE ${policy}`);
      await queryRunner.query(`DROP TABLE ${eligibility}`);
      await queryRunner.query(`DROP TABLE ${requirement}`);
    }
  };
}
