import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { membershipEntityName } from "./membership.js";
import { organizationEntityName } from "./organization.js";
import { scopeNodeEntityName } from "./scope-node.js";
import { tenancySchemaObjectName } from "./tenancy-schema.js";

export type MembershipScopeAssignmentRecord = Readonly<{
  organizationId: string;
  membershipId: string;
  scopeNodeId: string;
}>;

export const membershipScopeAssignmentEntityName =
  "ReserbaseMembershipScopeAssignment";
export const membershipScopeAssignmentBaseTableName =
  "membership_scope_assignment";

export function createMembershipScopeAssignmentEntity(
  namespace: DatabaseNamespace,
) {
  return new EntitySchema<MembershipScopeAssignmentRecord>({
    name: membershipScopeAssignmentEntityName,
    tableName: namespaceTableName(
      namespace,
      membershipScopeAssignmentBaseTableName,
    ),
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
      scopeNodeId: {
        name: "scope_node_id",
        type: String,
        length: 64,
        primary: true,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_member_scope_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_member_scope_member"),
        target: membershipEntityName,
        columnNames: ["organizationId", "membershipId"],
        referencedColumnNames: ["organizationId", "membershipId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_member_scope_scope"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "scopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
        onDelete: "CASCADE",
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_membership_scope"),
      columns: ["organizationId", "scopeNodeId", "membershipId"],
    }],
  });
}
