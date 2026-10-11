import type { QueryRunner } from "typeorm";

import { organizationBaseTableName } from "../entities/organization.js";
import { occurrenceBaseTableName } from "../entities/occurrence.js";
import { occurrenceTemplateBaseTableName } from "../entities/occurrence-template.js";
import { occurrenceTemplateMaterializationBaseTableName } from "../entities/occurrence-template-materialization.js";
import { scopeNodeBaseTableName } from "../entities/scope-node.js";
import { serviceOfferingBaseTableName } from "../entities/service-offering.js";
import { outboxAttemptBaseTableName } from "../entities/outbox-attempt.js";
import { outboxRecordBaseTableName } from "../entities/outbox-record.js";
import { tenancySchemaObjectName } from "../entities/tenancy-schema.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import {
  OCCURRENCE_MATERIALIZATION_V1_LOCAL_DATE_INDEX,
  OCCURRENCE_TEMPLATE_V1_MATERIALIZE_INDEX,
  OUTBOX_RECORD_V1_CLAIM_INDEX,
  occurrenceTemplateV1CheckExpressions,
  outboxAttemptV1CheckExpressions,
  outboxRecordV1CheckExpressions,
} from "./outbox-schema-v1.js";

function quote(namespace: DatabaseNamespace, identifier: string) {
  const delimiter = namespace.dialect === "mysql" ? "`" : "\"";
  return delimiter + identifier.replaceAll(delimiter, delimiter + delimiter) + delimiter;
}

