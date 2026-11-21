import type { ResourceCapacityUnitBasis, ResourceRequirementTargetKind } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { resourcePoolEntityName } from "./resource-pool.js";
import { resourceEntityName } from "./resource.js";
import { serviceOfferingEntityName } from "./service-offering.js";
import {
  enumCheckExpression,
  maximumSafeIntegerSql,
  quotedColumn,
  safeIntegerDecimalTransformer,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export type ResourceRequirementRecord = Readonly<{
  organizationId: string;
  resourceRequirementId: string;
  serviceOfferingId: string;
  targetKind: ResourceRequirementTargetKind;
  targetResourceId: string | null;
  targetResourcePoolId: string | null;
  resourceCount: number;
  capacityUnitsPerResource: number;
  capacityUnitBasis: ResourceCapacityUnitBasis;
  customerSelectionAllowed: boolean;
  deferredPoolCapacity: number | null;
  state: "ACTIVE" | "RETIRED";
}>;

export const resourceRequirementEntityName = "ReserbaseResourceRequirement";
export const resourceRequirementBaseTableName = "resource_requirement";

function positiveIntegerCheck(
  namespace: DatabaseNamespace,
  columnName: string,
) {
  const column = quotedColumn(namespace, columnName);
  const integral = namespace.dialect === "postgres"
    ? `${column} = trunc(${column})`
    : namespace.dialect === "mysql"
      ? `${column} = FLOOR(${column})`
      : `typeof(${column}) = 'integer'`;
  return `${integral} AND ${column} BETWEEN 1 AND ${maximumSafeIntegerSql}`;
}

function targetCheck(namespace: DatabaseNamespace) {
  const kind = quotedColumn(namespace, "target_kind");
  const resource = quotedColumn(namespace, "target_resource_id");
  const pool = quotedColumn(namespace, "target_resource_pool_id");
  const count = quotedColumn(namespace, "resource_count");
  const deferred = quotedColumn(namespace, "deferred_pool_capacity");
  return `(${kind} = 'RESOURCE' AND ${resource} IS NOT NULL AND `
    + `${pool} IS NULL AND ${count} = 1 AND ${deferred} IS NULL) OR (`
    + `${kind} = 'RESOURCE_POOL' AND ${resource} IS NULL AND `
    + `${pool} IS NOT NULL AND ${deferred} IS NOT NULL)`;
}

export function createResourceRequirementEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ResourceRequirementRecord>({
    name: resourceRequirementEntityName,
    tableName: namespaceTableName(namespace, resourceRequirementBaseTableName),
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
      resourceRequirementId: {
        name: "resource_requirement_id",
        type: String,
        length: 64,
        primary: true,
      },
      serviceOfferingId: {
        name: "service_offering_id",
        type: String,
        length: 64,
      },
      targetKind: { name: "target_kind", type: String, length: 32 },
      targetResourceId: {
        name: "target_resource_id",
        type: String,
        length: 64,
        nullable: true,
      },
      targetResourcePoolId: {
        name: "target_resource_pool_id",
        type: String,
        length: 64,
        nullable: true,
      },
      resourceCount: {
        name: "resource_count",
        type: "decimal",
        precision: 46,
        scale: 30,
        transformer: safeIntegerDecimalTransformer,
      },
      capacityUnitsPerResource: {
        name: "capacity_units_per_resource",
        type: "decimal",
        precision: 46,
        scale: 30,
        transformer: safeIntegerDecimalTransformer,
      },
      capacityUnitBasis: {
        name: "capacity_unit_basis",
        type: String,
        length: 16,
        default: "PER_BOOKING",
      },
      customerSelectionAllowed: {
        name: "customer_selection_allowed",
        type: Boolean,
      },
      deferredPoolCapacity: {
        name: "deferred_pool_capacity",
        type: "decimal",
        precision: 46,
        scale: 30,
        nullable: true,
        transformer: safeIntegerDecimalTransformer,
      },
      state: { type: String, length: 16 },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_requirement_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_requirement_offering"),
        target: serviceOfferingEntityName,
        columnNames: ["organizationId", "serviceOfferingId"],
        referencedColumnNames: ["organizationId", "serviceOfferingId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_requirement_resource"),
        target: resourceEntityName,
        columnNames: ["organizationId", "targetResourceId"],
        referencedColumnNames: ["organizationId", "resourceId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_requirement_pool"),
        target: resourcePoolEntityName,
        columnNames: ["organizationId", "targetResourcePoolId"],
        referencedColumnNames: ["organizationId", "resourcePoolId"],
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_requirement_offering"),
      columns: ["organizationId", "serviceOfferingId", "resourceRequirementId"],
    }],
    checks: [
      // Migration 22 leaves PostgreSQL to name its inline column check.
      ...(namespace.dialect === "postgres" ? [{
        name: "resource_requirement_capacity_unit_basis_check",
        expression: enumCheckExpression(
          namespace,
          "capacity_unit_basis",
          ["PER_BOOKING", "PER_PARTICIPANT"],
        ),
      }] : []),
      {
        name: tenancySchemaObjectName(namespace, "ck_requirement_target_kind"),
        expression: enumCheckExpression(
          namespace,
          "target_kind",
          ["RESOURCE", "RESOURCE_POOL"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_requirement_count"),
        expression: positiveIntegerCheck(namespace, "resource_count"),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_requirement_units"),
        expression: positiveIntegerCheck(
          namespace,
          "capacity_units_per_resource",
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_requirement_deferred"),
        expression: `${quotedColumn(namespace, "deferred_pool_capacity")} IS NULL OR (`
          + positiveIntegerCheck(namespace, "deferred_pool_capacity")
          + `)`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_requirement_target"),
        expression: targetCheck(namespace),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_requirement_state"),
        expression: enumCheckExpression(
          namespace,
          "state",
          ["ACTIVE", "RETIRED"],
        ),
      },
    ],
  });
}
