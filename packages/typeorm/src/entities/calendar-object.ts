import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import {
  maximumSafeIntegerSql,
  nonnegativeSafeIntegerDecimalTransformer,
  quotedColumn,
  safeIntegerDecimalPrecision,
  safeIntegerDecimalScale,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type CalendarObjectRecord = Readonly<{
  bookingId: string;
  content: string;
  etag: string;
  href: string;
  organizationId: string;
  principalId: string;
  sequence: number;
  uid: string;
  updatedAt: Date;
}>;

export const calendarObjectEntityName = "ReserbaseCalendarObject";
export const calendarObjectBaseTableName = "calendar_object";

export function createCalendarObjectEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<CalendarObjectRecord>({
    name: calendarObjectEntityName,
    tableName: namespaceTableName(namespace, calendarObjectBaseTableName),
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
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
        primary: true,
      },
      href: {
        type: String,
        length: 512,
        primary: true,
      },
      bookingId: {
        name: "booking_id",
        type: String,
        length: 64,
      },
      uid: {
        type: String,
        length: 255,
      },
      sequence: {
        type: "decimal",
        precision: safeIntegerDecimalPrecision,
        scale: safeIntegerDecimalScale,
        transformer: nonnegativeSafeIntegerDecimalTransformer,
      },
      etag: {
        type: String,
        length: 64,
      },
      content: {
        type: namespace.dialect === "mysql" ? "longtext" : "text",
      },
      updatedAt: {
        name: "updated_at",
        ...timestampColumnOptions(namespace),
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_calendar_object_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(
          namespace,
          "fk_calendar_object_principal",
        ),
        target: principalEntityName,
        columnNames: ["principalId"],
        referencedColumnNames: ["principalId"],
        onDelete: "CASCADE",
      },
    ],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_calendar_object_sequence"),
      expression: `${quotedColumn(namespace, "sequence")} >= 0 AND `
        + `${quotedColumn(namespace, "sequence")} <= ${maximumSafeIntegerSql}`,
    }],
    uniques: [
      {
        name: tenancySchemaObjectName(namespace, "uq_calendar_object_uid"),
        columns: ["organizationId", "principalId", "uid"],
      },
      {
        name: tenancySchemaObjectName(namespace, "uq_calendar_object_booking"),
        columns: ["organizationId", "principalId", "bookingId"],
      },
    ],
  });
}
