import type { QueryRunner } from "typeorm";

import { organizationBaseTableName } from "../entities/organization.js";
import { outboxRecordBaseTableName } from "../entities/outbox-record.js";
import { tenancySchemaObjectName } from "../entities/tenancy-schema.js";
import { webhookDeliveryBaseTableName } from "../entities/webhook-delivery.js";
import { webhookSubscriptionBaseTableName } from "../entities/webhook-subscription.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";

function quote(namespace: DatabaseNamespace, identifier: string) {
  const delimiter = namespace.dialect === "mysql" ? "`" : "\"";
  return delimiter + identifier.replaceAll(delimiter, delimiter + delimiter) + delimiter;
}

function table(namespace: DatabaseNamespace, baseName: string) {
  const physical = quote(namespace, namespaceTableName(namespace, baseName));
  if (namespace.strategy === "schema") {
    return `${quote(namespace, namespace.schema)}.${physical}`;
  }
  if (namespace.strategy === "database") {
    return `${quote(namespace, namespace.database)}.${physical}`;
  }
  return physical;
}

function timestampType(namespace: DatabaseNamespace) {
  return namespace.dialect === "postgres"
    ? "timestamptz"
    : namespace.dialect === "mysql" ? "datetime(3)" : "datetime";
}

function textType(namespace: DatabaseNamespace) {
  return namespace.dialect === "mysql" ? "longtext" : "text";
}

function engine(namespace: DatabaseNamespace) {
  return namespace.dialect === "mysql" ? " ENGINE=InnoDB" : "";
}

export async function upWebhooks(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  const q = (value: string) => quote(namespace, value);
  const subscription = table(namespace, webhookSubscriptionBaseTableName);
  const delivery = table(namespace, webhookDeliveryBaseTableName);
  const organization = table(namespace, organizationBaseTableName);
  const outbox = table(namespace, outboxRecordBaseTableName);
  const timestamp = timestampType(namespace);
  const text = textType(namespace);

  await queryRunner.query(
    `CREATE TABLE ${subscription} (`
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("subscription_id")} varchar(64) NOT NULL, `
      + `${q("endpoint_url")} varchar(2048) NOT NULL, `
      + `${q("event_types")} ${text} NOT NULL, `
      + `${q("state")} varchar(16) NOT NULL, `
      + `${q("current_secret_reference")} varchar(512) NOT NULL, `
      + `${q("current_secret_key_id")} varchar(128) NOT NULL, `
      + `${q("current_secret_version")} decimal(46,30) NOT NULL, `
      + `${q("previous_secret_reference")} varchar(512) NULL, `
      + `${q("previous_secret_key_id")} varchar(128) NULL, `
      + `${q("previous_secret_version")} decimal(46,30) NULL, `
      + `${q("previous_secret_valid_until")} ${timestamp} NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("updated_at")} ${timestamp} NOT NULL, `
      + `${q("disabled_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_webhook_subscription"))} PRIMARY KEY (${q("organization_id")}, ${q("subscription_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_webhook_subscription_org"))} FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_webhook_subscription_state"))} CHECK (${q("state")} IN ('ACTIVE', 'DISABLED')), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_webhook_subscription_version"))} CHECK (${q("current_secret_version")} >= 1 AND ${q("current_secret_version")} <= 9007199254740991), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_webhook_subscription_previous"))} CHECK ((${q("previous_secret_reference")} IS NULL AND ${q("previous_secret_key_id")} IS NULL AND ${q("previous_secret_version")} IS NULL AND ${q("previous_secret_valid_until")} IS NULL) OR (${q("previous_secret_reference")} IS NOT NULL AND ${q("previous_secret_key_id")} IS NOT NULL AND ${q("previous_secret_version")} >= 1 AND ${q("previous_secret_version")} < ${q("current_secret_version")} AND ${q("previous_secret_valid_until")} IS NOT NULL)), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_webhook_subscription_lifecycle"))} CHECK ((${q("state")} = 'ACTIVE' AND ${q("disabled_at")} IS NULL) OR (${q("state")} = 'DISABLED' AND ${q("disabled_at")} IS NOT NULL)))`
      + engine(namespace),
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_webhook_subscription_active"))} ON ${subscription} (`
      + `${q("organization_id")}, ${q("state")}, ${q("subscription_id")})`,
  );

  await queryRunner.query(
    `CREATE TABLE ${delivery} (`
      + `${q("delivery_id")} varchar(64) NOT NULL, `
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("event_id")} varchar(64) NOT NULL, `
      + `${q("subscription_id")} varchar(64) NOT NULL, `
      + `${q("endpoint_url")} varchar(2048) NOT NULL, `
      + `${q("event_type")} varchar(128) NOT NULL, `
      + `${q("event_created_at")} ${timestamp} NOT NULL, `
      + `${q("state")} varchar(16) NOT NULL, `
      + `${q("attempt_count")} decimal(46,30) NOT NULL, `
      + `${q("response_status")} decimal(3,0) NULL, `
      + `${q("response_content_type")} varchar(255) NULL, `
      + `${q("response_bytes")} decimal(46,30) NULL, `
      + `${q("duration_milliseconds")} decimal(46,30) NULL, `
      + `${q("failure_code")} varchar(128) NULL, `
      + `${q("failure_message")} varchar(1024) NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("updated_at")} ${timestamp} NOT NULL, `
      + `${q("delivered_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_webhook_delivery"))} PRIMARY KEY (${q("delivery_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "uq_webhook_delivery_target"))} UNIQUE (${q("event_id")}, ${q("subscription_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_webhook_delivery_org"))} FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_webhook_delivery_event"))} FOREIGN KEY (${q("event_id")}) REFERENCES ${outbox} (${q("event_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_webhook_delivery_subscription"))} FOREIGN KEY (${q("organization_id")}, ${q("subscription_id")}) REFERENCES ${subscription} (${q("organization_id")}, ${q("subscription_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_webhook_delivery_state"))} CHECK (${q("state")} IN ('PENDING', 'DELIVERED')), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_webhook_delivery_attempt"))} CHECK (${q("attempt_count")} >= 0 AND ${q("attempt_count")} <= 9007199254740991), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_webhook_delivery_response"))} CHECK ((${q("response_status")} IS NULL AND ${q("response_content_type")} IS NULL AND ${q("response_bytes")} IS NULL AND ${q("duration_milliseconds")} IS NULL) OR (${q("response_status")} BETWEEN 100 AND 599 AND ${q("response_bytes")} >= 0 AND ${q("duration_milliseconds")} BETWEEN 0 AND 60000)), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_webhook_delivery_failure"))} CHECK ((${q("failure_code")} IS NULL AND ${q("failure_message")} IS NULL) OR (${q("failure_code")} IS NOT NULL AND ${q("failure_message")} IS NOT NULL)), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_webhook_delivery_lifecycle"))} CHECK ((${q("state")} = 'PENDING' AND ${q("delivered_at")} IS NULL) OR (${q("state")} = 'DELIVERED' AND ${q("delivered_at")} IS NOT NULL AND ${q("failure_code")} IS NULL AND ${q("failure_message")} IS NULL)))`
      + engine(namespace),
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_webhook_delivery_inspection"))} ON ${delivery} (`
      + `${q("organization_id")}, ${q("subscription_id")}, ${q("created_at")}, ${q("delivery_id")})`,
  );
}

export async function downWebhooks(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  await queryRunner.query(
    `DROP TABLE ${table(namespace, webhookDeliveryBaseTableName)}`,
  );
  await queryRunner.query(
    `DROP TABLE ${table(namespace, webhookSubscriptionBaseTableName)}`,
  );
}
