import type { WebhookDeliveryState } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { outboxRecordEntityName } from "./outbox-record.js";
import {
  maximumSafeIntegerSql,
  nonnegativeSafeIntegerDecimalTransformer,
  quotedColumn,
  safeIntegerDecimalPrecision,
  safeIntegerDecimalScale,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";
import { webhookSubscriptionEntityName } from "./webhook-subscription.js";

export type WebhookDeliveryRow = Readonly<{
  deliveryId: string;
  organizationId: string;
  eventId: string;
  subscriptionId: string;
  endpointUrl: string;
  eventType: string;
  eventCreatedAt: Date;
  state: WebhookDeliveryState;
  attemptCount: number;
  responseStatus: number | null;
  responseContentType: string | null;
  responseBytes: number | null;
  durationMilliseconds: number | null;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
  deliveredAt: Date | null;
}>;

export const webhookDeliveryEntityName = "ReserbaseWebhookDelivery";
export const webhookDeliveryBaseTableName = "webhook_delivery";

export function createWebhookDeliveryEntity(namespace: DatabaseNamespace) {
  const integerColumn = {
    type: "decimal" as const,
    precision: safeIntegerDecimalPrecision,
    scale: safeIntegerDecimalScale,
    transformer: nonnegativeSafeIntegerDecimalTransformer,
  };
  return new EntitySchema<WebhookDeliveryRow>({
    name: webhookDeliveryEntityName,
    tableName: namespaceTableName(namespace, webhookDeliveryBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      deliveryId: {
        name: "delivery_id",
        type: String,
        length: 64,
        primary: true,
        primaryKeyConstraintName: tenancySchemaObjectName(
          namespace,
          "pk_webhook_delivery",
        ),
      },
      organizationId: { name: "organization_id", type: String, length: 64 },
      eventId: { name: "event_id", type: String, length: 64 },
      subscriptionId: { name: "subscription_id", type: String, length: 64 },
      endpointUrl: { name: "endpoint_url", type: String, length: 2_048 },
      eventType: { name: "event_type", type: String, length: 128 },
      eventCreatedAt: {
        name: "event_created_at",
        ...timestampColumnOptions(namespace),
      },
      state: { type: String, length: 16 },
      attemptCount: { name: "attempt_count", ...integerColumn },
      responseStatus: {
        name: "response_status",
        type: "decimal",
        precision: 3,
        scale: 0,
        transformer: nonnegativeSafeIntegerDecimalTransformer,
        nullable: true,
      },
      responseContentType: {
        name: "response_content_type",
        type: String,
        length: 255,
        nullable: true,
      },
      responseBytes: { name: "response_bytes", ...integerColumn, nullable: true },
      durationMilliseconds: {
        name: "duration_milliseconds",
        ...integerColumn,
        nullable: true,
      },
      failureCode: { name: "failure_code", type: String, length: 128, nullable: true },
      failureMessage: { name: "failure_message", type: String, length: 1_024, nullable: true },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
      deliveredAt: {
        name: "delivered_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_webhook_delivery_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_webhook_delivery_event"),
        target: outboxRecordEntityName,
        columnNames: ["eventId"],
        referencedColumnNames: ["eventId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_webhook_delivery_subscription"),
        target: webhookSubscriptionEntityName,
        columnNames: ["organizationId", "subscriptionId"],
        referencedColumnNames: ["organizationId", "subscriptionId"],
        onDelete: "CASCADE",
      },
    ],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "uq_webhook_delivery_target"),
      columns: ["eventId", "subscriptionId"],
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_webhook_delivery_inspection"),
      columns: ["organizationId", "subscriptionId", "createdAt", "deliveryId"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_webhook_delivery_state"),
        expression: `${quotedColumn(namespace, "state")} IN ('PENDING', 'DELIVERED')`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_webhook_delivery_attempt"),
        expression: `${quotedColumn(namespace, "attempt_count")} >= 0 AND `
          + `${quotedColumn(namespace, "attempt_count")} <= ${maximumSafeIntegerSql}`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_webhook_delivery_response"),
        expression: `((${quotedColumn(namespace, "response_status")} IS NULL AND `
          + `${quotedColumn(namespace, "response_content_type")} IS NULL AND `
          + `${quotedColumn(namespace, "response_bytes")} IS NULL AND `
          + `${quotedColumn(namespace, "duration_milliseconds")} IS NULL) OR (`
          + `${quotedColumn(namespace, "response_status")} BETWEEN 100 AND 599 AND `
          + `${quotedColumn(namespace, "response_bytes")} >= 0 AND `
          + `${quotedColumn(namespace, "duration_milliseconds")} BETWEEN 0 AND 60000))`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_webhook_delivery_failure"),
        expression: `((${quotedColumn(namespace, "failure_code")} IS NULL AND `
          + `${quotedColumn(namespace, "failure_message")} IS NULL) OR (`
          + `${quotedColumn(namespace, "failure_code")} IS NOT NULL AND `
          + `${quotedColumn(namespace, "failure_message")} IS NOT NULL))`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_webhook_delivery_lifecycle"),
        expression: `((${quotedColumn(namespace, "state")} = 'PENDING' AND `
          + `${quotedColumn(namespace, "delivered_at")} IS NULL) OR (`
          + `${quotedColumn(namespace, "state")} = 'DELIVERED' AND `
          + `${quotedColumn(namespace, "delivered_at")} IS NOT NULL AND `
          + `${quotedColumn(namespace, "failure_code")} IS NULL AND `
          + `${quotedColumn(namespace, "failure_message")} IS NULL))`,
      },
    ],
  });
}
