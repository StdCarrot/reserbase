import type {
  WaitlistEntryState,
  WaitlistPromotionPolicy,
} from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { bookingSeriesEntityName } from "./booking-series.js";
import { occurrenceEntityName } from "./occurrence.js";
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

export type WaitlistEntryRecord = Readonly<{
  organizationId: string;
  waitlistEntryId: string;
  createdByPrincipalId: string;
  serviceOfferingId: string;
  scopeNodeId: string;
  targetKind: "FIXED_OCCURRENCE" | "ON_DEMAND";
  occurrenceId: string | null;
  bookingSeriesId: string | null;
  recurrenceId: string | null;
  startAt: Date | null;
  endAt: Date | null;
  timeZone: string | null;
  resourcePreferences: string;
  quantity: number;
  promotionPolicy: WaitlistPromotionPolicy;
  state: WaitlistEntryState;
  eligibilityStatus: "ELIGIBLE" | "INELIGIBLE";
  eligibilityReason: string | null;
  offerExpiresAt: Date | null;
  promotionClaimId: string | null;
  promotionClaimedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}>;

export const waitlistEntryEntityName = "ReserbaseWaitlistEntry";
export const waitlistEntryBaseTableName = "waitlist_entry";

function positiveIntegerCheckExpression(
  namespace: DatabaseNamespace,
  columnName: string,
) {
  const column = quotedColumn(namespace, columnName);
  if (namespace.dialect === "sqlite") {
    return `typeof(${column}) = 'integer' AND ${column} BETWEEN 1 `
      + `AND ${maximumSafeIntegerSql}`;
  }
  const integralValue = namespace.dialect === "postgres"
    ? `${column} = trunc(${column})`
    : `${column} = FLOOR(${column})`;
  return `${integralValue} AND ${column} BETWEEN 1 AND ${maximumSafeIntegerSql}`;
}

