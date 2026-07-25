import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { scopeNodeEntityName } from "./scope-node.js";
import {
  nonnegativeCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export type ScopeAncestryRecord = Readonly<{
  organizationId: string;
  ancestorScopeNodeId: string;
  descendantScopeNodeId: string;
  depth: number;
}>;

export const scopeAncestryEntityName = "ReserbaseScopeAncestry";
export const scopeAncestryBaseTableName = "scope_ancestry";

export function createScopeAncestryEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ScopeAncestryRecord>({
    name: scopeAncestryEntityName,
    tableName: namespaceTableName(namespace, scopeAncestryBaseTableName),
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
      ancestorScopeNodeId: {
        name: "ancestor_scope_node_id",
        type: String,
        length: 64,
        primary: true,
      },
      descendantScopeNodeId: {
        name: "descendant_scope_node_id",
        type: String,
        length: 64,
        primary: true,
      },
      depth: {
        type: Number,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_ancestry_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_ancestry_ancestor"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "ancestorScopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_ancestry_descendant"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "descendantScopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
        onDelete: "CASCADE",
      },
    ],
    indices: [
      {
        name: tenancySchemaObjectName(namespace, "ix_ancestry_ancestor"),
        columns: ["organizationId", "ancestorScopeNodeId", "depth"],
      },
      {
        name: tenancySchemaObjectName(namespace, "ix_ancestry_descendant"),
        columns: ["organizationId", "descendantScopeNodeId", "depth"],
      },
    ],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_ancestry_depth"),
      expression: nonnegativeCheckExpression(namespace, "depth"),
    }],
  });
}
