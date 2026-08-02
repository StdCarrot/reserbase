import type { InventoryTargetKind } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { bookingEntityName } from "./booking.js";
import { organizationEntityName } from "./organization.js";
import { resourceRequirementEntityName } from "./resource-requirement.js";
import {
  enumCheckExpression,
  maximumSafeIntegerSql,
  quotedColumn,
  safeIntegerDecimalTransformer,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type BookingAllocationRecord = Readonly<{
  organizationId: string;
  bookingAllocationId: string;
  bookingId: string;
  resourceRequirementId: string | null;
  targetKind: InventoryTargetKind;
  targetId: string;
  quantity: number;
  allocationStartAt: Date;
  allocationEndAt: Date;
  timeZone: string;
}>;

export const bookingAllocationEntityName = "ReserbaseBookingAllocation";
export const bookingAllocationBaseTableName = "booking_allocation";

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

export function createBookingAllocationEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<BookingAllocationRecord>({
    name: bookingAllocationEntityName,
    tableName: namespaceTableName(namespace, bookingAllocationBaseTableName),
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
      bookingAllocationId: {
        name: "booking_allocation_id",
        type: String,
        length: 64,
        primary: true,
      },
      bookingId: { name: "booking_id", type: String, length: 64 },
      resourceRequirementId: {
        name: "resource_requirement_id",
        type: String,
        length: 64,
        nullable: true,
      },
      targetKind: { name: "target_kind", type: String, length: 32 },
      targetId: { name: "target_id", type: String, length: 64 },
      quantity: {
        type: "decimal",
        precision: 46,
        scale: 30,
        transformer: safeIntegerDecimalTransformer,
      },
      allocationStartAt: {
        name: "allocation_start_at",
        ...timestampColumnOptions(namespace),
      },
      allocationEndAt: {
        name: "allocation_end_at",
        ...timestampColumnOptions(namespace),
      },
      timeZone: { name: "time_zone", type: String, length: 255 },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_allocation_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_allocation_booking"),
        target: bookingEntityName,
        columnNames: ["organizationId", "bookingId"],
        referencedColumnNames: ["organizationId", "bookingId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_allocation_requirement"),
        target: resourceRequirementEntityName,
        columnNames: ["organizationId", "resourceRequirementId"],
        referencedColumnNames: ["organizationId", "resourceRequirementId"],
      },
    ],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_allocation_target_kind"),
        expression: enumCheckExpression(
          namespace,
          "target_kind",
          ["RESOURCE", "RESOURCE_POOL"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_allocation_quantity"),
        expression: positiveIntegerCheckExpression(namespace, "quantity"),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_allocation_range"),
        expression: namespace.dialect === "mysql"
          ? "`allocation_start_at` < `allocation_end_at`"
          : '"allocation_start_at" < "allocation_end_at"',
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_allocation_overlap"),
      columns: [
        "organizationId",
        "targetKind",
        "targetId",
        "allocationStartAt",
        "allocationEndAt",
      ],
    }],
  });
}
