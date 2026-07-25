import type { ResourceScopeAssignment } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { resourceEntityName } from "./resource.js";
import { scopeNodeEntityName } from "./scope-node.js";
import { tenancySchemaObjectName } from "./tenancy-schema.js";

export const resourceScopeAssignmentEntityName =
  "ReserbaseResourceScopeAssignment";
export const resourceScopeAssignmentBaseTableName = "resource_scope_assignment";

export function createResourceScopeAssignmentEntity(
  namespace: DatabaseNamespace,
) {
  return new EntitySchema<ResourceScopeAssignment>({
    name: resourceScopeAssignmentEntityName,
    tableName: namespaceTableName(
      namespace,
      resourceScopeAssignmentBaseTableName,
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
      resourceId: {
        name: "resource_id",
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
        name: tenancySchemaObjectName(namespace, "fk_resource_scope_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_resource_scope_resource"),
        target: resourceEntityName,
        columnNames: ["organizationId", "resourceId"],
        referencedColumnNames: ["organizationId", "resourceId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_resource_scope_scope"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "scopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
        onDelete: "CASCADE",
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_resource_scope"),
      columns: ["organizationId", "scopeNodeId", "resourceId"],
    }],
  });
}