export function createWaitlistEntryEntity(namespace: DatabaseNamespace) {
  const targetKind = quotedColumn(namespace, "target_kind");
  const occurrenceId = quotedColumn(namespace, "occurrence_id");
  const bookingSeriesId = quotedColumn(namespace, "booking_series_id");
  const recurrenceId = quotedColumn(namespace, "recurrence_id");
  const startAt = quotedColumn(namespace, "start_at");
  const endAt = quotedColumn(namespace, "end_at");
  const timeZone = quotedColumn(namespace, "time_zone");
  const eligibilityStatus = quotedColumn(namespace, "eligibility_status");
  const eligibilityReason = quotedColumn(namespace, "eligibility_reason");
  const state = quotedColumn(namespace, "state");
  const offerExpiresAt = quotedColumn(namespace, "offer_expires_at");
  const promotionClaimId = quotedColumn(namespace, "promotion_claim_id");
  const promotionClaimedAt = quotedColumn(namespace, "promotion_claimed_at");
  return new EntitySchema<WaitlistEntryRecord>({
    name: waitlistEntryEntityName,
    tableName: namespaceTableName(namespace, waitlistEntryBaseTableName),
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
      waitlistEntryId: {
        name: "waitlist_entry_id",
        type: String,
        length: 64,
        primary: true,
      },
      createdByPrincipalId: {
        name: "created_by_principal_id",
        type: String,
        length: 64,
      },
      serviceOfferingId: {
        name: "service_offering_id",
        type: String,
        length: 64,
      },
      scopeNodeId: { name: "scope_node_id", type: String, length: 64 },
      targetKind: { name: "target_kind", type: String, length: 32 },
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
      startAt: {
        name: "start_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      endAt: {
        name: "end_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      timeZone: { name: "time_zone", type: String, length: 255, nullable: true },
      resourcePreferences: { name: "resource_preferences", type: "text" },
      quantity: {
        type: "decimal",
        precision: 46,
        scale: 30,
        transformer: safeIntegerDecimalTransformer,
      },
      promotionPolicy: {
        name: "promotion_policy",
        type: String,
        length: 16,
      },
      state: { type: String, length: 16 },
      eligibilityStatus: {
        name: "eligibility_status",
        type: String,
        length: 16,
      },
      eligibilityReason: {
        name: "eligibility_reason",
        type: String,
        length: 255,
        nullable: true,
      },
      offerExpiresAt: {
        name: "offer_expires_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      promotionClaimId: {
        name: "promotion_claim_id",
        type: String,
        length: 64,
        nullable: true,
      },
      promotionClaimedAt: {
        name: "promotion_claimed_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_waitlist_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_waitlist_creator"),
        target: principalEntityName,
        columnNames: ["createdByPrincipalId"],
        referencedColumnNames: ["principalId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_waitlist_offering"),
        target: serviceOfferingEntityName,
        columnNames: ["organizationId", "serviceOfferingId"],
        referencedColumnNames: ["organizationId", "serviceOfferingId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_waitlist_scope"),
        target: scopeNodeEntityName,
        columnNames: ["organizationId", "scopeNodeId"],
        referencedColumnNames: ["organizationId", "scopeNodeId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_waitlist_occurrence"),
        target: occurrenceEntityName,
        columnNames: ["organizationId", "occurrenceId"],
        referencedColumnNames: ["organizationId", "occurrenceId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_waitlist_series"),
        target: bookingSeriesEntityName,
        columnNames: ["organizationId", "bookingSeriesId"],
        referencedColumnNames: ["organizationId", "bookingSeriesId"],
      },
    ],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_waitlist_target_kind"),
        expression: enumCheckExpression(
          namespace,
          "target_kind",
          ["FIXED_OCCURRENCE", "ON_DEMAND"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_waitlist_policy"),
        expression: enumCheckExpression(
          namespace,
          "promotion_policy",
          ["FIFO_HOLD", "AUTO_CONFIRM", "MANUAL"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_waitlist_state"),
        expression: enumCheckExpression(
          namespace,
          "state",
          ["WAITING", "OFFERED", "PROMOTED", "REMOVED", "EXPIRED"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_waitlist_eligibility"),
        expression: `((${eligibilityStatus} = 'ELIGIBLE' AND `
          + `${eligibilityReason} IS NULL) OR (`
          + `${eligibilityStatus} = 'INELIGIBLE' AND `
          + `${eligibilityReason} IS NOT NULL))`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_waitlist_quantity"),
        expression: positiveIntegerCheckExpression(namespace, "quantity"),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_waitlist_target"),
        expression: `((${targetKind} = 'FIXED_OCCURRENCE' AND `
          + `${occurrenceId} IS NOT NULL AND ${startAt} IS NULL AND `
          + `${endAt} IS NULL AND ${timeZone} IS NULL) OR (`
          + `${targetKind} = 'ON_DEMAND' AND ${occurrenceId} IS NULL AND `
          + `${bookingSeriesId} IS NULL AND ${recurrenceId} IS NULL AND `
          + `${startAt} IS NOT NULL AND ${endAt} IS NOT NULL AND `
          + `${startAt} < ${endAt} AND ${timeZone} IS NOT NULL))`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_waitlist_series_pair"),
        expression: `((${bookingSeriesId} IS NULL AND ${recurrenceId} IS NULL) `
          + `OR (${bookingSeriesId} IS NOT NULL AND ${recurrenceId} IS NOT NULL))`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_waitlist_offer"),
        expression: `((${state} = 'OFFERED' AND ${offerExpiresAt} IS NOT NULL) `
          + `OR (${state} <> 'OFFERED' AND ${offerExpiresAt} IS NULL))`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_waitlist_claim"),
        expression: `((${promotionClaimId} IS NULL AND `
          + `${promotionClaimedAt} IS NULL) OR (`
          + `${promotionClaimId} IS NOT NULL AND `
          + `${promotionClaimedAt} IS NOT NULL))`,
      },
    ],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "uq_waitlist_claim"),
      columns: ["organizationId", "promotionClaimId"],
    }],
    indices: [
      {
        name: tenancySchemaObjectName(namespace, "ix_waitlist_occurrence_fifo"),
        columns: [
          "organizationId",
          "occurrenceId",
          "state",
          "eligibilityStatus",
          "createdAt",
          "waitlistEntryId",
        ],
      },
      {
        name: tenancySchemaObjectName(namespace, "ix_waitlist_ondemand_fifo"),
        columns: [
          "organizationId",
          "serviceOfferingId",
          "startAt",
          "state",
          "eligibilityStatus",
          "createdAt",
          "waitlistEntryId",
        ],
      },
    ],
  });
}
