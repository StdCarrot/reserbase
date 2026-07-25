import type { MigrationInterface, QueryRunner } from "typeorm";

import { membershipScopeAssignmentBaseTableName } from "../../entities/membership-scope-assignment.js";
import { membershipBaseTableName } from "../../entities/membership.js";
import { organizationBaseTableName } from "../../entities/organization.js";
import { policyAssignmentBaseTableName } from "../../entities/policy-assignment.js";
import { principalSystemRoleBaseTableName } from "../../entities/principal-system-role.js";
import { principalBaseTableName } from "../../entities/principal.js";
import { resourcePoolMembershipBaseTableName } from "../../entities/resource-pool-membership.js";
import { resourcePoolBaseTableName } from "../../entities/resource-pool.js";
import { resourceScopeAssignmentBaseTableName } from "../../entities/resource-scope-assignment.js";
import { resourceBaseTableName } from "../../entities/resource.js";
import { scopeAncestryBaseTableName } from "../../entities/scope-ancestry.js";
import { scopeNodeBaseTableName } from "../../entities/scope-node.js";
import { serviceOfferingBaseTableName } from "../../entities/service-offering.js";
import { serviceBaseTableName } from "../../entities/service.js";
import {
  resourceCapacityCheckExpression,
  safeIntegerDecimalPrecision,
  safeIntegerDecimalScale,
  tenancySchemaObjectName,
} from "../../entities/tenancy-schema.js";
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
const tenancyCatalogConstraintTokens = [
  "ck_ancestry_depth",
  "ck_membership_state",
  "ck_offering_inventory",
  "ck_offering_state",
  "ck_org_state",
  "ck_policy_owner",
  "ck_policy_value",
  "ck_pool_state",
  "ck_principal_kind",
  "ck_resource_capacity",
  "ck_resource_state",
  "ck_scope_kind",
  "ck_scope_parent",
  "ck_scope_state",
  "ck_service_state",
  "ck_system_role",
  "fk_ancestry_ancestor",
  "fk_ancestry_descendant",
  "fk_ancestry_org",
  "fk_member_scope_member",
  "fk_member_scope_org",
  "fk_member_scope_scope",
  "fk_membership_org",
  "fk_membership_principal",
  "fk_offering_org",
  "fk_offering_scope",
  "fk_offering_service",
  "fk_policy_org",
  "fk_pool_member_org",
  "fk_pool_member_pool",
  "fk_pool_member_resource",
  "fk_pool_org",
  "fk_resource_org",
  "fk_resource_scope",
  "fk_resource_scope_org",
  "fk_resource_scope_resource",
  "fk_resource_scope_scope",
  "fk_scope_org",
  "fk_scope_parent",
  "fk_service_org",
  "fk_system_role_principal",
] as const;

export function mysqlTenancyCatalogMigrationName(namespace: MysqlNamespace) {
  return "ReserbaseTenancyCatalog_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000003";
}

export function mysqlTenancyCatalogConstraintNames(namespace: MysqlNamespace) {
  return tenancyCatalogConstraintTokens.map((token) =>
    tenancySchemaObjectName(namespace, token)
  );
}

