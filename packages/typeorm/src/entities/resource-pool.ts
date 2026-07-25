import type { ResourcePool } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export const resourcePoolEntityName = "ReserbaseResourcePool";
export const resourcePoolBaseTableName = "resource_pool";

export function createResourcePoolEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ResourcePool>({
    name: resourcePoolEntityName,
    tableName: namespaceTableName(namespace, resourcePoolBaseTableName),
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
      displayName: {
        name: "display_name",
        type: String,
        length: 255,
      },
      state: {
        type: String,
        length: 16,
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_pool_org"),
      target: organizationEntityName,
      columnNames: ["organizationId"],
      referencedColumnNames: ["organizationId"],
      onDelete: "CASCADE",
    }],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_pool_state"),
      expression: enumCheckExpression(
        namespace,
        "state",
        ["ACTIVE", "INACTIVE"],
      ),
    }],
  });
}
