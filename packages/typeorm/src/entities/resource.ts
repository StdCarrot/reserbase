import type { ResourceState } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { scopeNodeEntityName } from "./scope-node.js";
import {
  enumCheckExpression,
  resourceCapacityCheckExpression,
  safeIntegerDecimalPrecision,
  safeIntegerDecimalScale,
  safeIntegerDecimalTransformer,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export type ResourceRecord = Readonly<{
  organizationId: string;
  resourceId: string;
  primaryScopeNodeId: string;
  displayName: string;
  capacityState: "VALUE" | "UNLIMITED";
  capacityValue: number | null;
  state: ResourceState;
}>;

export const resourceEntityName = "ReserbaseResource";
export const resourceBaseTableName = "resource";

export function createResourceEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ResourceRecord>({
    name: resourceEntityName,
    tableName: namespaceTableName(namespace, resourceBaseTableName),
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
      resourceId: {
        name: "resource_id",
        type: String,
        length: 64,
        primary: true,
      },
      primaryScopeNodeId: {
        name: "primary_scope_node_id",
        type: String,
        length: 64,
      },
      displayName: {
        name: "display_name",
        type: String,
        length: 255,
      },
      capacityState: {
        name: "capacity_state",
        type: String,
        length: 16,
      },
      capacityValue: {
        name: "capacity_value",
        type: "decimal",
        precision: safeIntegerDecimalPrecision,
        scale: safeIntegerDecimalScale,
        nullable: true,
        transformer: safeIntegerDecimalTransformer,
      },
      state: {
        type: String,
        length: 16,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_resource_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_resource_scope"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "primaryScopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_resource_primary_scope"),
      columns: ["organizationId", "primaryScopeNodeId"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_resource_capacity"),
        expression: resourceCapacityCheckExpression(namespace),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_resource_state"),
        expression: enumCheckExpression(
          namespace,
          "state",
          ["ACTIVE", "INACTIVE"],
        ),
      },
    ],
  });
}
