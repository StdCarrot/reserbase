import type { BookingStatus } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { bookingSeriesEntityName } from "./booking-series.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import { scopeNodeEntityName } from "./scope-node.js";
import { serviceOfferingEntityName } from "./service-offering.js";
import {
  enumCheckExpression,
  maximumSafeIntegerSql,
  quotedColumn,
  safeIntegerDecimalTransformer,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type BookingRecord = Readonly<{
  organizationId: string;
  bookingId: string;
  serviceOfferingId: string;
  scopeNodeId: string;
  createdByPrincipalId: string;
  occurrenceId: string | null;
  bookingSeriesId: string | null;
  recurrenceId: string | null;
  startAt: Date;
  endAt: Date;
  timeZone: string;
  partySize: number;
  participantIds: string;
  status: BookingStatus;
  policySnapshot: string;
  priceSnapshot: string;
  unmetRequirements: string;
  holdExpiresAt: Date | null;
  cancelledAt: Date | null;
  cancelledByPrincipalId: string | null;
  cancellationReason: string | null;
  completedAt: Date | null;
  completedByPrincipalId: string | null;
  externalIdentifiers: string;
  metadata: string;
  createdAt: Date;
  updatedAt: Date;
}>;

export const bookingEntityName = "ReserbaseBooking";
export const bookingBaseTableName = "booking";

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

export function createBookingEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<BookingRecord>({
    name: bookingEntityName,
    tableName: namespaceTableName(namespace, bookingBaseTableName),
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
      bookingId: {
        name: "booking_id",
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
      occurrenceId: {
        name: "occurrence_id",
        type: String,
        length: 64,
        nullable: true,
      },
      bookingSeriesId: {
        name: "booking_series_id",
        type: String,
        length: 64,
        nullable: true,
      },
      recurrenceId: {
        name: "recurrence_id",
        type: String,
        length: 255,
        nullable: true,
      },
      startAt: { name: "start_at", ...timestampColumnOptions(namespace) },
      endAt: { name: "end_at", ...timestampColumnOptions(namespace) },
      timeZone: { name: "time_zone", type: String, length: 255 },
      partySize: {
        name: "party_size",
        type: "decimal",
        precision: 46,
        scale: 30,
        transformer: safeIntegerDecimalTransformer,
      },
      participantIds: { name: "participant_ids", type: "text" },
      status: { type: String, length: 16 },
      policySnapshot: { name: "policy_snapshot", type: "text" },
      priceSnapshot: { name: "price_snapshot", type: "text" },
      unmetRequirements: { name: "unmet_requirements", type: "text" },
      holdExpiresAt: {
        name: "hold_expires_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      cancelledAt: {
        name: "cancelled_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      cancelledByPrincipalId: {
        name: "cancelled_by_principal_id",
        type: String,
        length: 64,
        nullable: true,
      },
      cancellationReason: {
        name: "cancellation_reason",
        type: "text",
        nullable: true,
      },
      completedAt: {
        name: "completed_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      completedByPrincipalId: {
        name: "completed_by_principal_id",
        type: String,
        length: 64,
        nullable: true,
      },
      externalIdentifiers: { name: "external_identifiers", type: "text" },
      metadata: { type: "text" },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_booking_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_booking_offering"),
        target: serviceOfferingEntityName,
        columnNames: ["organizationId", "serviceOfferingId"],
        referencedColumnNames: ["organizationId", "serviceOfferingId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_booking_scope"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "scopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_booking_creator"),
        target: principalEntityName,
        columnNames: ["createdByPrincipalId"],
        referencedColumnNames: ["principalId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_booking_series"),
        target: bookingSeriesEntityName,
        columnNames: ["organizationId", "bookingSeriesId"],
        referencedColumnNames: ["organizationId", "bookingSeriesId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_booking_cancel_actor"),
        target: principalEntityName,
        columnNames: ["cancelledByPrincipalId"],
        referencedColumnNames: ["principalId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_booking_complete_actor"),
        target: principalEntityName,
        columnNames: ["completedByPrincipalId"],
        referencedColumnNames: ["principalId"],
      },
    ],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_booking_status"),
        expression: enumCheckExpression(
          namespace,
          "status",
          [
            "HOLD",
            "PENDING",
            "CONFIRMED",
            "REJECTED",
            "CANCELLED",
            "EXPIRED",
            "COMPLETED",
            "NO_SHOW",
          ],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_booking_party_size"),
        expression: positiveIntegerCheckExpression(namespace, "party_size"),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_booking_range"),
        expression: namespace.dialect === "mysql"
          ? "`start_at` < `end_at`"
          : '"start_at" < "end_at"',
      },
    ],
    indices: [
      {
        name: tenancySchemaObjectName(namespace, "ix_booking_offering_time"),
        columns: ["organizationId", "serviceOfferingId", "startAt"],
      },
      {
        name: tenancySchemaObjectName(namespace, "ix_booking_series_recurrence"),
        columns: ["organizationId", "bookingSeriesId", "recurrenceId"],
      },
    ],
  });
}