export function createMysqlTenancyCatalogMigration(
  namespace: MysqlNamespace,
): MigrationConstructor {
  const table = (baseName: string) => {
    const tableName = namespaceTableName(namespace, baseName);
    return namespace.strategy === "database"
      ? `\`${namespace.database}\`.\`${tableName}\``
      : `\`${tableName}\``;
  };
  const organization = table(organizationBaseTableName);
  const principal = table(principalBaseTableName);
  const principalSystemRole = table(principalSystemRoleBaseTableName);
  const scopeNode = table(scopeNodeBaseTableName);
  const scopeAncestry = table(scopeAncestryBaseTableName);
  const membership = table(membershipBaseTableName);
  const membershipScopeAssignment = table(
    membershipScopeAssignmentBaseTableName,
  );
  const resource = table(resourceBaseTableName);
  const resourceScopeAssignment = table(resourceScopeAssignmentBaseTableName);
  const resourcePool = table(resourcePoolBaseTableName);
  const resourcePoolMembership = table(resourcePoolMembershipBaseTableName);
  const service = table(serviceBaseTableName);
  const serviceOffering = table(serviceOfferingBaseTableName);
  const policyAssignment = table(policyAssignmentBaseTableName);
  const migrationName = mysqlTenancyCatalogMigrationName(namespace);
  const resourceCapacityCheckName = tenancySchemaObjectName(
    namespace,
    "ck_resource_capacity",
  );
  const targetTableNames = [
    organizationBaseTableName,
    principalBaseTableName,
    principalSystemRoleBaseTableName,
    scopeNodeBaseTableName,
    scopeAncestryBaseTableName,
    membershipBaseTableName,
    membershipScopeAssignmentBaseTableName,
    resourceBaseTableName,
    resourceScopeAssignmentBaseTableName,
    resourcePoolBaseTableName,
    resourcePoolMembershipBaseTableName,
    serviceBaseTableName,
    serviceOfferingBaseTableName,
    policyAssignmentBaseTableName,
  ].map((baseName) => namespaceTableName(namespace, baseName));
  const targetConstraintNames = mysqlTenancyCatalogConstraintNames(namespace);

  return class TenancyCatalog0000000000003 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      const targetDatabase = namespace.strategy === "database"
        ? namespace.database
        : queryRunner.dataSource.driver.database;
      if (targetDatabase === undefined) {
        throw new Error("MySQL target database is unavailable");
      }
      const existingTargetTables = await queryRunner.query(
        `SELECT table_name AS table_name `
          + `FROM information_schema.tables `
          + `WHERE table_schema = ? AND table_name IN (`
          + targetTableNames.map(() => "?").join(", ")
          + `) ORDER BY table_name`,
        [targetDatabase, ...targetTableNames],
      ) as Array<{ table_name: string }>;
      if (existingTargetTables.length > 0) {
        throw new Error(
          `Stage 1 tenancy catalog target tables already exist: `
            + existingTargetTables.map(({ table_name }) => table_name).join(", "),
        );
      }
      const existingTargetConstraints = await queryRunner.query(
        `SELECT constraint_name AS constraint_name `
          + `FROM information_schema.table_constraints `
          + `WHERE constraint_schema = ? AND constraint_name IN (`
          + targetConstraintNames.map(() => "?").join(", ")
          + `) ORDER BY constraint_name`,
        [targetDatabase, ...targetConstraintNames],
      ) as Array<{ constraint_name: string }>;
      if (existingTargetConstraints.length > 0) {
        throw new Error(
          `Stage 1 tenancy catalog constraint names already exist: `
            + existingTargetConstraints
              .map(({ constraint_name }) => constraint_name)
              .join(", "),
        );
      }
      await queryRunner.query(
        `CREATE TABLE ${organization} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`display_name\` varchar(255) NOT NULL, `
          + `\`state\` varchar(16) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_org_state")}\` `
          + `CHECK (\`state\` IN ('ACTIVE', 'INACTIVE'))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE TABLE ${principal} (`
          + `\`principal_id\` varchar(64) NOT NULL, `
          + `\`kind\` varchar(16) NOT NULL, `
          + `PRIMARY KEY (\`principal_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_principal_kind")}\` `
          + `CHECK (\`kind\` = 'principal')`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE TABLE ${principalSystemRole} (`
          + `\`principal_id\` varchar(64) NOT NULL, `
          + `\`role\` varchar(32) NOT NULL, `
          + `PRIMARY KEY (\`principal_id\`, \`role\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_system_role_principal")}\` `
          + `FOREIGN KEY (\`principal_id\`) REFERENCES ${principal} (`
          + `\`principal_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_system_role")}\` `
          + `CHECK (\`role\` = 'SYSTEM_ADMIN')`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE TABLE ${scopeNode} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`scope_node_id\` varchar(64) NOT NULL, `
          + `\`display_name\` varchar(255) NOT NULL, `
          + `\`kind\` varchar(16) NOT NULL, `
          + `\`parent_scope_node_id\` varchar(64), `
          + `\`state\` varchar(16) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`scope_node_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_scope_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_scope_parent")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`parent_scope_node_id\`) `
          + `REFERENCES ${scopeNode} (\`organization_id\`, \`scope_node_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_scope_kind")}\` `
          + `CHECK (\`kind\` IN ('REGION', 'LOCATION', 'VIRTUAL')), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_scope_state")}\` `
          + `CHECK (\`state\` IN ('ACTIVE', 'INACTIVE')), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_scope_parent")}\` `
          + `CHECK (\`parent_scope_node_id\` IS NULL OR `
          + `\`parent_scope_node_id\` <> \`scope_node_id\`)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_scope_parent")}\` ON ${scopeNode} (`
          + `\`organization_id\`, \`parent_scope_node_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${scopeAncestry} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`ancestor_scope_node_id\` varchar(64) NOT NULL, `
          + `\`descendant_scope_node_id\` varchar(64) NOT NULL, `
          + `\`depth\` integer NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`ancestor_scope_node_id\`, `
          + `\`descendant_scope_node_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_ancestry_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_ancestry_ancestor")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`ancestor_scope_node_id\`) `
          + `REFERENCES ${scopeNode} (\`organization_id\`, \`scope_node_id\`) `
          + `ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_ancestry_descendant")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`descendant_scope_node_id\`) `
          + `REFERENCES ${scopeNode} (\`organization_id\`, \`scope_node_id\`) `
          + `ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_ancestry_depth")}\` `
          + `CHECK (\`depth\` >= 0)`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_ancestry_ancestor")}\` ON ${scopeAncestry} (`
          + `\`organization_id\`, \`ancestor_scope_node_id\`, \`depth\`)`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_ancestry_descendant")}\` ON ${scopeAncestry} (`
          + `\`organization_id\`, \`descendant_scope_node_id\`, \`depth\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${membership} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`membership_id\` varchar(64) NOT NULL, `
          + `\`principal_id\` varchar(64) NOT NULL, `
          + `\`roles\` text NOT NULL, `
          + `\`state\` varchar(16) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`membership_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_membership_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_membership_principal")}\` `
          + `FOREIGN KEY (\`principal_id\`) REFERENCES ${principal} (`
          + `\`principal_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_membership_state")}\` `
          + `CHECK (\`state\` IN ('ACTIVE', 'INACTIVE'))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_membership_principal")}\` ON ${membership} (`
          + `\`organization_id\`, \`principal_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${membershipScopeAssignment} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`membership_id\` varchar(64) NOT NULL, `
          + `\`scope_node_id\` varchar(64) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`membership_id\`, `
          + `\`scope_node_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_member_scope_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_member_scope_member")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`membership_id\`) `
          + `REFERENCES ${membership} (`
          + `\`organization_id\`, \`membership_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_member_scope_scope")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`scope_node_id\`) `
          + `REFERENCES ${scopeNode} (`
          + `\`organization_id\`, \`scope_node_id\`) ON DELETE CASCADE`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_membership_scope")}\` `
          + `ON ${membershipScopeAssignment} (`
          + `\`organization_id\`, \`scope_node_id\`, \`membership_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${resource} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`resource_id\` varchar(64) NOT NULL, `
          + `\`primary_scope_node_id\` varchar(64) NOT NULL, `
          + `\`display_name\` varchar(255) NOT NULL, `
          + `\`capacity_state\` varchar(16) NOT NULL, `
          + `\`capacity_value\` decimal(${safeIntegerDecimalPrecision}, `
          + `${safeIntegerDecimalScale}), `
          + `\`state\` varchar(16) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`resource_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_resource_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_resource_scope")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`primary_scope_node_id\`) `
          + `REFERENCES ${scopeNode} (`
          + `\`organization_id\`, \`scope_node_id\`), `
          + `CONSTRAINT \`${resourceCapacityCheckName}\` CHECK (`
          + `${resourceCapacityCheckExpression(namespace)}), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_resource_state")}\` `
          + `CHECK (\`state\` IN ('ACTIVE', 'INACTIVE'))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_resource_primary_scope")}\` ON ${resource} (`
          + `\`organization_id\`, \`primary_scope_node_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${resourceScopeAssignment} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`resource_id\` varchar(64) NOT NULL, `
          + `\`scope_node_id\` varchar(64) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`resource_id\`, `
          + `\`scope_node_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_resource_scope_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_resource_scope_resource")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`resource_id\`) `
          + `REFERENCES ${resource} (`
          + `\`organization_id\`, \`resource_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_resource_scope_scope")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`scope_node_id\`) `
          + `REFERENCES ${scopeNode} (`
          + `\`organization_id\`, \`scope_node_id\`) ON DELETE CASCADE`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_resource_scope")}\` `
          + `ON ${resourceScopeAssignment} (`
          + `\`organization_id\`, \`scope_node_id\`, \`resource_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${resourcePool} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`resource_pool_id\` varchar(64) NOT NULL, `
          + `\`display_name\` varchar(255) NOT NULL, `
          + `\`state\` varchar(16) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`resource_pool_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_pool_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_pool_state")}\` `
          + `CHECK (\`state\` IN ('ACTIVE', 'INACTIVE'))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE TABLE ${resourcePoolMembership} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`resource_pool_id\` varchar(64) NOT NULL, `
          + `\`resource_id\` varchar(64) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`resource_pool_id\`, `
          + `\`resource_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_pool_member_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_pool_member_pool")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`resource_pool_id\`) `
          + `REFERENCES ${resourcePool} (`
          + `\`organization_id\`, \`resource_pool_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_pool_member_resource")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`resource_id\`) `
          + `REFERENCES ${resource} (`
          + `\`organization_id\`, \`resource_id\`) ON DELETE CASCADE`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_pool_resource")}\` `
          + `ON ${resourcePoolMembership} (`
          + `\`organization_id\`, \`resource_id\`, \`resource_pool_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${service} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`service_id\` varchar(64) NOT NULL, `
          + `\`display_name\` varchar(255) NOT NULL, `
          + `\`state\` varchar(16) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`service_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_service_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_service_state")}\` `
          + `CHECK (\`state\` IN ('ACTIVE', 'INACTIVE'))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE TABLE ${serviceOffering} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`service_offering_id\` varchar(64) NOT NULL, `
          + `\`service_id\` varchar(64) NOT NULL, `
          + `\`scope_node_id\` varchar(64) NOT NULL, `
          + `\`display_name\` varchar(255) NOT NULL, `
          + `\`inventory_mode\` varchar(32) NOT NULL, `
          + `\`state\` varchar(16) NOT NULL, `
          + `PRIMARY KEY (\`organization_id\`, \`service_offering_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_offering_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_offering_service")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`service_id\`) `
          + `REFERENCES ${service} (`
          + `\`organization_id\`, \`service_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_offering_scope")}\` `
          + `FOREIGN KEY (\`organization_id\`, \`scope_node_id\`) `
          + `REFERENCES ${scopeNode} (`
          + `\`organization_id\`, \`scope_node_id\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_offering_inventory")}\` `
          + `CHECK (\`inventory_mode\` IN (`
          + `'ON_DEMAND', 'FIXED_OCCURRENCE')), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_offering_state")}\` `
          + `CHECK (\`state\` IN ('ACTIVE', 'INACTIVE'))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_offering_service")}\` ON ${serviceOffering} (`
          + `\`organization_id\`, \`service_id\`)`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_offering_scope")}\` ON ${serviceOffering} (`
          + `\`organization_id\`, \`scope_node_id\`)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${policyAssignment} (`
          + `\`organization_id\` varchar(64) NOT NULL, `
          + `\`owner_kind\` varchar(32) NOT NULL, `
          + `\`owner_id\` varchar(64) NOT NULL, `
          + `\`policy_key\` varchar(128) NOT NULL, `
          + `\`state\` varchar(16) NOT NULL, `
          + `\`value\` text, `
          + `PRIMARY KEY (\`organization_id\`, \`owner_kind\`, \`owner_id\`, `
          + `\`policy_key\`), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "fk_policy_org")}\` `
          + `FOREIGN KEY (\`organization_id\`) REFERENCES ${organization} (`
          + `\`organization_id\`) ON DELETE CASCADE, `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_policy_owner")}\` `
          + `CHECK (\`owner_kind\` IN (`
          + `'ORGANIZATION', 'SCOPE', 'RESOURCE', 'OFFERING')), `
          + `CONSTRAINT \`${tenancySchemaObjectName(namespace, "ck_policy_value")}\` `
          + `CHECK ((\`state\` = 'VALUE' AND \`value\` IS NOT NULL) OR (`
          + `\`state\` IN ('INHERIT', 'DISABLED', 'UNLIMITED') `
          + `AND \`value\` IS NULL))`
          + `) ENGINE=InnoDB`,
      );
      await queryRunner.query(
        `CREATE INDEX \`${tenancySchemaObjectName(namespace, "ix_policy_owner")}\` ON ${policyAssignment} (`
          + `\`organization_id\`, \`owner_kind\`, \`owner_id\`)`,
      );
    }

    async down(queryRunner: QueryRunner) {
      for (const tableName of [
        policyAssignment,
        serviceOffering,
        service,
        resourcePoolMembership,
        resourcePool,
        resourceScopeAssignment,
        resource,
        membershipScopeAssignment,
        membership,
        scopeAncestry,
        scopeNode,
        principalSystemRole,
        principal,
        organization,
      ]) {
        await queryRunner.query(`DROP TABLE ${tableName}`);
      }
    }
  };
}
