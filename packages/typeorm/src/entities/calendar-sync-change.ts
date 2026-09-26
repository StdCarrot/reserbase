import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import {
  maximumSafeIntegerSql,
  safeIntegerDecimalPrecision,
  safeIntegerDecimalScale,
  nonnegativeSafeIntegerDecimalTransformer,
  quotedColumn,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type CalendarSyncChangeRecord = Readonly<{
  changedAt: Date;
  deleted: boolean;
  etag: string | null;
  href: string;
  organizationId: string;
  principalId: string;
  sequence: number;
}>;

export const calendarSyncChangeEntityName = "ReserbaseCalendarSyncChange";
export const calendarSyncChangeBaseTableName = "calendar_sync_change";

export function createCalendarSyncChangeEntity(namespace: DatabaseNamespace) {
  const deletedFalse = namespace.dialect === "postgres" ? "false" : "0";
  const deletedTrue = namespace.dialect === "postgres" ? "true" : "1";
  return new EntitySchema<CalendarSyncChangeRecord>({
    name: calendarSyncChangeEntityName,
    tableName: namespaceTableName(
      namespace,
      calendarSyncChangeBaseTableName,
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
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
        primary: true,
      },
      sequence: {
        type: "decimal",
        precision: safeIntegerDecimalPrecision,
        scale: safeIntegerDecimalScale,
        primary: true,
        transformer: nonnegativeSafeIntegerDecimalTransformer,
      },
      href: {
        type: String,
        length: 512,
      },
      etag: {
        type: String,
        length: 64,
        nullable: true,
      },
      deleted: {
        type: Boolean,
      },
      changedAt: {
        name: "changed_at",
        ...timestampColumnOptions(namespace),
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_calendar_change_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(
          namespace,
          "fk_calendar_change_principal",
        ),
        target: principalEntityName,
        columnNames: ["principalId"],
        referencedColumnNames: ["principalId"],
        onDelete: "CASCADE",
      },
    ],
    checks: [
      {
        name: tenancySchemaObjectName(
          namespace,
          "ck_calendar_change_sequence",
        ),
        expression: `${quotedColumn(namespace, "sequence")} BETWEEN 1 AND `
          + maximumSafeIntegerSql,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_calendar_change_state"),
        expression: `((${quotedColumn(namespace, "deleted")} = ${
          deletedFalse
        } AND `
          + `${quotedColumn(namespace, "etag")} IS NOT NULL) OR (`
          + `${quotedColumn(namespace, "deleted")} = ${deletedTrue} AND `
          + `${quotedColumn(namespace, "etag")} IS NULL))`,
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_calendar_change_href"),
      columns: ["organizationId", "principalId", "href", "sequence"],
    }],
  });
}
