import type { MigrationInterface, QueryRunner } from "typeorm";

import { membershipBaseTableName } from "../../entities/membership.js";
import { principalBaseTableName } from "../../entities/principal.js";
import { resourceBaseTableName } from "../../entities/resource.js";
import { serviceOfferingBaseTableName } from "../../entities/service-offering.js";
import { tenancySchemaObjectName } from "../../entities/tenancy-schema.js";
import { databaseNamespaceFingerprint } from "../../namespace-fingerprint.js";
import { namespaceTableName, type DatabaseNamespace } from "../../namespace.js";
import type { MigrationConstructor } from "../migration-constructor.js";
import {
  assertStableDatabaseNamespace,
  compatibilityMigrationName,
} from "../namespace-guard.js";

type MysqlNamespace = Extract<DatabaseNamespace, { dialect: "mysql" }>;

export function mysqlCatalogAuthorizationMigrationName(namespace: MysqlNamespace) {
  return "ReserbaseCatalogAuthorization_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000010";
}

export function createMysqlCatalogAuthorizationMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const table = (baseName: string) => {
    const tableName = namespaceTableName(namespace, baseName);
    return namespace.strategy === "database"
      ? `\`${namespace.database}\`.\`${tableName}\``
      : `\`${tableName}\``;
  };
  const membership = table(membershipBaseTableName);
  const resource = table(resourceBaseTableName);
  const offering = table(serviceOfferingBaseTableName);
  const principal = table(principalBaseTableName);
  const name = (token: string) => tenancySchemaObjectName(namespace, token);
  const migrationName = mysqlCatalogAuthorizationMigrationName(namespace);

  return class CatalogAuthorization0000000000010 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `ALTER TABLE ${membership} ADD \`permission_ids\` text`,
      );
      await queryRunner.query(
        `UPDATE ${membership} SET \`permission_ids\` = '[]'`,
      );
      await queryRunner.query(
        `ALTER TABLE ${membership} MODIFY \`permission_ids\` text NOT NULL`,
      );

      for (const catalogTable of [resource, offering]) {
        await queryRunner.query(
          `ALTER TABLE ${catalogTable} ADD \`owner_kind\` varchar(16)`,
        );
        await queryRunner.query(
          `ALTER TABLE ${catalogTable} ADD \`owner_principal_id\` varchar(64)`,
        );
        await queryRunner.query(
          `UPDATE ${catalogTable} SET \`owner_kind\` = 'ORGANIZATION'`,
        );
        await queryRunner.query(
          `ALTER TABLE ${catalogTable} MODIFY \`owner_kind\` varchar(16) NOT NULL`,
        );
      }
      await queryRunner.query(
        `ALTER TABLE ${resource} ADD CONSTRAINT \`${name("fk_resource_owner_principal")}\` `
          + `FOREIGN KEY (\`owner_principal_id\`) REFERENCES ${principal} (\`principal_id\`)`,
      );
      await queryRunner.query(
        `ALTER TABLE ${resource} ADD CONSTRAINT \`${name("ck_resource_owner")}\` `
          + `CHECK ((\`owner_kind\` = 'ORGANIZATION' AND \`owner_principal_id\` IS NULL) OR `
          + `(\`owner_kind\` = 'PRINCIPAL' AND \`owner_principal_id\` IS NOT NULL))`,
      );

      await queryRunner.query(
        `ALTER TABLE ${offering} ADD \`visibility\` varchar(16)`,
      );
      await queryRunner.query(
        `ALTER TABLE ${offering} ADD \`price_definition\` longtext`,
      );
      await queryRunner.query(
        `UPDATE ${offering} SET \`visibility\` = 'ORGANIZATION', `
          + `\`price_definition\` = 'null'`,
      );
      await queryRunner.query(
        `ALTER TABLE ${offering} MODIFY \`visibility\` varchar(16) NOT NULL`,
      );
      await queryRunner.query(
        `ALTER TABLE ${offering} MODIFY \`price_definition\` longtext NOT NULL`,
      );
      await queryRunner.query(
        `ALTER TABLE ${offering} ADD CONSTRAINT \`${name("fk_offering_owner_principal")}\` `
          + `FOREIGN KEY (\`owner_principal_id\`) REFERENCES ${principal} (\`principal_id\`)`,
      );
      await queryRunner.query(
        `ALTER TABLE ${offering} ADD CONSTRAINT \`${name("ck_offering_owner")}\` `
          + `CHECK ((\`owner_kind\` = 'ORGANIZATION' AND \`owner_principal_id\` IS NULL) OR `
          + `(\`owner_kind\` = 'PRINCIPAL' AND \`owner_principal_id\` IS NOT NULL))`,
      );
      await queryRunner.query(
        `ALTER TABLE ${offering} ADD CONSTRAINT \`${name("ck_offering_visibility")}\` `
          + `CHECK (\`visibility\` IN ('PUBLIC', 'ORGANIZATION', 'INVITE_ONLY'))`,
      );
    }

    async down(queryRunner: QueryRunner) {
      await queryRunner.query(
        `ALTER TABLE ${offering} DROP CHECK \`${name("ck_offering_visibility")}\``,
      );
      await queryRunner.query(
        `ALTER TABLE ${offering} DROP CHECK \`${name("ck_offering_owner")}\``,
      );
      await queryRunner.query(
        `ALTER TABLE ${offering} DROP FOREIGN KEY \`${name("fk_offering_owner_principal")}\``,
      );
      await queryRunner.query(
        `ALTER TABLE ${offering} DROP COLUMN \`price_definition\`, `
          + `DROP COLUMN \`visibility\`, DROP COLUMN \`owner_principal_id\`, `
          + `DROP COLUMN \`owner_kind\``,
      );
      await queryRunner.query(
        `ALTER TABLE ${resource} DROP CHECK \`${name("ck_resource_owner")}\``,
      );
      await queryRunner.query(
        `ALTER TABLE ${resource} DROP FOREIGN KEY \`${name("fk_resource_owner_principal")}\``,
      );
      await queryRunner.query(
        `ALTER TABLE ${resource} DROP COLUMN \`owner_principal_id\`, `
          + `DROP COLUMN \`owner_kind\``,
      );
      await queryRunner.query(
        `ALTER TABLE ${membership} DROP COLUMN \`permission_ids\``,
      );
    }
  };
}
