import type { JsonCompatibleValue, OutboxState } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  OUTBOX_RECORD_V1_CLAIM_INDEX,
  outboxRecordV1CheckExpressions,
} from "../migrations/outbox-schema-v1.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import {
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type OutboxRecordRow = Readonly<{
  eventId: string;
  schemaVersion: number;
  eventType: string;
  scopeKind: "SYSTEM" | "ORGANIZATION";
  organizationId: string | null;
  aggregateType: string;
  aggregateId: string;
  payload: string;
  jobId: string;
  occurredAt: Date;
  availableAt: Date;
  originalDelaySeconds: number | null;
  createdAt: Date;
  state: OutboxState;
  attemptLimit: number;
  attemptCount: number;
  cycleAttemptCount: number;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  completedAt: Date | null;
}>;

export const outboxRecordEntityName = "ReserbaseOutboxRecord";
export const outboxRecordBaseTableName = "outbox_record";
export const MAX_OUTBOX_PAYLOAD_BYTES = 16 * 1_024;

const integerTransformer = {
  to(value: number) { return value; },
  from(value: unknown) { return Number(value); },
};

export function createOutboxRecordEntity(namespace: DatabaseNamespace) {
  const checks = outboxRecordV1CheckExpressions(namespace);
  const primaryKeyConstraintName = tenancySchemaObjectName(
    namespace,
    "pk_outbox",
  );
  return new EntitySchema<OutboxRecordRow>({
    name: outboxRecordEntityName,
    tableName: namespaceTableName(namespace, outboxRecordBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      eventId: { name: "event_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      schemaVersion: { name: "schema_version", type: "decimal", precision: 10, scale: 0, transformer: integerTransformer },
      eventType: { name: "event_type", type: String, length: 128 },
      scopeKind: { name: "scope_kind", type: String, length: 16 },
      organizationId: { name: "organization_id", type: String, length: 64, nullable: true },
      aggregateType: { name: "aggregate_type", type: String, length: 128 },
      aggregateId: { name: "aggregate_id", type: String, length: 64 },
      payload: { type: namespace.dialect === "mysql" ? "longtext" : "text" },
      jobId: { name: "job_id", type: String, length: 128 },
      occurredAt: { name: "occurred_at", ...timestampColumnOptions(namespace) },
      availableAt: { name: "available_at", ...timestampColumnOptions(namespace) },
      originalDelaySeconds: { name: "original_delay_seconds", type: Number, nullable: true },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      state: { type: String, length: 16 },
      attemptLimit: { name: "attempt_limit", type: "decimal", precision: 10, scale: 0, transformer: integerTransformer },
      attemptCount: { name: "attempt_count", type: "decimal", precision: 10, scale: 0, transformer: integerTransformer },
      cycleAttemptCount: { name: "cycle_attempt_count", type: "decimal", precision: 10, scale: 0, transformer: integerTransformer },
      leaseOwner: { name: "lease_owner", type: String, length: 128, nullable: true },
      leaseToken: { name: "lease_token", type: String, length: 64, nullable: true },
      leaseExpiresAt: { name: "lease_expires_at", ...timestampColumnOptions(namespace), nullable: true },
      completedAt: { name: "completed_at", ...timestampColumnOptions(namespace), nullable: true },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_outbox_org"),
      target: organizationEntityName,
      columnNames: ["organizationId"],
      referencedColumnNames: ["organizationId"],
      onDelete: "CASCADE",
    }],
    checks: [
      { name: tenancySchemaObjectName(namespace, "ck_outbox_scope"), expression: checks.scope },
      { name: tenancySchemaObjectName(namespace, "ck_outbox_state"), expression: checks.state },
      { name: tenancySchemaObjectName(namespace, "ck_outbox_schema_version"), expression: checks.schemaVersion },
      { name: tenancySchemaObjectName(namespace, "ck_outbox_attempts"), expression: checks.attempts },
      { name: tenancySchemaObjectName(namespace, "ck_outbox_lifecycle"), expression: checks.lifecycle },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_outbox_claim"),
      columns: OUTBOX_RECORD_V1_CLAIM_INDEX.map(([propertyName]) => (
        propertyName
      )),
    }],
  });
}

export type StoredOutboxPayload = JsonCompatibleValue;
