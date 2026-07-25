import type { ResourcePoolMembership } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { resourcePoolEntityName } from "./resource-pool.js";
import { resourceEntityName } from "./resource.js";
import { tenancySchemaObjectName } from "./tenancy-schema.js";

export const resourcePoolMembershipEntityName =
  "ReserbaseResourcePoolMembership";
export const resourcePoolMembershipBaseTableName = "resource_pool_membership";

export function createResourcePoolMembershipEntity(
  namespace: DatabaseNamespace,
) {
  return new EntitySchema<ResourcePoolMembership>({
    name: resourcePoolMembershipEntityName,
    tableName: namespaceTableName(
      namespace,
      resourcePoolMembershipBaseTableName,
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
      resourcePoolId: {
        name: "resource_pool_id",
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
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_pool_member_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_pool_member_pool"),
        target: resourcePoolEntityName,
        columnNames: ["organizationId", "resourcePoolId"],
        referencedColumnNames: ["organizationId", "resourcePoolId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_pool_member_resource"),
        target: resourceEntityName,
        columnNames: ["organizationId", "resourceId"],
        referencedColumnNames: ["organizationId", "resourceId"],
        onDelete: "CASCADE",
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_pool_resource"),
      columns: ["organizationId", "resourceId", "resourcePoolId"],
    }],
  });
}
