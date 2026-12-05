import type {
  NotificationChannel,
  NotificationDeliveryState,
} from "@reserbase/core";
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

export type NotificationDeliveryRow = Readonly<{
  deliveryId: string;
  organizationId: string;
  eventId: string;
  channel: NotificationChannel;
  stableRecipientId: string;
  address: string;
  locale: string;
  templateId: string;
  templateEventType: string;
  templateLocale: string;
  templateRevision: number;
  subject: string;
  text: string;
  html: string | null;
  messageId: string;
  state: NotificationDeliveryState;
  attemptCount: number;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
  deliveredAt: Date | null;
  redactedAt: Date | null;
}>;

export const notificationDeliveryEntityName = "ReserbaseNotificationDelivery";
export const notificationDeliveryBaseTableName = "notification_delivery";

export function createNotificationDeliveryEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<NotificationDeliveryRow>({
    name: notificationDeliveryEntityName,
    tableName: namespaceTableName(namespace, notificationDeliveryBaseTableName),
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
          "pk_notification_delivery",
        ),
      },
      organizationId: { name: "organization_id", type: String, length: 64 },
      eventId: { name: "event_id", type: String, length: 64 },
      channel: { type: String, length: 16 },
      stableRecipientId: { name: "stable_recipient_id", type: String, length: 128 },
      address: { type: String, length: 320 },
      locale: { type: String, length: 35 },
      templateId: { name: "template_id", type: String, length: 64 },
      templateEventType: { name: "template_event_type", type: String, length: 128 },
      templateLocale: { name: "template_locale", type: String, length: 35 },
      templateRevision: {
        name: "template_revision",
        type: "decimal",
        precision: safeIntegerDecimalPrecision,
        scale: safeIntegerDecimalScale,
        transformer: nonnegativeSafeIntegerDecimalTransformer,
      },
      subject: { type: String, length: 255 },
      text: { type: namespace.dialect === "mysql" ? "longtext" : "text" },
      html: { type: namespace.dialect === "mysql" ? "longtext" : "text", nullable: true },
      messageId: { name: "message_id", type: String, length: 128 },
      state: { type: String, length: 16 },
      attemptCount: {
        name: "attempt_count",
        type: "decimal",
        precision: safeIntegerDecimalPrecision,
        scale: safeIntegerDecimalScale,
        transformer: nonnegativeSafeIntegerDecimalTransformer,
      },
      failureCode: { name: "failure_code", type: String, length: 128, nullable: true },
      failureMessage: { name: "failure_message", type: String, length: 1_024, nullable: true },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
      redactedAt: { name: "redacted_at", ...timestampColumnOptions(namespace), nullable: true },
      deliveredAt: { name: "delivered_at", ...timestampColumnOptions(namespace), nullable: true },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_notification_delivery_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_notification_delivery_event"),
        target: outboxRecordEntityName,
        columnNames: ["eventId"],
        referencedColumnNames: ["eventId"],
        onDelete: "CASCADE",
      },
    ],
    uniques: [
      {
        name: tenancySchemaObjectName(namespace, "uq_notification_delivery_recipient"),
        columns: ["eventId", "channel", "stableRecipientId"],
      },
      {
        name: tenancySchemaObjectName(namespace, "uq_notification_delivery_message"),
        columns: ["messageId"],
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_notification_delivery_pending"),
      columns: ["state", "eventId", "deliveryId"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_notification_delivery_channel"),
        expression: `${quotedColumn(namespace, "channel")} = 'SMTP'`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_notification_delivery_state"),
        expression: `${quotedColumn(namespace, "state")} IN ('PENDING', 'DELIVERED')`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_notification_delivery_attempt"),
        expression: `${quotedColumn(namespace, "attempt_count")} >= 0 AND `
          + `${quotedColumn(namespace, "attempt_count")} <= ${maximumSafeIntegerSql}`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_notification_delivery_revision"),
        expression: `${quotedColumn(namespace, "template_revision")} >= 1 AND `
          + `${quotedColumn(namespace, "template_revision")} <= ${maximumSafeIntegerSql}`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_notification_delivery_failure"),
        expression: `((${quotedColumn(namespace, "failure_code")} IS NULL AND `
          + `${quotedColumn(namespace, "failure_message")} IS NULL) OR (`
          + `${quotedColumn(namespace, "failure_code")} IS NOT NULL AND `
          + `${quotedColumn(namespace, "failure_message")} IS NOT NULL))`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_notification_delivery_lifecycle"),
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
