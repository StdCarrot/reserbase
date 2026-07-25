import type { PolicyOwnerKind } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import {
  enumCheckExpression,
  policyValueCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export type PolicyAssignmentState =
  | "INHERIT"
  | "VALUE"
  | "DISABLED"
  | "UNLIMITED";

export type PolicyAssignmentRecord = Readonly<{
  organizationId: string;
  ownerKind: PolicyOwnerKind;
  ownerId: string;
  policyKey: string;
  state: PolicyAssignmentState;
  value: string | null;
}>;

export const policyAssignmentEntityName = "ReserbasePolicyAssignment";
export const policyAssignmentBaseTableName = "policy_assignment";

export function createPolicyAssignmentEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<PolicyAssignmentRecord>({
    name: policyAssignmentEntityName,
    tableName: namespaceTableName(namespace, policyAssignmentBaseTableName),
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
      ownerKind: {
        name: "owner_kind",
        type: String,
        length: 32,
        primary: true,
      },
      ownerId: {
        name: "owner_id",
        type: String,
        length: 64,
        primary: true,
      },
      policyKey: {
        name: "policy_key",
        type: String,
        length: 128,
        primary: true,
      },
      state: {
        type: String,
        length: 16,
      },
      value: {
        type: "text",
        nullable: true,
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_policy_org"),
      target: organizationEntityName,
      columnNames: ["organizationId"],
      referencedColumnNames: ["organizationId"],
      onDelete: "CASCADE",
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_policy_owner"),
      columns: ["organizationId", "ownerKind", "ownerId"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_policy_owner"),
        expression: enumCheckExpression(
          namespace,
          "owner_kind",
          ["ORGANIZATION", "SCOPE", "RESOURCE", "OFFERING"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_policy_value"),
        expression: policyValueCheckExpression(namespace),
      },
    ],
  });
}
