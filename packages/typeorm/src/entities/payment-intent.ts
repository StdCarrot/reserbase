import type {
  PaymentIntentState,
  RefundPolicy,
} from "@reserbase/core";
import { EntitySchema } from "typeorm";

import { paymentIntentV1CheckExpressions } from "../migrations/payments-schema-v1.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { bookingEntityName } from "./booking.js";
import { organizationEntityName } from "./organization.js";
import {
  nonnegativeSafeIntegerDecimalTransformer,
  safeIntegerDecimalTransformer,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type PaymentIntentRow = {
  organizationId: string;
  paymentIntentId: string;
  bookingId: string;
  amountMinor: number;
  currency: string;
  paymentRequirementId: string;
  refundPolicy: RefundPolicy;
  state: PaymentIntentState;
  providerReference: string | null;
  lastProviderSequence: number;
  lastProviderEventId: string | null;
  createdAt: Date;
  updatedAt: Date;
  capturedAt: Date | null;
  cancelledAt: Date | null;
  failedAt: Date | null;
};

export const paymentIntentEntityName = "ReserbasePaymentIntent";
export const paymentIntentBaseTableName = "payment_intent";

export function createPaymentIntentEntity(namespace: DatabaseNamespace) {
  const checks = paymentIntentV1CheckExpressions(namespace);
  const primaryKeyConstraintName = tenancySchemaObjectName(
    namespace,
    "pk_payment_intent",
  );
  return new EntitySchema<PaymentIntentRow>({
    name: paymentIntentEntityName,
    tableName: namespaceTableName(namespace, paymentIntentBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      organizationId: { name: "organization_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      paymentIntentId: { name: "payment_intent_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      bookingId: { name: "booking_id", type: String, length: 64 },
      amountMinor: { name: "amount_minor", type: "decimal", precision: 46, scale: 30, transformer: safeIntegerDecimalTransformer },
      currency: { type: String, length: 3 },
      paymentRequirementId: { name: "payment_requirement_id", type: String, length: 64 },
      refundPolicy: { name: "refund_policy", type: String, length: 24 },
      state: { type: String, length: 24 },
      providerReference: { name: "provider_reference", type: String, length: 255, nullable: true },
      lastProviderSequence: { name: "last_provider_sequence", type: "decimal", precision: 46, scale: 30, transformer: nonnegativeSafeIntegerDecimalTransformer },
      lastProviderEventId: { name: "last_provider_event_id", type: String, length: 128, nullable: true },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
      capturedAt: { name: "captured_at", ...timestampColumnOptions(namespace), nullable: true },
      cancelledAt: { name: "cancelled_at", ...timestampColumnOptions(namespace), nullable: true },
      failedAt: { name: "failed_at", ...timestampColumnOptions(namespace), nullable: true },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_payment_intent_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_payment_intent_booking"),
        target: bookingEntityName,
        columnNames: ["organizationId", "bookingId"],
        referencedColumnNames: ["organizationId", "bookingId"],
      },
    ],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "uq_payment_intent_booking"),
      columns: ["organizationId", "bookingId"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_payment_intent_amount"),
        expression: checks.amount,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_payment_intent_sequence"),
        expression: checks.sequence,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_payment_intent_currency"),
        expression: checks.currency,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_payment_intent_state"),
        expression: checks.state,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_payment_intent_refund_policy"),
        expression: checks.refundPolicy,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_payment_intent_lifecycle"),
        expression: checks.lifecycle,
      },
    ],
  });
}
