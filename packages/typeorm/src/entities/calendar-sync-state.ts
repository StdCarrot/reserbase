import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import {
  maximumSafeIntegerSql,
  nonnegativeSafeIntegerDecimalTransformer,
  quotedColumn,
  safeIntegerDecimalPrecision,
  safeIntegerDecimalScale,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export interface CalendarSyncStateRecord {
  organizationId: string;
  principalId: string;
  head: number;
  retentionFloor: number;
  migrated: boolean;
}

export const calendarSyncStateEntityName = "ReserbaseCalendarSyncState";
export const calendarSyncStateBaseTableName = "calendar_sync_state";

export function createCalendarSyncStateEntity(namespace: DatabaseNamespace) {
  const sequence = {
    type: "decimal" as const,
    precision: safeIntegerDecimalPrecision,
    scale: safeIntegerDecimalScale,
    transformer: nonnegativeSafeIntegerDecimalTransformer,
  };
  const key = { type: String, length: 64, primary: true };
  return new EntitySchema<CalendarSyncStateRecord>({
    name: calendarSyncStateEntityName,
    tableName: namespaceTableName(namespace, calendarSyncStateBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      organizationId: { ...key, name: "organization_id" },
      principalId: { ...key, name: "principal_id" },
      head: sequence,
      retentionFloor: { ...sequence, name: "retention_floor" },
      migrated: { type: Boolean },
    },
    foreignKeys: [
      {
        target: organizationEntityName,
        name: tenancySchemaObjectName(namespace, "fk_calendar_sync_state_org"),
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        target: principalEntityName,
        name: tenancySchemaObjectName(namespace, "fk_calendar_sync_state_principal"),
        columnNames: ["principalId"],
        referencedColumnNames: ["principalId"],
        onDelete: "CASCADE",
      },
    ],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_calendar_sync_state_range"),
      expression: `${quotedColumn(namespace, "retention_floor")} BETWEEN 0 AND ${quotedColumn(namespace, "head")}`
        + ` AND ${quotedColumn(namespace, "head")} <= ${maximumSafeIntegerSql}`,
    }],
  });
}
