import type { MigrationInterface, QueryRunner } from "typeorm";

import { bookingSeriesBaseTableName } from "../../entities/booking-series.js";
import { occurrenceBaseTableName } from "../../entities/occurrence.js";
import { organizationBaseTableName } from "../../entities/organization.js";
import { principalBaseTableName } from "../../entities/principal.js";
import { scopeNodeBaseTableName } from "../../entities/scope-node.js";
import { serviceOfferingBaseTableName } from "../../entities/service-offering.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { waitlistEntryBaseTableName } from "../../entities/waitlist-entry.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type MysqlNamespace = Extract<DatabaseNamespace, { dialect: "mysql" }>;

export function mysqlWaitlistMigrationName(namespace: MysqlNamespace) {
  return "ReserbaseWaitlist_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000009";
}

export function createMysqlWaitlistMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const table = (baseName: string) => {
    const name = namespaceTableName(namespace, baseName);
    return namespace.strategy === "database"
      ? `\`${namespace.database}\`.\`${name}\``
      : `\`${name}\``;
  };
  const waitlist = table(waitlistEntryBaseTableName);
  const constraint = (token: string) => (
    `CONSTRAINT \`${tenancySchemaObjectName(namespace, token)}\` `
  );
  const migrationName = mysqlWaitlistMigrationName(namespace);

  return class Waitlist0000000000009 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE ${waitlist} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`waitlist_entry_id\` varchar(64) NOT NULL, `
          + `\`created_by_principal_id\` varchar(64) NOT NULL, `
          + `\`service_offering_id\` varchar(64) NOT NULL, `
          + `\`scope_node_id\` varchar(64) NOT NULL, `
          + `\`target_kind\` varchar(32) NOT NULL, `
          + `\`occurrence_id\` varchar(64), `
          + `\`booking_series_id\` varchar(64), `
          + `\`recurrence_id\` varchar(255), `
          + `\`start_at\` datetime(3), `
          + `\`end_at\` datetime(3), `
          + `\`time_zone\` varchar(255), `
          + `\`resource_preferences\` text NOT NULL, `
          + `\`quantity\` decimal(46,30) NOT NULL, `
          + `\`promotion_policy\` varchar(16) NOT NULL, `
          + `\`state\` varchar(16) NOT NULL, `
          + `\`eligibility_status\` varchar(16) NOT NULL, `
          + `\`eligibility_reason\` varchar(255), `
          + `\`offer_expires_at\` datetime(3), `
          + `\`promotion_claim_id\` varchar(64), `
          + `\`promotion_claimed_at\` datetime(3), `
          + `\`created_at\` datetime(3) NOT NULL, `
          + `\`updated_at\` datetime(3) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`waitlist_entry_id\`), `
          + `${constraint("fk_waitlist_org")}FOREIGN KEY (`
          + `\`organization_id\`) REFERENCES ${table(organizationBaseTableName)} `
          + `(\`organization_id\`) ON DELETE CASCADE, `
          + `${constraint("fk_waitlist_creator")}FOREIGN KEY (`
          + `\`created_by_principal_id\`) REFERENCES `
          + `${table(principalBaseTableName)} (\`principal_id\`), `
          + `${constraint("fk_waitlist_offering")}FOREIGN KEY (`
          + `\`organization_id\`, \`service_offering_id\`) REFERENCES `
          + `${table(serviceOfferingBaseTableName)} (`
          + `\`organization_id\`, \`service_offering_id\`), `
          + `${constraint("fk_waitlist_scope")}FOREIGN KEY (`
          + `\`organization_id\`, \`scope_node_id\`) REFERENCES `
          + `${table(scopeNodeBaseTableName)} (`
          + `\`organization_id\`, \`scope_node_id\`), `
          + `${constraint("fk_waitlist_occurrence")}FOREIGN KEY (`
          + `\`organization_id\`, \`occurrence_id\`) REFERENCES `
          + `${table(occurrenceBaseTableName)} (`
          + `\`organization_id\`, \`occurrence_id\`), `
          + `${constraint("fk_waitlist_series")}FOREIGN KEY (`
          + `\`organization_id\`, \`booking_series_id\`) REFERENCES `
          + `${table(bookingSeriesBaseTableName)} (`
          + `\`organization_id\`, \`booking_series_id\`), `
          + `${constraint("uq_waitlist_claim")}UNIQUE (`
          + `\`organization_id\`, \`promotion_claim_id\`), `
          + `${constraint("ck_waitlist_target_kind")}CHECK (`
          + `\`target_kind\` IN ('FIXED_OCCURRENCE', 'ON_DEMAND')), `
          + `${constraint("ck_waitlist_policy")}CHECK (`
          + `\`promotion_policy\` IN ('FIFO_HOLD', 'AUTO_CONFIRM', 'MANUAL')), `
          + `${constraint("ck_waitlist_state")}CHECK (`
          + `\`state\` IN ('WAITING', 'OFFERED', 'PROMOTED', 'REMOVED', 'EXPIRED')), `
          + `${constraint("ck_waitlist_eligibility")}CHECK ((`
          + `\`eligibility_status\` = 'ELIGIBLE' AND `
          + `\`eligibility_reason\` IS NULL) OR (`
          + `\`eligibility_status\` = 'INELIGIBLE' AND `
          + `\`eligibility_reason\` IS NOT NULL)), `
          + `${constraint("ck_waitlist_quantity")}CHECK (`
          + `\`quantity\` = FLOOR(\`quantity\`) AND \`quantity\` BETWEEN 1 `
          + `AND 9007199254740991), `
          + `${constraint("ck_waitlist_target")}CHECK ((`
          + `\`target_kind\` = 'FIXED_OCCURRENCE' AND `
          + `\`occurrence_id\` IS NOT NULL AND \`start_at\` IS NULL AND `
          + `\`end_at\` IS NULL AND \`time_zone\` IS NULL) OR (`
          + `\`target_kind\` = 'ON_DEMAND' AND \`occurrence_id\` IS NULL AND `
          + `\`booking_series_id\` IS NULL AND \`recurrence_id\` IS NULL AND `
          + `\`start_at\` IS NOT NULL AND \`end_at\` IS NOT NULL AND `
          + `\`start_at\` < \`end_at\` AND \`time_zone\` IS NOT NULL)), `
          + `${constraint("ck_waitlist_series_pair")}CHECK ((`
          + `\`booking_series_id\` IS NULL AND \`recurrence_id\` IS NULL) OR (`
          + `\`booking_series_id\` IS NOT NULL AND \`recurrence_id\` IS NOT NULL)), `
          + `${constraint("ck_waitlist_offer")}CHECK ((`
          + `\`state\` = 'OFFERED' AND \`offer_expires_at\` IS NOT NULL) OR (`
          + `\`state\` <> 'OFFERED' AND \`offer_expires_at\` IS NULL)), `
          + `${constraint("ck_waitlist_claim")}CHECK ((`
          + `\`promotion_claim_id\` IS NULL AND `
          + `\`promotion_claimed_at\` IS NULL) OR (`
          + `\`promotion_claim_id\` IS NOT NULL AND `
          + `\`promotion_claimed_at\` IS NOT NULL))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_waitlist_occurrence_fifo")}\` `
          + `ON ${waitlist} (\`organization_id\`, \`occurrence_id\`, `
          + `\`state\`, \`eligibility_status\`, \`created_at\`, `
          + `\`waitlist_entry_id\`)`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_waitlist_ondemand_fifo")}\` `
          + `ON ${waitlist} (\`organization_id\`, \`service_offering_id\`, `
          + `\`start_at\`, \`state\`, \`eligibility_status\`, \`created_at\`, `
          + `\`waitlist_entry_id\`)`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(`DROP TABLE ${waitlist}`);
    }
  };
}
