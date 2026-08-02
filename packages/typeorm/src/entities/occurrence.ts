import type {
  OccurrenceCapacityState,
  OccurrenceState,
} from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { scopeNodeEntityName } from "./scope-node.js";
import { serviceOfferingEntityName } from "./service-offering.js";
import {
  enumCheckExpression,
  maximumSafeIntegerSql,
  nonnegativeSafeIntegerDecimalTransformer,
  quotedColumn,
  safeIntegerDecimalTransformer,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type OccurrenceRecord = Readonly<{
  organizationId: string;
  occurrenceId: string;
  serviceOfferingId: string;
  scopeNodeId: string;
  startAt: Date;
  endAt: Date;
  timeZone: string;
  state: OccurrenceState;
  capacityState: OccurrenceCapacityState;
  capacity: number | null;
  reservedQuantity: number | null;
}>;

export const occurrenceEntityName = "ReserbaseOccurrence";
export const occurrenceBaseTableName = "occurrence";

function integerCheckExpression(
  namespace: DatabaseNamespace,
  columnName: string,
  minimum: 0 | 1,
) {
  const column = quotedColumn(namespace, columnName);
  if (namespace.dialect === "sqlite") {
    return `typeof(${column}) = 'integer' AND ${column} >= ${minimum} `
      + `AND ${column} <= ${maximumSafeIntegerSql}`;
  }
  const integralValue = namespace.dialect === "postgres"
    ? `${column} = trunc(${column})`
    : `${column} = FLOOR(${column})`;
  return `${integralValue} AND ${column} BETWEEN ${minimum} `
    + `AND ${maximumSafeIntegerSql}`;
}

export function createOccurrenceEntity(namespace: DatabaseNamespace) {
  const capacity = quotedColumn(namespace, "capacity");
  const reserved = quotedColumn(namespace, "reserved_quantity");
  const capacityState = quotedColumn(namespace, "capacity_state");
  return new EntitySchema<OccurrenceRecord>({
    name: occurrenceEntityName,
    tableName: namespaceTableName(namespace, occurrenceBaseTableName),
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
      occurrenceId: {
        name: "occurrence_id",
        type: String,
        length: 64,
        primary: true,
      },
      serviceOfferingId: {
        name: "service_offering_id",
        type: String,
        length: 64,
      },
      scopeNodeId: { name: "scope_node_id", type: String, length: 64 },
      startAt: { name: "start_at", ...timestampColumnOptions(namespace) },
      endAt: { name: "end_at", ...timestampColumnOptions(namespace) },
      timeZone: { name: "time_zone", type: String, length: 255 },
      state: { type: String, length: 16 },
      capacityState: {
        name: "capacity_state",
        type: String,
        length: 16,
      },
      capacity: {
        type: "decimal",
        precision: 46,
        scale: 30,
        nullable: true,
        transformer: safeIntegerDecimalTransformer,
      },
      reservedQuantity: {
        name: "reserved_quantity",
        type: "decimal",
        precision: 46,
        scale: 30,
        nullable: true,
        transformer: nonnegativeSafeIntegerDecimalTransformer,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_occurrence_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_occurrence_offering"),
        target: serviceOfferingEntityName,
        columnNames: ["organizationId", "serviceOfferingId"],
        referencedColumnNames: ["organizationId", "serviceOfferingId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_occurrence_scope"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "scopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
      },
    ],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_occurrence_state"),
        expression: enumCheckExpression(
          namespace,
          "state",
          ["PUBLISHED", "CLOSED"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_occurrence_capacity_state"),
        expression: enumCheckExpression(
          namespace,
          "capacity_state",
          ["FINITE", "UNLIMITED"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_occurrence_range"),
        expression: `${quotedColumn(namespace, "start_at")} < `
          + quotedColumn(namespace, "end_at"),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_occurrence_capacity"),
        expression: `((${capacityState} = 'FINITE' AND `
          + `${capacity} IS NOT NULL AND `
          + `${integerCheckExpression(namespace, "capacity", 1)} AND `
          + `${reserved} IS NOT NULL AND `
          + `${integerCheckExpression(namespace, "reserved_quantity", 0)} AND `
          + `${reserved} <= ${capacity}) OR (`
          + `${capacityState} = 'UNLIMITED' AND `
          + `${capacity} IS NULL AND ${reserved} IS NULL))`,
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_occurrence_offering_start"),
      columns: ["organizationId", "serviceOfferingId", "startAt"],
    }],
  });
}
