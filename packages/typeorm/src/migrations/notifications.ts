import type { QueryRunner } from "typeorm";

import { notificationDeliveryBaseTableName } from "../entities/notification-delivery.js";
import { notificationTemplateBaseTableName } from "../entities/notification-template.js";
import { organizationBaseTableName } from "../entities/organization.js";
import { outboxRecordBaseTableName } from "../entities/outbox-record.js";
import { tenancySchemaObjectName } from "../entities/tenancy-schema.js";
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

export async function upNotifications(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  const q = (value: string) => quote(namespace, value);
  const template = table(namespace, notificationTemplateBaseTableName);
  const delivery = table(namespace, notificationDeliveryBaseTableName);
  const organization = table(namespace, organizationBaseTableName);
  const outbox = table(namespace, outboxRecordBaseTableName);
  const timestamp = timestampType(namespace);
  const text = textType(namespace);

  await queryRunner.query(
    `CREATE TABLE ${template} (`
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("template_id")} varchar(64) NOT NULL, `
      + `${q("event_type")} varchar(128) NOT NULL, `
      + `${q("locale")} varchar(35) NOT NULL, `
      + `${q("revision")} decimal(46,30) NOT NULL, `
      + `${q("lifecycle_state")} varchar(16) NOT NULL, `
      + `${q("subject")} varchar(1024) NOT NULL, `
      + `${q("text")} ${text} NOT NULL, `
      + `${q("html")} ${text} NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("updated_at")} ${timestamp} NOT NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_notification_template"))} PRIMARY KEY (${q("organization_id")}, ${q("template_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "uq_notification_template_locale"))} UNIQUE (${q("organization_id")}, ${q("event_type")}, ${q("locale")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_notification_template_org"))} FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_notification_template_revision"))} CHECK (${q("revision")} >= 1 AND ${q("revision")} <= 9007199254740991), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_notification_template_state"))} CHECK (${q("lifecycle_state")} IN ('ACTIVE', 'INACTIVE')))`
      + engine(namespace),
  );

  await queryRunner.query(
    `CREATE TABLE ${delivery} (`
      + `${q("delivery_id")} varchar(64) NOT NULL, `
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("event_id")} varchar(64) NOT NULL, `
      + `${q("channel")} varchar(16) NOT NULL, `
      + `${q("stable_recipient_id")} varchar(128) NOT NULL, `
      + `${q("address")} varchar(320) NOT NULL, `
      + `${q("locale")} varchar(35) NOT NULL, `
      + `${q("template_id")} varchar(64) NOT NULL, `
      + `${q("template_event_type")} varchar(128) NOT NULL, `
      + `${q("template_locale")} varchar(35) NOT NULL, `
      + `${q("template_revision")} decimal(46,30) NOT NULL, `
      + `${q("subject")} varchar(255) NOT NULL, `
      + `${q("text")} ${text} NOT NULL, `
      + `${q("html")} ${text} NULL, `
      + `${q("message_id")} varchar(128) NOT NULL, `
      + `${q("state")} varchar(16) NOT NULL, `
      + `${q("attempt_count")} decimal(46,30) NOT NULL, `
      + `${q("failure_code")} varchar(128) NULL, `
      + `${q("failure_message")} varchar(1024) NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("updated_at")} ${timestamp} NOT NULL, `
      + `${q("delivered_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_notification_delivery"))} PRIMARY KEY (${q("delivery_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "uq_notification_delivery_recipient"))} UNIQUE (${q("event_id")}, ${q("channel")}, ${q("stable_recipient_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "uq_notification_delivery_message"))} UNIQUE (${q("message_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_notification_delivery_org"))} FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_notification_delivery_event"))} FOREIGN KEY (${q("event_id")}) REFERENCES ${outbox} (${q("event_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_notification_delivery_channel"))} CHECK (${q("channel")} = 'SMTP'), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_notification_delivery_state"))} CHECK (${q("state")} IN ('PENDING', 'DELIVERED')), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_notification_delivery_attempt"))} CHECK (${q("attempt_count")} >= 0 AND ${q("attempt_count")} <= 9007199254740991), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_notification_delivery_revision"))} CHECK (${q("template_revision")} >= 1 AND ${q("template_revision")} <= 9007199254740991), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_notification_delivery_failure"))} CHECK ((${q("failure_code")} IS NULL AND ${q("failure_message")} IS NULL) OR (${q("failure_code")} IS NOT NULL AND ${q("failure_message")} IS NOT NULL)), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_notification_delivery_lifecycle"))} CHECK ((${q("state")} = 'PENDING' AND ${q("delivered_at")} IS NULL) OR (${q("state")} = 'DELIVERED' AND ${q("delivered_at")} IS NOT NULL AND ${q("failure_code")} IS NULL AND ${q("failure_message")} IS NULL)))`
      + engine(namespace),
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_notification_delivery_pending"))} ON ${delivery} (`
      + `${q("state")}, ${q("event_id")}, ${q("delivery_id")})`,
  );
}

export async function downNotifications(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  await queryRunner.query(
    `DROP TABLE ${table(namespace, notificationDeliveryBaseTableName)}`,
  );
  await queryRunner.query(
    `DROP TABLE ${table(namespace, notificationTemplateBaseTableName)}`,
  );
}
