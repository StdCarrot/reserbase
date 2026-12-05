import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { outboxRecordEntityName } from "./outbox-record.js";
import { tenancySchemaObjectName, timestampColumnOptions } from "./tenancy-schema.js";

export interface BookingDeliveryEffectRow {
  eventId: string;
  effectId: string;
}

export interface WebhookSecretRetirementRow {
  retirementId: string;
  organizationId: string;
  subscriptionId: string;
  reference: string;
  keyId: string;
  availableAt: Date;
}

export const bookingDeliveryEffectEntityName = "ReserbaseBookingDeliveryEffect";
export const bookingDeliveryEffectBaseTableName = "booking_delivery_effect";
export const webhookSecretRetirementEntityName = "ReserbaseWebhookSecretRetirement";
export const webhookSecretRetirementBaseTableName = "webhook_secret_retirement";

export function createBookingDeliveryEffectEntity(namespace: DatabaseNamespace) {
  const primaryKeyConstraintName = tenancySchemaObjectName(namespace, "pk_booking_delivery_effect");
  return new EntitySchema<BookingDeliveryEffectRow>({
    name: bookingDeliveryEffectEntityName,
    tableName: namespaceTableName(namespace, bookingDeliveryEffectBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      eventId: { name: "event_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      effectId: { name: "effect_id", type: String, length: 128, primary: true, primaryKeyConstraintName },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_booking_delivery_effect_event"),
      target: outboxRecordEntityName,
      columnNames: ["eventId"],
      referencedColumnNames: ["eventId"],
      onDelete: "CASCADE",
    }],
  });
}

export function createWebhookSecretRetirementEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<WebhookSecretRetirementRow>({
    name: webhookSecretRetirementEntityName,
    tableName: namespaceTableName(namespace, webhookSecretRetirementBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      retirementId: {
        name: "retirement_id", type: String, length: 64, primary: true,
        primaryKeyConstraintName: tenancySchemaObjectName(namespace, "pk_webhook_secret_retirement"),
      },
      organizationId: { name: "organization_id", type: String, length: 64 },
      subscriptionId: { name: "subscription_id", type: String, length: 64 },
      reference: { name: "secret_reference", type: String, length: 512 },
      keyId: { name: "secret_key_id", type: String, length: 128 },
      availableAt: { name: "available_at", ...timestampColumnOptions(namespace) },
    },
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_webhook_secret_retirement_due"),
      columns: ["availableAt", "retirementId"],
    }],
  });
}
