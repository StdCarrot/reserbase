import type { ScopeNode } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import {
  enumCheckExpression,
  nullableDifferentColumnCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export const scopeNodeEntityName = "ReserbaseScopeNode";
export const scopeNodeBaseTableName = "scope_node";

export function createScopeNodeEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ScopeNode>({
    name: scopeNodeEntityName,
    tableName: namespaceTableName(namespace, scopeNodeBaseTableName),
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
      scopeNodeId: {
        name: "scope_node_id",
        type: String,
        length: 64,
        primary: true,
      },
      displayName: {
        name: "display_name",
        type: String,
        length: 255,
      },
      kind: {
        type: String,
        length: 16,
      },
      parentScopeNodeId: {
        name: "parent_scope_node_id",
        type: String,
        length: 64,
        nullable: true,
      },
      state: {
        type: String,
        length: 16,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_scope_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_scope_parent"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "parentScopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_scope_parent"),
      columns: ["organizationId", "parentScopeNodeId"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_scope_kind"),
        expression: enumCheckExpression(
          namespace,
          "kind",
          ["REGION", "LOCATION", "VIRTUAL"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_scope_state"),
        expression: enumCheckExpression(
          namespace,
          "state",
          ["ACTIVE", "INACTIVE"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_scope_parent"),
        expression: nullableDifferentColumnCheckExpression(
          namespace,
          "parent_scope_node_id",
          "scope_node_id",
        ),
      },
    ],
  });
}
