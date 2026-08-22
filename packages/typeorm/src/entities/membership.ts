import type { OrganizationMembership } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export const membershipEntityName = "ReserbaseMembership";
export const membershipBaseTableName = "membership";

export function createMembershipEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<OrganizationMembership>({
    name: membershipEntityName,
    tableName: namespaceTableName(namespace, membershipBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      organizationId: {
        name: "organization_id",
        type: String,
        length: 64,
        primary: true,
      },
      membershipId: {
        name: "membership_id",
        type: String,
        length: 64,
        primary: true,
      },
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
      },
      roles: {
        type: "simple-json",
      },
      permissionIds: {
        name: "permission_ids",
        type: "simple-json",
      },
      state: {
        type: String,
        length: 16,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_membership_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_membership_principal"),
        target: principalEntityName,
        columnNames: ["principalId"],
        referencedColumnNames: ["principalId"],
        onDelete: "CASCADE",
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_membership_principal"),
      columns: ["organizationId", "principalId"],
    }],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_membership_state"),
      expression: enumCheckExpression(
        namespace,
        "state",
        ["ACTIVE", "INACTIVE"],
      ),
    }],
  });
}
