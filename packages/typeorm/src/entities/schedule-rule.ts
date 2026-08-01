import type { ScheduleOwnerKind } from "@reserbase/core";
import { EntitySchema, type ValueTransformer } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import {
  enumCheckExpression,
  maximumSafeIntegerSql,
  quotedColumn,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export type ScheduleRuleRecord = Readonly<{
  organizationId: string;
  ownerKind: ScheduleOwnerKind;
  ownerId: string;
  timeZone: string;
  rules: string;
  startIncrementMinutes: number;
  durationKind: "FIXED" | "RANGE";
  durationMinutes: number | null;
  minimumDurationMinutes: number | null;
  maximumDurationMinutes: number | null;
  durationIncrementMinutes: number | null;
  setupBufferMinutes: number;
  cleanupBufferMinutes: number;
  leadTimeMinutes: number;
  bookingHorizonMinutes: number;
}>;

export const scheduleRuleEntityName = "ReserbaseScheduleRule";
export const scheduleRuleBaseTableName = "schedule_rule";

function minuteValue(value: unknown, nullable: boolean): number | null {
  if (value === null && nullable) {
    return null;
  }
  const parsed = typeof value === "string" ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || (parsed as number) < 0) {
    throw new TypeError("Stored schedule minute value is invalid.");
  }
  return parsed as number;
}

const minuteTransformer: ValueTransformer = Object.freeze({
  to(value: number) {
    return minuteValue(value, false)?.toString();
  },
  from(value: unknown) {
    return minuteValue(value, false);
  },
});

const nullableMinuteTransformer: ValueTransformer = Object.freeze({
  to(value: number | null) {
    const parsed = minuteValue(value, true);
    return parsed === null ? null : parsed.toString();
  },
  from(value: unknown) {
    return minuteValue(value, true);
  },
});

const minuteColumn = (nullable = false) => ({
  type: "decimal" as const,
  precision: 46,
  scale: 30,
  ...(nullable ? { nullable: true } : {}),
  transformer: nullable ? nullableMinuteTransformer : minuteTransformer,
});

function minuteIntegerCheckExpression(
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

export function createScheduleRuleEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ScheduleRuleRecord>({
    name: scheduleRuleEntityName,
    tableName: namespaceTableName(namespace, scheduleRuleBaseTableName),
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
      ownerKind: {
        name: "owner_kind",
        type: String,
        length: 16,
        primary: true,
      },
      ownerId: {
        name: "owner_id",
        type: String,
        length: 64,
        primary: true,
      },
      timeZone: { name: "time_zone", type: String, length: 255 },
      rules: { type: "text" },
      startIncrementMinutes: {
        name: "start_increment_minutes",
        ...minuteColumn(),
      },
      durationKind: {
        name: "duration_kind",
        type: String,
        length: 16,
      },
      durationMinutes: {
        name: "duration_minutes",
        ...minuteColumn(true),
      },
      minimumDurationMinutes: {
        name: "minimum_duration_minutes",
        ...minuteColumn(true),
      },
      maximumDurationMinutes: {
        name: "maximum_duration_minutes",
        ...minuteColumn(true),
      },
      durationIncrementMinutes: {
        name: "duration_increment_minutes",
        ...minuteColumn(true),
      },
      setupBufferMinutes: {
        name: "setup_buffer_minutes",
        ...minuteColumn(),
      },
      cleanupBufferMinutes: {
        name: "cleanup_buffer_minutes",
        ...minuteColumn(),
      },
      leadTimeMinutes: { name: "lead_time_minutes", ...minuteColumn() },
      bookingHorizonMinutes: {
        name: "booking_horizon_minutes",
        ...minuteColumn(),
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_schedule_rule_org"),
      target: organizationEntityName,
      columnNames: ["organizationId"],
      referencedColumnNames: ["organizationId"],
      onDelete: "CASCADE",
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_schedule_owner_kind"),
        expression: enumCheckExpression(
          namespace,
          "owner_kind",
          ["RESOURCE", "OFFERING"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_schedule_duration_kind"),
        expression: enumCheckExpression(
          namespace,
          "duration_kind",
          ["FIXED", "RANGE"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_schedule_increment"),
        expression: minuteIntegerCheckExpression(
          namespace,
          "start_increment_minutes",
          1,
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_schedule_buffers"),
        expression: [
          minuteIntegerCheckExpression(namespace, "setup_buffer_minutes", 0),
          minuteIntegerCheckExpression(namespace, "cleanup_buffer_minutes", 0),
          minuteIntegerCheckExpression(namespace, "lead_time_minutes", 0),
          minuteIntegerCheckExpression(namespace, "booking_horizon_minutes", 0),
          `${quotedColumn(namespace, "booking_horizon_minutes")} >= `
            + quotedColumn(namespace, "lead_time_minutes"),
        ].join(" AND "),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_schedule_duration"),
        expression: `(`
          + `${quotedColumn(namespace, "duration_kind")} = 'FIXED' AND `
          + `${quotedColumn(namespace, "duration_minutes")} IS NOT NULL AND `
          + `${minuteIntegerCheckExpression(namespace, "duration_minutes", 1)} AND `
          + `${quotedColumn(namespace, "minimum_duration_minutes")} IS NULL AND `
          + `${quotedColumn(namespace, "maximum_duration_minutes")} IS NULL AND `
          + `${quotedColumn(namespace, "duration_increment_minutes")} IS NULL) OR (`
          + `${quotedColumn(namespace, "duration_kind")} = 'RANGE' AND `
          + `${quotedColumn(namespace, "duration_minutes")} IS NULL AND `
          + `${quotedColumn(namespace, "minimum_duration_minutes")} IS NOT NULL AND `
          + `${minuteIntegerCheckExpression(namespace, "minimum_duration_minutes", 1)} AND `
          + `${quotedColumn(namespace, "maximum_duration_minutes")} IS NOT NULL AND `
          + `${minuteIntegerCheckExpression(namespace, "maximum_duration_minutes", 1)} AND `
          + `${quotedColumn(namespace, "maximum_duration_minutes")} >= `
          + `${quotedColumn(namespace, "minimum_duration_minutes")} AND `
          + `${quotedColumn(namespace, "duration_increment_minutes")} IS NOT NULL AND `
          + `${minuteIntegerCheckExpression(namespace, "duration_increment_minutes", 1)})`,
      },
    ],
  });
}
