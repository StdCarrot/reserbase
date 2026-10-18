import type { QueryRunner } from "typeorm";

import { bookingBaseTableName } from "../entities/booking.js";
import { organizationBaseTableName } from "../entities/organization.js";
import { paymentIntentBaseTableName } from "../entities/payment-intent.js";
import { refundIntentBaseTableName } from "../entities/refund-intent.js";
import { tenancySchemaObjectName } from "../entities/tenancy-schema.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import {
  paymentIntentV1CheckExpressions,
  refundIntentV1CheckExpressions,
} from "./payments-schema-v1.js";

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

function engine(namespace: DatabaseNamespace) {
  return namespace.dialect === "mysql" ? " ENGINE=InnoDB" : "";
}

export async function upPayments(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  const q = (value: string) => quote(namespace, value);
  const payment = table(namespace, paymentIntentBaseTableName);
  const refund = table(namespace, refundIntentBaseTableName);
  const organization = table(namespace, organizationBaseTableName);
  const booking = table(namespace, bookingBaseTableName);
  const timestamp = timestampType(namespace);
  const paymentChecks = paymentIntentV1CheckExpressions(namespace);
  const refundChecks = refundIntentV1CheckExpressions(namespace);

  await queryRunner.query(
    `CREATE TABLE ${payment} (`
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("payment_intent_id")} varchar(64) NOT NULL, `
      + `${q("booking_id")} varchar(64) NOT NULL, `
      + `${q("amount_minor")} decimal(46,30) NOT NULL, `
      + `${q("currency")} varchar(3) NOT NULL, `
      + `${q("payment_requirement_id")} varchar(64) NOT NULL, `
      + `${q("refund_policy")} varchar(24) NOT NULL, `
      + `${q("state")} varchar(24) NOT NULL, `
      + `${q("provider_reference")} varchar(255) NULL, `
      + `${q("last_provider_sequence")} decimal(46,30) NOT NULL, `
      + `${q("last_provider_event_id")} varchar(128) NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("updated_at")} ${timestamp} NOT NULL, `
      + `${q("captured_at")} ${timestamp} NULL, `
      + `${q("cancelled_at")} ${timestamp} NULL, `
      + `${q("failed_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_payment_intent"))} PRIMARY KEY (${q("organization_id")}, ${q("payment_intent_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "uq_payment_intent_booking"))} UNIQUE (${q("organization_id")}, ${q("booking_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_payment_intent_org"))} FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_payment_intent_booking"))} FOREIGN KEY (${q("organization_id")}, ${q("booking_id")}) REFERENCES ${booking} (${q("organization_id")}, ${q("booking_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_payment_intent_amount"))} CHECK (${paymentChecks.amount}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_payment_intent_sequence"))} CHECK (${paymentChecks.sequence}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_payment_intent_currency"))} CHECK (${paymentChecks.currency}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_payment_intent_refund_policy"))} CHECK (${paymentChecks.refundPolicy}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_payment_intent_state"))} CHECK (${paymentChecks.state}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_payment_intent_lifecycle"))} CHECK (${paymentChecks.lifecycle})`
      + `)${engine(namespace)}`,
  );

  await queryRunner.query(
    `CREATE TABLE ${refund} (`
      + `${q("organization_id")} varchar(64) NOT NULL, `
      + `${q("refund_intent_id")} varchar(64) NOT NULL, `
      + `${q("payment_intent_id")} varchar(64) NOT NULL, `
      + `${q("booking_id")} varchar(64) NOT NULL, `
      + `${q("amount_minor")} decimal(46,30) NOT NULL, `
      + `${q("currency")} varchar(3) NOT NULL, `
      + `${q("mode")} varchar(8) NOT NULL, `
      + `${q("state")} varchar(24) NOT NULL, `
      + `${q("provider_reference")} varchar(255) NULL, `
      + `${q("last_provider_sequence")} decimal(46,30) NOT NULL, `
      + `${q("last_provider_event_id")} varchar(128) NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("updated_at")} ${timestamp} NOT NULL, `
      + `${q("succeeded_at")} ${timestamp} NULL, `
      + `${q("failed_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_refund_intent"))} PRIMARY KEY (${q("organization_id")}, ${q("refund_intent_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_refund_intent_org"))} FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_refund_intent_payment"))} FOREIGN KEY (${q("organization_id")}, ${q("payment_intent_id")}) REFERENCES ${payment} (${q("organization_id")}, ${q("payment_intent_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_refund_intent_booking"))} FOREIGN KEY (${q("organization_id")}, ${q("booking_id")}) REFERENCES ${booking} (${q("organization_id")}, ${q("booking_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_refund_intent_amount"))} CHECK (${refundChecks.amount}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_refund_intent_sequence"))} CHECK (${refundChecks.sequence}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_refund_intent_currency"))} CHECK (${refundChecks.currency}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_refund_intent_mode"))} CHECK (${refundChecks.mode}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_refund_intent_state"))} CHECK (${refundChecks.state}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_refund_intent_lifecycle"))} CHECK (${refundChecks.lifecycle})`
      + `)${engine(namespace)}`,
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_refund_intent_payment"))} ON ${refund} (`
      + `${q("organization_id")}, ${q("payment_intent_id")}, ${q("state")}, ${q("refund_intent_id")})`,
  );
}

export async function downPayments(
  queryRunner: QueryRunner,
  namespace: DatabaseNamespace,
) {
  await queryRunner.query(`DROP TABLE ${table(namespace, refundIntentBaseTableName)}`);
  await queryRunner.query(`DROP TABLE ${table(namespace, paymentIntentBaseTableName)}`);
}
