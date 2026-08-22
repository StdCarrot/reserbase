import type {
  JsonCompatibleValue,
  ServiceOfferingState,
  ServiceOfferingVisibility,
} from "@reserbase/core";
import { EntitySchema, type ValueTransformer } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import { scopeNodeEntityName } from "./scope-node.js";
import { serviceEntityName } from "./service.js";
import {
  enumCheckExpression,
  catalogOwnershipCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export const serviceOfferingEntityName = "ReserbaseServiceOffering";
export const serviceOfferingBaseTableName = "service_offering";

const priceDefinitionTransformer: ValueTransformer = Object.freeze({
  to(value: JsonCompatibleValue) {
    return JSON.stringify(value);
  },
  from(value: unknown) {
    if (typeof value !== "string") {
      throw new TypeError("Persisted price definition must be JSON text.");
    }
    return JSON.parse(value) as JsonCompatibleValue;
  },
});

export type ServiceOfferingRecord = Readonly<{
  organizationId: string;
  serviceOfferingId: string;
  serviceId: string;
  scopeNodeId: string;
  displayName: string;
  inventoryMode: "ON_DEMAND" | "FIXED_OCCURRENCE";
  ownerKind: "ORGANIZATION" | "PRINCIPAL";
  ownerPrincipalId: string | null;
  visibility: ServiceOfferingVisibility;
  priceDefinition: JsonCompatibleValue;
  state: ServiceOfferingState;
}>;

export function createServiceOfferingEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ServiceOfferingRecord>({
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
      ownerKind: {
        name: "owner_kind",
        type: String,
        length: 16,
      },
      ownerPrincipalId: {
        name: "owner_principal_id",
        type: String,
        length: 64,
        nullable: true,
      },
      visibility: {
        type: String,
        length: 16,
      },
      priceDefinition: {
        name: "price_definition",
        type: namespace.dialect === "mysql" ? "longtext" : "text",
        transformer: priceDefinitionTransformer,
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
      {
        name: tenancySchemaObjectName(namespace, "fk_offering_owner_principal"),
        target: principalEntityName,
        columnNames: ["ownerPrincipalId"],
        referencedColumnNames: ["principalId"],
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
      {
        name: tenancySchemaObjectName(namespace, "ck_offering_owner"),
        expression: catalogOwnershipCheckExpression(namespace),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_offering_visibility"),
        expression: enumCheckExpression(
          namespace,
          "visibility",
          ["PUBLIC", "ORGANIZATION", "INVITE_ONLY"],
        ),
      },
    ],
  });
}
