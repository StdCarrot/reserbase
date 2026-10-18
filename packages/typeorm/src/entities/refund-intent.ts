import type { RefundIntentState } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import { refundIntentV1CheckExpressions } from "../migrations/payments-schema-v1.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { bookingEntityName } from "./booking.js";
import { organizationEntityName } from "./organization.js";
import { paymentIntentEntityName } from "./payment-intent.js";
import {
  nonnegativeSafeIntegerDecimalTransformer,
  safeIntegerDecimalTransformer,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type RefundIntentRow = {
  organizationId: string;
  refundIntentId: string;
  paymentIntentId: string;
  bookingId: string;
  amountMinor: number;
  currency: string;
  mode: "FULL" | "PARTIAL";
  state: RefundIntentState;
  providerReference: string | null;
  lastProviderSequence: number;
  lastProviderEventId: string | null;
  createdAt: Date;
  updatedAt: Date;
  succeededAt: Date | null;
  failedAt: Date | null;
};

export const refundIntentEntityName = "ReserbaseRefundIntent";
export const refundIntentBaseTableName = "refund_intent";

export function createRefundIntentEntity(namespace: DatabaseNamespace) {
  const checks = refundIntentV1CheckExpressions(namespace);
  const primaryKeyConstraintName = tenancySchemaObjectName(
    namespace,
    "pk_refund_intent",
  );
  return new EntitySchema<RefundIntentRow>({
    name: refundIntentEntityName,
    tableName: namespaceTableName(namespace, refundIntentBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      organizationId: { name: "organization_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      refundIntentId: { name: "refund_intent_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      paymentIntentId: { name: "payment_intent_id", type: String, length: 64 },
      bookingId: { name: "booking_id", type: String, length: 64 },
      amountMinor: { name: "amount_minor", type: "decimal", precision: 46, scale: 30, transformer: safeIntegerDecimalTransformer },
      currency: { type: String, length: 3 },
      mode: { type: String, length: 8 },
      state: { type: String, length: 24 },
      providerReference: { name: "provider_reference", type: String, length: 255, nullable: true },
      lastProviderSequence: { name: "last_provider_sequence", type: "decimal", precision: 46, scale: 30, transformer: nonnegativeSafeIntegerDecimalTransformer },
      lastProviderEventId: { name: "last_provider_event_id", type: String, length: 128, nullable: true },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
      succeededAt: { name: "succeeded_at", ...timestampColumnOptions(namespace), nullable: true },
      failedAt: { name: "failed_at", ...timestampColumnOptions(namespace), nullable: true },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_refund_intent_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_refund_intent_payment"),
        target: paymentIntentEntityName,
        columnNames: ["organizationId", "paymentIntentId"],
        referencedColumnNames: ["organizationId", "paymentIntentId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_refund_intent_booking"),
        target: bookingEntityName,
        columnNames: ["organizationId", "bookingId"],
        referencedColumnNames: ["organizationId", "bookingId"],
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_refund_intent_payment"),
      columns: ["organizationId", "paymentIntentId", "state", "refundIntentId"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_refund_intent_amount"),
        expression: checks.amount,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_refund_intent_sequence"),
        expression: checks.sequence,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_refund_intent_currency"),
        expression: checks.currency,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_refund_intent_state"),
        expression: checks.state,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_refund_intent_mode"),
        expression: checks.mode,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_refund_intent_lifecycle"),
        expression: checks.lifecycle,
      },
    ],
  });
}
