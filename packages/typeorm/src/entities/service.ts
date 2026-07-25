import type { Service } from "@reserbase/core";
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

export const serviceEntityName = "ReserbaseService";
export const serviceBaseTableName = "service";

export function createServiceEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<Service>({
    name: serviceEntityName,
    tableName: namespaceTableName(namespace, serviceBaseTableName),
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
      serviceId: {
        name: "service_id",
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
      name: tenancySchemaObjectName(namespace, "fk_service_org"),
      target: organizationEntityName,
      columnNames: ["organizationId"],
      referencedColumnNames: ["organizationId"],
      onDelete: "CASCADE",
    }],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_service_state"),
      expression: enumCheckExpression(
        namespace,
        "state",
        ["ACTIVE", "INACTIVE"],
      ),
    }],
  });
}
