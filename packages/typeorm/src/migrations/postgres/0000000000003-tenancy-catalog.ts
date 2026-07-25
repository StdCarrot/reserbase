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

type PostgresNamespace = Extract<DatabaseNamespace, { dialect: "postgres" }>;

export function postgresTenancyCatalogMigrationName(
  namespace: PostgresNamespace,
) {
  return "ReserbaseTenancyCatalog_"
    + databaseNamespaceFingerprint(namespace)
    + "_0000000000003";
}

export function createPostgresTenancyCatalogMigration(
  namespace: PostgresNamespace,
): MigrationConstructor {
  const table = (baseName: string) => (
    `"${namespace.schema}"."${namespaceTableName(namespace, baseName)}"`
  );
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
  const migrationName = postgresTenancyCatalogMigrationName(namespace);
  const resourceCapacityCheckName = tenancySchemaObjectName(
    namespace,
    "ck_resource_capacity",
  );

  return class TenancyCatalog0000000000003 implements MigrationInterface {
    readonly name = migrationName;

    async up(queryRunner: QueryRunner) {
      await assertStableDatabaseNamespace(
        queryRunner,
        compatibilityMigrationName(namespace),
      );
      await queryRunner.query(
        `CREATE TABLE ${organization} (`
          + `"organization_id" varchar(64) NOT NULL PRIMARY KEY, `
          + `"display_name" varchar(255) NOT NULL, `
          + `"state" varchar(16) NOT NULL CHECK (`
          + `"state" IN ('ACTIVE', 'INACTIVE')))`,
      );
      await queryRunner.query(
        `CREATE TABLE ${principal} (`
          + `"principal_id" varchar(64) NOT NULL PRIMARY KEY, `
          + `"kind" varchar(16) NOT NULL CHECK ("kind" = 'principal'))`,
      );
      await queryRunner.query(
        `CREATE TABLE ${principalSystemRole} (`
          + `"principal_id" varchar(64) NOT NULL, `
          + `"role" varchar(32) NOT NULL CHECK ("role" = 'SYSTEM_ADMIN'), `
          + `PRIMARY KEY ("principal_id", "role"), `
          + `FOREIGN KEY ("principal_id") REFERENCES ${principal} (`
          + `"principal_id") ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${scopeNode} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"scope_node_id" varchar(64) NOT NULL, `
          + `"display_name" varchar(255) NOT NULL, `
          + `"kind" varchar(16) NOT NULL CHECK (`
          + `"kind" IN ('REGION', 'LOCATION', 'VIRTUAL')), `
          + `"parent_scope_node_id" varchar(64), `
          + `"state" varchar(16) NOT NULL CHECK (`
          + `"state" IN ('ACTIVE', 'INACTIVE')), `
          + `PRIMARY KEY ("organization_id", "scope_node_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "parent_scope_node_id") `
          + `REFERENCES ${scopeNode} ("organization_id", "scope_node_id"), `
          + `CHECK ("parent_scope_node_id" IS NULL OR `
          + `"parent_scope_node_id" <> "scope_node_id"))`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_scope_parent_idx" ON ${scopeNode} (`
          + `"organization_id", "parent_scope_node_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE ${scopeAncestry} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"ancestor_scope_node_id" varchar(64) NOT NULL, `
          + `"descendant_scope_node_id" varchar(64) NOT NULL, `
          + `"depth" integer NOT NULL CHECK ("depth" >= 0), `
          + `PRIMARY KEY ("organization_id", "ancestor_scope_node_id", `
          + `"descendant_scope_node_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "ancestor_scope_node_id") `
          + `REFERENCES ${scopeNode} ("organization_id", "scope_node_id") `
          + `ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "descendant_scope_node_id") `
          + `REFERENCES ${scopeNode} ("organization_id", "scope_node_id") `
          + `ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_scope_ancestor_idx" ON ${scopeAncestry} (`
          + `"organization_id", "ancestor_scope_node_id", "depth")`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_scope_descendant_idx" ON ${scopeAncestry} (`
          + `"organization_id", "descendant_scope_node_id", "depth")`,
      );
      await queryRunner.query(
        `CREATE TABLE ${membership} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"membership_id" varchar(64) NOT NULL, `
          + `"principal_id" varchar(64) NOT NULL, `
          + `"roles" text NOT NULL, `
          + `"state" varchar(16) NOT NULL CHECK (`
          + `"state" IN ('ACTIVE', 'INACTIVE')), `
          + `PRIMARY KEY ("organization_id", "membership_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE, `
          + `FOREIGN KEY ("principal_id") REFERENCES ${principal} (`
          + `"principal_id") ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_membership_principal_idx" ON ${membership} (`
          + `"organization_id", "principal_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE ${membershipScopeAssignment} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"membership_id" varchar(64) NOT NULL, `
          + `"scope_node_id" varchar(64) NOT NULL, `
          + `PRIMARY KEY ("organization_id", "membership_id", `
          + `"scope_node_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "membership_id") `
          + `REFERENCES ${membership} ("organization_id", "membership_id") `
          + `ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "scope_node_id") `
          + `REFERENCES ${scopeNode} ("organization_id", "scope_node_id") `
          + `ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_membership_scope_idx" `
          + `ON ${membershipScopeAssignment} (`
          + `"organization_id", "scope_node_id", "membership_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE ${resource} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"resource_id" varchar(64) NOT NULL, `
          + `"primary_scope_node_id" varchar(64) NOT NULL, `
          + `"display_name" varchar(255) NOT NULL, `
          + `"capacity_state" varchar(16) NOT NULL, `
          + `"capacity_value" decimal(${safeIntegerDecimalPrecision}, `
          + `${safeIntegerDecimalScale}), `
          + `"state" varchar(16) NOT NULL CHECK (`
          + `"state" IN ('ACTIVE', 'INACTIVE')), `
          + `PRIMARY KEY ("organization_id", "resource_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "primary_scope_node_id") `
          + `REFERENCES ${scopeNode} ("organization_id", "scope_node_id"), `
          + `CONSTRAINT "${resourceCapacityCheckName}" CHECK (`
          + `${resourceCapacityCheckExpression(namespace)}))`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_resource_primary_scope_idx" ON ${resource} (`
          + `"organization_id", "primary_scope_node_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE ${resourceScopeAssignment} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"resource_id" varchar(64) NOT NULL, `
          + `"scope_node_id" varchar(64) NOT NULL, `
          + `PRIMARY KEY ("organization_id", "resource_id", "scope_node_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "resource_id") `
          + `REFERENCES ${resource} ("organization_id", "resource_id") `
          + `ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "scope_node_id") `
          + `REFERENCES ${scopeNode} ("organization_id", "scope_node_id") `
          + `ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_resource_scope_idx" ON ${resourceScopeAssignment} (`
          + `"organization_id", "scope_node_id", "resource_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE ${resourcePool} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"resource_pool_id" varchar(64) NOT NULL, `
          + `"display_name" varchar(255) NOT NULL, `
          + `"state" varchar(16) NOT NULL CHECK (`
          + `"state" IN ('ACTIVE', 'INACTIVE')), `
          + `PRIMARY KEY ("organization_id", "resource_pool_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${resourcePoolMembership} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"resource_pool_id" varchar(64) NOT NULL, `
          + `"resource_id" varchar(64) NOT NULL, `
          + `PRIMARY KEY ("organization_id", "resource_pool_id", `
          + `"resource_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "resource_pool_id") `
          + `REFERENCES ${resourcePool} (`
          + `"organization_id", "resource_pool_id") ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "resource_id") `
          + `REFERENCES ${resource} ("organization_id", "resource_id") `
          + `ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_pool_resource_idx" ON ${resourcePoolMembership} (`
          + `"organization_id", "resource_id", "resource_pool_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE ${service} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"service_id" varchar(64) NOT NULL, `
          + `"display_name" varchar(255) NOT NULL, `
          + `"state" varchar(16) NOT NULL CHECK (`
          + `"state" IN ('ACTIVE', 'INACTIVE')), `
          + `PRIMARY KEY ("organization_id", "service_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE)`,
      );
      await queryRunner.query(
        `CREATE TABLE ${serviceOffering} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"service_offering_id" varchar(64) NOT NULL, `
          + `"service_id" varchar(64) NOT NULL, `
          + `"scope_node_id" varchar(64) NOT NULL, `
          + `"display_name" varchar(255) NOT NULL, `
          + `"inventory_mode" varchar(32) NOT NULL CHECK (`
          + `"inventory_mode" IN ('ON_DEMAND', 'FIXED_OCCURRENCE')), `
          + `"state" varchar(16) NOT NULL CHECK (`
          + `"state" IN ('ACTIVE', 'INACTIVE')), `
          + `PRIMARY KEY ("organization_id", "service_offering_id"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE, `
          + `FOREIGN KEY ("organization_id", "service_id") `
          + `REFERENCES ${service} ("organization_id", "service_id"), `
          + `FOREIGN KEY ("organization_id", "scope_node_id") `
          + `REFERENCES ${scopeNode} ("organization_id", "scope_node_id"))`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_offering_service_idx" ON ${serviceOffering} (`
          + `"organization_id", "service_id")`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_offering_scope_idx" ON ${serviceOffering} (`
          + `"organization_id", "scope_node_id")`,
      );
      await queryRunner.query(
        `CREATE TABLE ${policyAssignment} (`
          + `"organization_id" varchar(64) NOT NULL, `
          + `"owner_kind" varchar(32) NOT NULL CHECK (`
          + `"owner_kind" IN (`
          + `'ORGANIZATION', 'SCOPE', 'RESOURCE', 'OFFERING')), `
          + `"owner_id" varchar(64) NOT NULL, `
          + `"policy_key" varchar(128) NOT NULL, `
          + `"state" varchar(16) NOT NULL, `
          + `"value" text, `
          + `PRIMARY KEY ("organization_id", "owner_kind", "owner_id", `
          + `"policy_key"), `
          + `FOREIGN KEY ("organization_id") REFERENCES ${organization} (`
          + `"organization_id") ON DELETE CASCADE, `
          + `CHECK (("state" = 'VALUE' AND "value" IS NOT NULL) OR (`
          + `"state" IN ('INHERIT', 'DISABLED', 'UNLIMITED') `
          + `AND "value" IS NULL)))`,
      );
      await queryRunner.query(
        `CREATE INDEX "rb_policy_owner_idx" ON ${policyAssignment} (`
          + `"organization_id", "owner_kind", "owner_id")`,
      );
      const constraintRenames = [
        [principalSystemRole, "principal_system_role_principal_id_fkey", "fk_system_role_principal"],
        [scopeNode, "scope_node_organization_id_fkey", "fk_scope_org"],
        [scopeNode, "scope_node_organization_id_parent_scope_node_id_fkey", "fk_scope_parent"],
        [scopeAncestry, "scope_ancestry_organization_id_fkey", "fk_ancestry_org"],
        [scopeAncestry, "scope_ancestry_organization_id_ancestor_scope_node_id_fkey", "fk_ancestry_ancestor"],
        [scopeAncestry, "scope_ancestry_organization_id_descendant_scope_node_id_fkey", "fk_ancestry_descendant"],
        [membership, "membership_organization_id_fkey", "fk_membership_org"],
        [membership, "membership_principal_id_fkey", "fk_membership_principal"],
        [membershipScopeAssignment, "membership_scope_assignment_organization_id_fkey", "fk_member_scope_org"],
        [membershipScopeAssignment, "membership_scope_assignment_organization_id_membership_id_fkey", "fk_member_scope_member"],
        [membershipScopeAssignment, "membership_scope_assignment_organization_id_scope_node_id_fkey", "fk_member_scope_scope"],
        [resource, "resource_organization_id_fkey", "fk_resource_org"],
        [resource, "resource_organization_id_primary_scope_node_id_fkey", "fk_resource_scope"],
        [resourceScopeAssignment, "resource_scope_assignment_organization_id_fkey", "fk_resource_scope_org"],
        [resourceScopeAssignment, "resource_scope_assignment_organization_id_resource_id_fkey", "fk_resource_scope_resource"],
        [resourceScopeAssignment, "resource_scope_assignment_organization_id_scope_node_id_fkey", "fk_resource_scope_scope"],
        [resourcePool, "resource_pool_organization_id_fkey", "fk_pool_org"],
        [resourcePoolMembership, "resource_pool_membership_organization_id_fkey", "fk_pool_member_org"],
        [resourcePoolMembership, "resource_pool_membership_organization_id_resource_pool_id_fkey", "fk_pool_member_pool"],
        [resourcePoolMembership, "resource_pool_membership_organization_id_resource_id_fkey", "fk_pool_member_resource"],
        [service, "service_organization_id_fkey", "fk_service_org"],
        [serviceOffering, "service_offering_organization_id_fkey", "fk_offering_org"],
        [serviceOffering, "service_offering_organization_id_service_id_fkey", "fk_offering_service"],
        [serviceOffering, "service_offering_organization_id_scope_node_id_fkey", "fk_offering_scope"],
        [policyAssignment, "policy_assignment_organization_id_fkey", "fk_policy_org"],
        [organization, "organization_state_check", "ck_org_state"],
        [principal, "principal_kind_check", "ck_principal_kind"],
        [principalSystemRole, "principal_system_role_role_check", "ck_system_role"],
        [scopeNode, "scope_node_kind_check", "ck_scope_kind"],
        [scopeNode, "scope_node_state_check", "ck_scope_state"],
        [scopeNode, "scope_node_check", "ck_scope_parent"],
        [scopeAncestry, "scope_ancestry_depth_check", "ck_ancestry_depth"],
        [membership, "membership_state_check", "ck_membership_state"],
        [resource, "resource_state_check", "ck_resource_state"],
        [resourcePool, "resource_pool_state_check", "ck_pool_state"],
        [service, "service_state_check", "ck_service_state"],
        [serviceOffering, "service_offering_inventory_mode_check", "ck_offering_inventory"],
        [serviceOffering, "service_offering_state_check", "ck_offering_state"],
        [policyAssignment, "policy_assignment_owner_kind_check", "ck_policy_owner"],
        [policyAssignment, "policy_assignment_check", "ck_policy_value"],
      ] as const;
      for (const [tableName, previousName, token] of constraintRenames) {
        await queryRunner.query(
          `ALTER TABLE ${tableName} RENAME CONSTRAINT "${previousName}" `
            + `TO "${tenancySchemaObjectName(namespace, token)}"`,
        );
      }
      const indexRenames = [
        ["rb_scope_parent_idx", "ix_scope_parent"],
        ["rb_scope_ancestor_idx", "ix_ancestry_ancestor"],
        ["rb_scope_descendant_idx", "ix_ancestry_descendant"],
        ["rb_membership_principal_idx", "ix_membership_principal"],
        ["rb_membership_scope_idx", "ix_membership_scope"],
        ["rb_resource_primary_scope_idx", "ix_resource_primary_scope"],
        ["rb_resource_scope_idx", "ix_resource_scope"],
        ["rb_pool_resource_idx", "ix_pool_resource"],
        ["rb_offering_service_idx", "ix_offering_service"],
        ["rb_offering_scope_idx", "ix_offering_scope"],
        ["rb_policy_owner_idx", "ix_policy_owner"],
      ] as const;
      for (const [previousName, token] of indexRenames) {
        await queryRunner.query(
          `ALTER INDEX "${namespace.schema}"."${previousName}" `
            + `RENAME TO "${tenancySchemaObjectName(namespace, token)}"`,
        );
      }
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
