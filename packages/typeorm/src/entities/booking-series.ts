import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import { scopeNodeEntityName } from "./scope-node.js";
import { serviceOfferingEntityName } from "./service-offering.js";
import {
  maximumSafeIntegerSql,
  quotedColumn,
  safeIntegerDecimalTransformer,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type BookingSeriesRecord = Readonly<{
  organizationId: string;
  bookingSeriesId: string;
  serviceOfferingId: string;
  scopeNodeId: string;
  createdByPrincipalId: string;
  firstRecurrenceId: string;
  lastRecurrenceId: string;
  firstLocalDate: string;
  localStartTime: string;
  durationMinutes: number;
  timeZone: string;
  recurrenceRule: string;
  limitsSnapshot: string;
  exclusions: string;
  createdAt: Date;
  updatedAt: Date;
}>;

export const bookingSeriesEntityName = "ReserbaseBookingSeries";
export const bookingSeriesBaseTableName = "booking_series";

function positiveIntegerCheckExpression(
  namespace: DatabaseNamespace,
  columnName: string,
) {
  const column = quotedColumn(namespace, columnName);
  if (namespace.dialect === "sqlite") {
    return `typeof(${column}) = 'integer' AND ${column} >= 1 `
      + `AND ${column} <= ${maximumSafeIntegerSql}`;
  }
  const integralValue = namespace.dialect === "postgres"
    ? `${column} = trunc(${column})`
    : `${column} = FLOOR(${column})`;
  return `${integralValue} AND ${column} BETWEEN 1 `
    + `AND ${maximumSafeIntegerSql}`;
}

export function createBookingSeriesEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<BookingSeriesRecord>({
    name: bookingSeriesEntityName,
    tableName: namespaceTableName(namespace, bookingSeriesBaseTableName),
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
      bookingSeriesId: {
        name: "booking_series_id",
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
      createdByPrincipalId: {
        name: "created_by_principal_id",
        type: String,
        length: 64,
      },
      firstRecurrenceId: {
        name: "first_recurrence_id",
        type: String,
        length: 255,
      },
      lastRecurrenceId: {
        name: "last_recurrence_id",
        type: String,
        length: 255,
      },
      firstLocalDate: {
        name: "first_local_date",
        type: String,
        length: 10,
      },
      localStartTime: {
        name: "local_start_time",
        type: String,
        length: 5,
      },
      durationMinutes: {
        name: "duration_minutes",
        type: "decimal",
        precision: 46,
        scale: 30,
        transformer: safeIntegerDecimalTransformer,
      },
      timeZone: { name: "time_zone", type: String, length: 255 },
      recurrenceRule: { name: "recurrence_rule", type: "text" },
      limitsSnapshot: { name: "limits_snapshot", type: "text" },
      exclusions: { type: "text" },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_series_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_series_offering"),
        target: serviceOfferingEntityName,
        columnNames: ["organizationId", "serviceOfferingId"],
        referencedColumnNames: ["organizationId", "serviceOfferingId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_series_scope"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "scopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_series_creator"),
        target: principalEntityName,
        columnNames: ["createdByPrincipalId"],
        referencedColumnNames: ["principalId"],
      },
    ],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_series_duration"),
      expression: positiveIntegerCheckExpression(namespace, "duration_minutes"),
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_series_offering"),
      columns: ["organizationId", "serviceOfferingId", "bookingSeriesId"],
    }],
  });
}