function table(namespace: DatabaseNamespace, baseName: string) {
  const physical = quote(namespace, namespaceTableName(namespace, baseName));
  if (namespace.strategy === "schema") return `${quote(namespace, namespace.schema)}.${physical}`;
  if (namespace.strategy === "database") return `${quote(namespace, namespace.database)}.${physical}`;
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

export async function upOutbox(queryRunner: QueryRunner, namespace: DatabaseNamespace) {
  const q = (value: string) => quote(namespace, value);
  const record = table(namespace, outboxRecordBaseTableName);
  const attempt = table(namespace, outboxAttemptBaseTableName);
  const organization = table(namespace, organizationBaseTableName);
  const occurrence = table(namespace, occurrenceBaseTableName);
  const template = table(namespace, occurrenceTemplateBaseTableName);
  const materialization = table(namespace, occurrenceTemplateMaterializationBaseTableName);
  const offering = table(namespace, serviceOfferingBaseTableName);
  const scope = table(namespace, scopeNodeBaseTableName);
  const timestamp = timestampType(namespace);
  const recordChecks = outboxRecordV1CheckExpressions(namespace);
  const attemptChecks = outboxAttemptV1CheckExpressions(namespace);
  const templateChecks = occurrenceTemplateV1CheckExpressions(namespace);
  await queryRunner.query(
    `CREATE TABLE ${record} (`
      + `${q("event_id")} varchar(64) NOT NULL, `
      + `${q("schema_version")} decimal(10,0) NOT NULL, `
      + `${q("event_type")} varchar(128) NOT NULL, `
      + `${q("scope_kind")} varchar(16) NOT NULL, `
      + `${q("organization_id")} varchar(64) NULL, `
      + `${q("aggregate_type")} varchar(128) NOT NULL, `
      + `${q("aggregate_id")} varchar(64) NOT NULL, `
      + `${q("payload")} ${textType(namespace)} NOT NULL, `
      + `${q("job_id")} varchar(128) NOT NULL, `
      + `${q("occurred_at")} ${timestamp} NOT NULL, `
      + `${q("available_at")} ${timestamp} NOT NULL, `
      + `${q("created_at")} ${timestamp} NOT NULL, `
      + `${q("state")} varchar(16) NOT NULL, `
      + `${q("attempt_limit")} decimal(10,0) NOT NULL, `
      + `${q("attempt_count")} decimal(10,0) NOT NULL, `
      + `${q("cycle_attempt_count")} decimal(10,0) NOT NULL, `
      + `${q("lease_owner")} varchar(128) NULL, `
      + `${q("lease_token")} varchar(64) NULL, `
      + `${q("lease_expires_at")} ${timestamp} NULL, `
      + `${q("completed_at")} ${timestamp} NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_outbox"))} PRIMARY KEY (${q("event_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_outbox_org"))} FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_outbox_scope"))} CHECK (${recordChecks.scope}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_outbox_state"))} CHECK (${recordChecks.state}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_outbox_schema_version"))} CHECK (${recordChecks.schemaVersion}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_outbox_attempts"))} CHECK (${recordChecks.attempts}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_outbox_lifecycle"))} CHECK (${recordChecks.lifecycle}))`
      + engine(namespace),
  );
  await queryRunner.query(
    `CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_outbox_claim"))} ON ${record} (`
      + `${OUTBOX_RECORD_V1_CLAIM_INDEX.map(([, databaseName]) => (
        q(databaseName)
      )).join(", ")})`,
  );
  await queryRunner.query(
    `CREATE TABLE ${attempt} (`
      + `${q("event_id")} varchar(64) NOT NULL, `
      + `${q("attempt_number")} decimal(10,0) NOT NULL, `
      + `${q("lease_owner")} varchar(128) NOT NULL, `
      + `${q("lease_token")} varchar(64) NOT NULL, `
      + `${q("started_at")} ${timestamp} NOT NULL, `
      + `${q("completed_at")} ${timestamp} NULL, `
      + `${q("outcome")} varchar(16) NOT NULL, `
      + `${q("classification")} varchar(16) NULL, `
      + `${q("error_code")} varchar(128) NULL, `
      + `${q("error_message")} varchar(1024) NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_outbox_attempt"))} PRIMARY KEY (${q("event_id")}, ${q("attempt_number")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_outbox_attempt_event"))} FOREIGN KEY (${q("event_id")}) REFERENCES ${record} (${q("event_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_outbox_attempt_number"))} CHECK (${attemptChecks.attemptNumber}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_outbox_attempt_outcome"))} CHECK (${attemptChecks.outcome}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_outbox_attempt_classification"))} CHECK (${attemptChecks.classification}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_outbox_attempt_result"))} CHECK (${attemptChecks.result}))`
      + engine(namespace),
  );
  await queryRunner.query(
    `CREATE TABLE ${template} (`
      + `${q("organization_id")} varchar(64) NOT NULL, ${q("occurrence_template_id")} varchar(64) NOT NULL, ${q("revision")} decimal(46,30) NOT NULL, `
      + `${q("service_offering_id")} varchar(64) NOT NULL, ${q("scope_node_id")} varchar(64) NOT NULL, ${q("time_zone")} varchar(255) NOT NULL, `
      + `${q("first_local_date")} varchar(10) NOT NULL, ${q("effective_local_date")} varchar(10) NOT NULL, ${q("local_start_time")} varchar(5) NOT NULL, `
      + `${q("duration_minutes")} decimal(46,30) NOT NULL, ${q("interval_weeks")} decimal(46,30) NOT NULL, ${q("weekdays")} ${textType(namespace)} NOT NULL, `
      + `${q("capacity_state")} varchar(16) NOT NULL, ${q("capacity")} decimal(46,30) NULL, ${q("lifecycle_state")} varchar(16) NOT NULL, `
      + `${q("cursor_local_date")} varchar(10) NULL, ${q("next_materialize_at")} ${timestamp} NOT NULL, ${q("created_at")} ${timestamp} NOT NULL, ${q("updated_at")} ${timestamp} NOT NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_occ_template"))} PRIMARY KEY (${q("organization_id")}, ${q("occurrence_template_id")}, ${q("revision")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_occ_template_org"))} FOREIGN KEY (${q("organization_id")}) REFERENCES ${organization} (${q("organization_id")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_occ_template_offering"))} FOREIGN KEY (${q("organization_id")}, ${q("service_offering_id")}) REFERENCES ${offering} (${q("organization_id")}, ${q("service_offering_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_occ_template_scope"))} FOREIGN KEY (${q("organization_id")}, ${q("scope_node_id")}) REFERENCES ${scope} (${q("organization_id")}, ${q("scope_node_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_occ_template_lifecycle"))} CHECK (${templateChecks.lifecycle}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_occ_template_capacity"))} CHECK (${templateChecks.capacity}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_occ_template_revision"))} CHECK (${templateChecks.revision}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_occ_template_duration"))} CHECK (${templateChecks.duration}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_occ_template_interval"))} CHECK (${templateChecks.interval}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "ck_occ_template_finite_capacity"))} CHECK (${templateChecks.finiteCapacity}))`
      + engine(namespace),
  );
  await queryRunner.query(`CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_occ_template_materialize"))} ON ${template} (${OCCURRENCE_TEMPLATE_V1_MATERIALIZE_INDEX.map(([, databaseName]) => q(databaseName)).join(", ")})`);
  await queryRunner.query(
    `CREATE TABLE ${materialization} (`
      + `${q("organization_id")} varchar(64) NOT NULL, ${q("occurrence_template_id")} varchar(64) NOT NULL, ${q("revision")} decimal(46,30) NOT NULL, `
      + `${q("recurrence_identity")} varchar(255) NOT NULL, ${q("local_date")} varchar(10) NOT NULL, ${q("occurrence_id")} varchar(64) NOT NULL, ${q("materialized_at")} ${timestamp} NOT NULL, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "pk_occ_material"))} PRIMARY KEY (${q("organization_id")}, ${q("occurrence_template_id")}, ${q("revision")}, ${q("recurrence_identity")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "uq_occ_material_occurrence"))} UNIQUE (${q("organization_id")}, ${q("occurrence_id")}), `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_occ_material_template"))} FOREIGN KEY (${q("organization_id")}, ${q("occurrence_template_id")}, ${q("revision")}) REFERENCES ${template} (${q("organization_id")}, ${q("occurrence_template_id")}, ${q("revision")}) ON DELETE CASCADE, `
      + `CONSTRAINT ${q(tenancySchemaObjectName(namespace, "fk_occ_material_occurrence"))} FOREIGN KEY (${q("organization_id")}, ${q("occurrence_id")}) REFERENCES ${occurrence} (${q("organization_id")}, ${q("occurrence_id")}))`
      + engine(namespace),
  );
  await queryRunner.query(`CREATE INDEX ${q(tenancySchemaObjectName(namespace, "ix_occ_material_local_date"))} ON ${materialization} (${OCCURRENCE_MATERIALIZATION_V1_LOCAL_DATE_INDEX.map(([, databaseName]) => q(databaseName)).join(", ")})`);
}

export async function downOutbox(queryRunner: QueryRunner, namespace: DatabaseNamespace) {
  await queryRunner.query(`DROP TABLE ${table(namespace, occurrenceTemplateMaterializationBaseTableName)}`);
  await queryRunner.query(`DROP TABLE ${table(namespace, occurrenceTemplateBaseTableName)}`);
  await queryRunner.query(`DROP TABLE ${table(namespace, outboxAttemptBaseTableName)}`);
  await queryRunner.query(`DROP TABLE ${table(namespace, outboxRecordBaseTableName)}`);
}
