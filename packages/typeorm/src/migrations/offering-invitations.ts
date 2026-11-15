import { Table, type MigrationInterface, type QueryRunner } from "typeorm";

import { membershipBaseTableName } from "../entities/membership.js";
import { offeringInvitationBaseTableName } from "../entities/offering-invitation.js";
import { serviceOfferingBaseTableName } from "../entities/service-offering.js";
import { tenancySchemaObjectName } from "../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import type { MigrationConstructor } from "./migration-constructor.js";
import { assertStableDatabaseNamespace, compatibilityMigrationName } from "./namespace-guard.js";

export function createOfferingInvitationsMigration(namespace: DatabaseNamespace): MigrationConstructor {
  const prefix = namespace.strategy === "schema" ? `${namespace.schema}.`
    : namespace.strategy === "database" ? `${namespace.database}.` : "";
  const name = `ReserbaseOfferingInvitations_${databaseNamespaceFingerprint(namespace)}_0000000000023`;
  const invitationTable = prefix + namespaceTableName(namespace, offeringInvitationBaseTableName);
  return class OfferingInvitations0000000000023 implements MigrationInterface {
    readonly name = name;
    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(queryRunner, compatibilityMigrationName(namespace));
      await queryRunner.createTable(new Table({
        name: invitationTable,
        columns: ["organization_id", "service_offering_id", "membership_id"].map((column) => ({
          name: column, type: "varchar", length: "64", isPrimary: true,
        })),
        foreignKeys: [{
          name: tenancySchemaObjectName(namespace, "fk_offering_invitation_offering"),
          columnNames: ["organization_id", "service_offering_id"],
          referencedTableName: prefix + namespaceTableName(namespace, serviceOfferingBaseTableName),
          referencedColumnNames: ["organization_id", "service_offering_id"],
          onDelete: "CASCADE",
        }, {
          name: tenancySchemaObjectName(namespace, "fk_offering_invitation_membership"),
          columnNames: ["organization_id", "membership_id"],
          referencedTableName: prefix + namespaceTableName(namespace, membershipBaseTableName),
          referencedColumnNames: ["organization_id", "membership_id"],
          onDelete: "CASCADE",
        }],
      }));
    }
    async down(queryRunner: QueryRunner) {
      await queryRunner.dropTable(invitationTable);
    }
  };
}
