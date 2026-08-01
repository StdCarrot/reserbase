import type { MigrationInterface, QueryRunner } from "typeorm";

import { bookingAllocationBaseTableName } from "../../entities/booking-allocation.js";
import { bookingBaseTableName } from "../../entities/booking.js";
import { inventoryGuardBaseTableName } from "../../entities/inventory-guard.js";
import { organizationBaseTableName } from "../../entities/organization.js";
import { principalBaseTableName } from "../../entities/principal.js";
import { scheduleExceptionBaseTableName } from "../../entities/schedule-exception.js";
import { scheduleRuleBaseTableName } from "../../entities/schedule-rule.js";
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

export function mysqlReservationInventoryMigrationName(
  namespace: MysqlNamespace,
) {
  return "ReserbaseReservationInventory_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000005";
}

export function createMysqlReservationInventoryMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const table = (baseName: string) => {
    const tableName = namespaceTableName(namespace, baseName);
    return namespace.strategy === "database"
      ? `\`${namespace.database}\`.\`${tableName}\``
      : `\`${tableName}\``;
  };
  const scheduleRule = table(scheduleRuleBaseTableName);
  const scheduleException = table(scheduleExceptionBaseTableName);
  const booking = table(bookingBaseTableName);
  const bookingAllocation = table(bookingAllocationBaseTableName);
  const inventoryGuard = table(inventoryGuardBaseTableName);
  const organization = table(organizationBaseTableName);
  const principal = table(principalBaseTableName);
  const scopeNode = table(scopeNodeBaseTableName);
  const serviceOffering = table(serviceOfferingBaseTableName);
  const constraint = (token: string) => (
    `CONSTRAINT \`${tenancySchemaObjectName(namespace, token)}\` `
  );
  const positiveInteger = (column: string) => (
    `\`${column}\` = FLOOR(\`${column}\`) AND \`${column}\` BETWEEN 1 `
      + `AND 9007199254740991`
  );
  const nonnegativeInteger = (column: string) => (
    `\`${column}\` = FLOOR(\`${column}\`) AND \`${column}\` BETWEEN 0 `
      + `AND 9007199254740991`
  );
  const migrationName = mysqlReservationInventoryMigrationName(namespace);

  return class ReservationInventory0000000000005 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE ${scheduleRule} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`owner_kind\` varchar(16) NOT NULL, `
          + `\`owner_id\` varchar(64) NOT NULL, `
          + `\`time_zone\` varchar(255) NOT NULL, `
          + `\`rules\` text NOT NULL, `
          + `\`start_increment_minutes\` decimal(46,30) NOT NULL, `
          + `\`duration_kind\` varchar(16) NOT NULL, `
          + `\`duration_minutes\` decimal(46,30), `
          + `\`minimum_duration_minutes\` decimal(46,30), `
          + `\`maximum_duration_minutes\` decimal(46,30), `
          + `\`duration_increment_minutes\` decimal(46,30), `
          + `\`setup_buffer_minutes\` decimal(46,30) NOT NULL, `
          + `\`cleanup_buffer_minutes\` decimal(46,30) NOT NULL, `
          + `\`lead_time_minutes\` decimal(46,30) NOT NULL, `
          + `\`booking_horizon_minutes\` decimal(46,30) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`owner_kind\`, \`owner_id\`), `
          + `${constraint("fk_schedule_rule_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("ck_schedule_owner_kind")}CHECK (`
          + `\`owner_kind\` IN ('RESOURCE', 'OFFERING')), `
          + `${constraint("ck_schedule_duration_kind")}CHECK (`
          + `\`duration_kind\` IN ('FIXED', 'RANGE')), `
          + `${constraint("ck_schedule_increment")}CHECK (`
          + `${positiveInteger("start_increment_minutes")}), `
          + `${constraint("ck_schedule_buffers")}CHECK (`
          + `${nonnegativeInteger("setup_buffer_minutes")} AND `
          + `${nonnegativeInteger("cleanup_buffer_minutes")} AND `
          + `${nonnegativeInteger("lead_time_minutes")} AND `
          + `${nonnegativeInteger("booking_horizon_minutes")} AND `
          + `\`booking_horizon_minutes\` >= \`lead_time_minutes\`), `
          + `${constraint("ck_schedule_duration")}CHECK ((`
          + `\`duration_kind\` = 'FIXED' AND \`duration_minutes\` IS NOT NULL `
          + `AND ${positiveInteger("duration_minutes")} `
          + `AND \`minimum_duration_minutes\` IS NULL `
          + `AND \`maximum_duration_minutes\` IS NULL `
          + `AND \`duration_increment_minutes\` IS NULL) OR (`
          + `\`duration_kind\` = 'RANGE' AND \`duration_minutes\` IS NULL `
          + `AND \`minimum_duration_minutes\` IS NOT NULL `
          + `AND ${positiveInteger("minimum_duration_minutes")} `
          + `AND \`maximum_duration_minutes\` IS NOT NULL `
          + `AND ${positiveInteger("maximum_duration_minutes")} `
          + `AND \`maximum_duration_minutes\` >= \`minimum_duration_minutes\` `
          + `AND \`duration_increment_minutes\` IS NOT NULL `
          + `AND ${positiveInteger("duration_increment_minutes")}))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE TABLE ${scheduleException} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`owner_kind\` varchar(16) NOT NULL, `
          + `\`owner_id\` varchar(64) NOT NULL, `
          + `\`local_date\` varchar(10) NOT NULL, `
          + `\`intervals\` text NOT NULL, `
          + `PRIMARY KEY (`
          + `\`organization_id\`, \`owner_kind\`, \`owner_id\`, \`local_date\`), `
          + `${constraint("fk_schedule_exception_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_schedule_exception_rule")}FOREIGN KEY (`
          + `\`organization_id\`, \`owner_kind\`, \`owner_id\`) REFERENCES `
          + `${scheduleRule} (`
          + `\`organization_id\`, \`owner_kind\`, \`owner_id\`) ON DELETE CASCADE, `
          + `${constraint("ck_exception_owner_kind")}CHECK (`
          + `\`owner_kind\` IN ('RESOURCE', 'OFFERING'))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_exception_owner_date")}\` `
          + `ON ${scheduleException} (`
          + `\`organization_id\`, \`owner_kind\`, \`owner_id\`, \`local_date\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${booking} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`booking_id\` varchar(64) NOT NULL, `
          + `\`service_offering_id\` varchar(64) NOT NULL, `
          + `\`scope_node_id\` varchar(64) NOT NULL, `
          + `\`created_by_principal_id\` varchar(64) NOT NULL, `
          + `\`occurrence_id\` varchar(64), `
          + `\`booking_series_id\` varchar(64), `
          + `\`recurrence_id\` varchar(255), `
          + `\`start_at\` datetime(3) NOT NULL, `
          + `\`end_at\` datetime(3) NOT NULL, `
          + `\`time_zone\` varchar(255) NOT NULL, `
          + `\`party_size\` decimal(46,30) NOT NULL, `
          + `\`participant_ids\` text NOT NULL, `
          + `\`status\` varchar(16) NOT NULL, `
          + `\`policy_snapshot\` text NOT NULL, `
          + `\`price_snapshot\` text NOT NULL, `
          + `\`unmet_requirements\` text NOT NULL, `
          + `\`hold_expires_at\` datetime(3), `
          + `\`cancelled_at\` datetime(3), `
          + `\`cancelled_by_principal_id\` varchar(64), `
          + `\`cancellation_reason\` text, `
          + `\`completed_at\` datetime(3), `
          + `\`completed_by_principal_id\` varchar(64), `
          + `\`external_identifiers\` text NOT NULL, `
          + `\`metadata\` text NOT NULL, `
          + `\`created_at\` datetime(3) NOT NULL, `
          + `\`updated_at\` datetime(3) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`booking_id\`), `
          + `${constraint("fk_booking_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_booking_offering")}FOREIGN KEY (`
          + `\`organization_id\`, \`service_offering_id\`) REFERENCES `
          + `${serviceOffering} (\`organization_id\`, \`service_offering_id\`), `
          + `${constraint("fk_booking_scope")}FOREIGN KEY (`
          + `\`organization_id\`, \`scope_node_id\`) REFERENCES ${scopeNode} (`
          + `\`organization_id\`, \`scope_node_id\`), `
          + `${constraint("fk_booking_creator")}FOREIGN KEY (`
          + `\`created_by_principal_id\`) REFERENCES ${principal} (`
          + `\`principal_id\`), `
          + `${constraint("fk_booking_cancel_actor")}FOREIGN KEY (`
          + `\`cancelled_by_principal_id\`) REFERENCES ${principal} (`
          + `\`principal_id\`), `
          + `${constraint("fk_booking_complete_actor")}FOREIGN KEY (`
          + `\`completed_by_principal_id\`) REFERENCES ${principal} (`
          + `\`principal_id\`), `
          + `${constraint("ck_booking_status")}CHECK (`
          + `\`status\` IN ('HOLD', 'PENDING', 'CONFIRMED', 'REJECTED', `
          + `'CANCELLED', 'EXPIRED', 'COMPLETED', 'NO_SHOW')), `
          + `${constraint("ck_booking_party_size")}CHECK (`
          + `${positiveInteger("party_size")}), `
          + `${constraint("ck_booking_range")}CHECK (`
          + `\`start_at\` < \`end_at\`)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_booking_offering_time")}\` `
          + `ON ${booking} (`
          + `\`organization_id\`, \`service_offering_id\`, \`start_at\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${bookingAllocation} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`booking_allocation_id\` varchar(64) NOT NULL, `
          + `\`booking_id\` varchar(64) NOT NULL, `
          + `\`resource_requirement_id\` varchar(64), `
          + `\`target_kind\` varchar(32) NOT NULL, `
          + `\`target_id\` varchar(64) NOT NULL, `
          + `\`quantity\` decimal(46,30) NOT NULL, `
          + `\`allocation_start_at\` datetime(3) NOT NULL, `
          + `\`allocation_end_at\` datetime(3) NOT NULL, `
          + `\`time_zone\` varchar(255) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`booking_allocation_id\`), `
          + `${constraint("fk_allocation_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_allocation_booking")}FOREIGN KEY (`
          + `\`organization_id\`, \`booking_id\`) REFERENCES ${booking} (`
          + `\`organization_id\`, \`booking_id\`) ON DELETE CASCADE, `
          + `${constraint("ck_allocation_target_kind")}CHECK (`
          + `\`target_kind\` IN ('RESOURCE', 'RESOURCE_POOL')), `
          + `${constraint("ck_allocation_quantity")}CHECK (`
          + `${positiveInteger("quantity")}), `
          + `${constraint("ck_allocation_range")}CHECK (`
          + `\`allocation_start_at\` < \`allocation_end_at\`)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_allocation_overlap")}\` `
          + `ON ${bookingAllocation} (`
          + `\`organization_id\`, \`target_kind\`, \`target_id\`, `
          + `\`allocation_start_at\`, \`allocation_end_at\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${inventoryGuard} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`target_kind\` varchar(32) NOT NULL, `
          + `\`target_id\` varchar(64) NOT NULL, `
          + `\`local_date\` varchar(10) NOT NULL, `
          + `PRIMARY KEY (`
          + `\`organization_id\`, \`target_kind\`, \`target_id\`, \`local_date\`), `
          + `${constraint("fk_inventory_guard_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("ck_guard_target_kind")}CHECK (`
          + `\`target_kind\` IN ('RESOURCE', 'RESOURCE_POOL'))`
          + `) ENGINE=InnoDB`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${inventoryGuard}`);
      await queryRunner.query(`DROP TABLE ${bookingAllocation}`);
      await queryRunner.query(`DROP TABLE ${booking}`);
      await queryRunner.query(`DROP TABLE ${scheduleException}`);
      await queryRunner.query(`DROP TABLE ${scheduleRule}`);
    }
  };
}
