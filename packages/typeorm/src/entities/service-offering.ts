import type { ServiceOffering } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { scopeNodeEntityName } from "./scope-node.js";
import { serviceEntityName } from "./service.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export const serviceOfferingEntityName = "ReserbaseServiceOffering";
export const serviceOfferingBaseTableName = "service_offering";

export function createServiceOfferingEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ServiceOffering>({
    name: serviceOfferingEntityName,
    tableName: namespaceTableName(namespace, serviceOfferingBaseTableName),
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
      serviceOfferingId: {
        name: "service_offering_id",
        type: String,
        length: 64,
        primary: true,
      },
      serviceId: {
        name: "service_id",
        type: String,
        length: 64,
      },
      scopeNodeId: {
        name: "scope_node_id",
        type: String,
        length: 64,
      },
      displayName: {
        name: "display_name",
        type: String,
        length: 255,
      },
      inventoryMode: {
        name: "inventory_mode",
        type: String,
        length: 32,
      },
      state: {
        type: String,
        length: 16,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_offering_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_offering_service"),
        target: serviceEntityName,
        columnNames: ["organizationId", "serviceId"],
        referencedColumnNames: ["organizationId", "serviceId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_offering_scope"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "scopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
      },
    ],
    indices: [
      {
        name: tenancySchemaObjectName(namespace, "ix_offering_service"),
        columns: ["organizationId", "serviceId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "ix_offering_scope"),
        columns: ["organizationId", "scopeNodeId"],
      },
    ],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_offering_inventory"),
        expression: enumCheckExpression(
          namespace,
          "inventory_mode",
          ["ON_DEMAND", "FIXED_OCCURRENCE"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_offering_state"),
        expression: enumCheckExpression(
          namespace,
          "state",
          ["ACTIVE", "INACTIVE"],
        ),
      },
    ],
  });
}
