import type {
  WebhookSubscriptionState,
} from "@reserbase/core";
import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import {
  maximumSafeIntegerSql,
  nonnegativeSafeIntegerDecimalTransformer,
  quotedColumn,
  safeIntegerDecimalPrecision,
  safeIntegerDecimalScale,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type WebhookSubscriptionRow = Readonly<{
  organizationId: string;
  subscriptionId: string;
  endpointUrl: string;
  eventTypes: readonly string[];
  state: WebhookSubscriptionState;
  currentSecretReference: string;
  currentSecretKeyId: string;
  currentSecretVersion: number;
  previousSecretReference: string | null;
  previousSecretKeyId: string | null;
  previousSecretVersion: number | null;
  previousSecretValidUntil: Date | null;
  createdAt: Date;
  updatedAt: Date;
  disabledAt: Date | null;
}>;

export const webhookSubscriptionEntityName = "ReserbaseWebhookSubscription";
export const webhookSubscriptionBaseTableName = "webhook_subscription";

export function createWebhookSubscriptionEntity(namespace: DatabaseNamespace) {
  const eventTypesColumn = namespace.dialect === "mysql"
    ? {
      type: "longtext" as const,
      transformer: {
        to(value: readonly string[]) {
          return JSON.stringify(value);
        },
        from(value: unknown) {
          return typeof value === "string" ? JSON.parse(value) : value;
        },
      },
    }
    : { type: "simple-json" as const };
  return new EntitySchema<WebhookSubscriptionRow>({
    name: webhookSubscriptionEntityName,
    tableName: namespaceTableName(namespace, webhookSubscriptionBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      organizationId: {
        name: "organization_id",
        type: String,
        length: 64,
        primary: true,
        primaryKeyConstraintName: tenancySchemaObjectName(
          namespace,
          "pk_webhook_subscription",
        ),
      },
      subscriptionId: {
        name: "subscription_id",
        type: String,
        length: 64,
        primary: true,
        primaryKeyConstraintName: tenancySchemaObjectName(
          namespace,
          "pk_webhook_subscription",
        ),
      },
      endpointUrl: { name: "endpoint_url", type: String, length: 2_048 },
      eventTypes: { name: "event_types", ...eventTypesColumn },
      state: { type: String, length: 16 },
      currentSecretReference: {
        name: "current_secret_reference",
        type: String,
        length: 512,
      },
      currentSecretKeyId: {
        name: "current_secret_key_id",
        type: String,
        length: 128,
      },
      currentSecretVersion: {
        name: "current_secret_version",
        type: "decimal",
        precision: safeIntegerDecimalPrecision,
        scale: safeIntegerDecimalScale,
        transformer: nonnegativeSafeIntegerDecimalTransformer,
      },
      previousSecretReference: {
        name: "previous_secret_reference",
        type: String,
        length: 512,
        nullable: true,
      },
      previousSecretKeyId: {
        name: "previous_secret_key_id",
        type: String,
        length: 128,
        nullable: true,
      },
      previousSecretVersion: {
        name: "previous_secret_version",
        type: "decimal",
        precision: safeIntegerDecimalPrecision,
        scale: safeIntegerDecimalScale,
        transformer: nonnegativeSafeIntegerDecimalTransformer,
        nullable: true,
      },
      previousSecretValidUntil: {
        name: "previous_secret_valid_until",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
      disabledAt: {
        name: "disabled_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_webhook_subscription_org"),
      target: organizationEntityName,
      columnNames: ["organizationId"],
      referencedColumnNames: ["organizationId"],
      onDelete: "CASCADE",
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_webhook_subscription_active"),
      columns: ["organizationId", "state", "subscriptionId"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_webhook_subscription_state"),
        expression: `${quotedColumn(namespace, "state")} IN ('ACTIVE', 'DISABLED')`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_webhook_subscription_version"),
        expression: `${quotedColumn(namespace, "current_secret_version")} >= 1 AND `
          + `${quotedColumn(namespace, "current_secret_version")} <= ${maximumSafeIntegerSql}`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_webhook_subscription_previous"),
        expression: `((${quotedColumn(namespace, "previous_secret_reference")} IS NULL AND `
          + `${quotedColumn(namespace, "previous_secret_key_id")} IS NULL AND `
          + `${quotedColumn(namespace, "previous_secret_version")} IS NULL AND `
          + `${quotedColumn(namespace, "previous_secret_valid_until")} IS NULL) OR (`
          + `${quotedColumn(namespace, "previous_secret_reference")} IS NOT NULL AND `
          + `${quotedColumn(namespace, "previous_secret_key_id")} IS NOT NULL AND `
          + `${quotedColumn(namespace, "previous_secret_version")} >= 1 AND `
          + `${quotedColumn(namespace, "previous_secret_version")} < ${quotedColumn(namespace, "current_secret_version")} AND `
          + `${quotedColumn(namespace, "previous_secret_valid_until")} IS NOT NULL))`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_webhook_subscription_lifecycle"),
        expression: `((${quotedColumn(namespace, "state")} = 'ACTIVE' AND `
          + `${quotedColumn(namespace, "disabled_at")} IS NULL) OR (`
          + `${quotedColumn(namespace, "state")} = 'DISABLED' AND `
          + `${quotedColumn(namespace, "disabled_at")} IS NOT NULL))`,
      },
    ],
  });
}
