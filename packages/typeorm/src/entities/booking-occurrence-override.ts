import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import {
  bookingSeriesEntityName,
} from "./booking-series.js";
import { organizationEntityName } from "./organization.js";
import {
  enumCheckExpression,
  quotedColumn,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type BookingOccurrenceOverrideKind = "EXCLUSION" | "REPLACEMENT";

export type BookingOccurrenceOverrideRecord = Readonly<{
  organizationId: string;
  overrideId: string;
  bookingSeriesId: string;
  recurrenceId: string;
  kind: BookingOccurrenceOverrideKind;
  replacementStartAt: Date | null;
  replacementEndAt: Date | null;
  createdAt: Date;
}>;

export const bookingOccurrenceOverrideEntityName =
  "ReserbaseBookingOccurrenceOverride";
export const bookingOccurrenceOverrideBaseTableName =
  "booking_occurrence_override";

export function createBookingOccurrenceOverrideEntity(
  namespace: DatabaseNamespace,
) {
  const kind = quotedColumn(namespace, "kind");
  const start = quotedColumn(namespace, "replacement_start_at");
  const end = quotedColumn(namespace, "replacement_end_at");
  return new EntitySchema<BookingOccurrenceOverrideRecord>({
    name: bookingOccurrenceOverrideEntityName,
    tableName: namespaceTableName(
      namespace,
      bookingOccurrenceOverrideBaseTableName,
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
      overrideId: {
        name: "override_id",
        type: String,
        length: 64,
        primary: true,
      },
      bookingSeriesId: {
        name: "booking_series_id",
        type: String,
        length: 64,
      },
      recurrenceId: {
        name: "recurrence_id",
        type: String,
        length: 255,
      },
      kind: { type: String, length: 16 },
      replacementStartAt: {
        name: "replacement_start_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      replacementEndAt: {
        name: "replacement_end_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_series_override_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_series_override_series"),
        target: bookingSeriesEntityName,
        columnNames: ["organizationId", "bookingSeriesId"],
        referencedColumnNames: ["organizationId", "bookingSeriesId"],
        onDelete: "CASCADE",
      },
    ],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_series_override_kind"),
        expression: enumCheckExpression(
          namespace,
          "kind",
          ["EXCLUSION", "REPLACEMENT"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_series_override_value"),
        expression: `((${kind} = 'EXCLUSION' AND ${start} IS NULL AND `
          + `${end} IS NULL) OR (${kind} = 'REPLACEMENT' AND `
          + `${start} IS NOT NULL AND ${end} IS NOT NULL AND ${start} < ${end}))`,
      },
    ],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "uq_series_override_recurrence"),
      columns: ["organizationId", "bookingSeriesId", "recurrenceId"],
    }],
  });
}
