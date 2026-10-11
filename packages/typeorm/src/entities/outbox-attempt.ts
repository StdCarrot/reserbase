import type { OutboxFailureClassification } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import { outboxAttemptV1CheckExpressions } from "../migrations/outbox-schema-v1.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { outboxRecordEntityName } from "./outbox-record.js";
import { tenancySchemaObjectName, timestampColumnOptions } from "./tenancy-schema.js";

export type OutboxAttemptRow = Readonly<{
  eventId: string;
  attemptNumber: number;
  leaseOwner: string;
  leaseToken: string;
  startedAt: Date;
  completedAt: Date | null;
  outcome: "STARTED" | "SUCCEEDED" | "RETRY" | "DEAD_LETTER";
  classification: OutboxFailureClassification | null;
  errorCode: string | null;
  errorMessage: string | null;
}>;

export const outboxAttemptEntityName = "ReserbaseOutboxAttempt";
export const outboxAttemptBaseTableName = "outbox_attempt";

const integerTransformer = {
  to(value: number) { return value; },
  from(value: unknown) { return Number(value); },
};

export function createOutboxAttemptEntity(namespace: DatabaseNamespace) {
  const checks = outboxAttemptV1CheckExpressions(namespace);
  const primaryKeyConstraintName = tenancySchemaObjectName(
    namespace,
    "pk_outbox_attempt",
  );
  return new EntitySchema<OutboxAttemptRow>({
    name: outboxAttemptEntityName,
    tableName: namespaceTableName(namespace, outboxAttemptBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      eventId: { name: "event_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      attemptNumber: { name: "attempt_number", type: "decimal", precision: 10, scale: 0, primary: true, primaryKeyConstraintName, transformer: integerTransformer },
      leaseOwner: { name: "lease_owner", type: String, length: 128 },
      leaseToken: { name: "lease_token", type: String, length: 64 },
      startedAt: { name: "started_at", ...timestampColumnOptions(namespace) },
      completedAt: { name: "completed_at", ...timestampColumnOptions(namespace), nullable: true },
      outcome: { type: String, length: 16 },
      classification: { type: String, length: 16, nullable: true },
      errorCode: { name: "error_code", type: String, length: 128, nullable: true },
      errorMessage: { name: "error_message", type: String, length: 1_024, nullable: true },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_outbox_attempt_event"),
      target: outboxRecordEntityName,
      columnNames: ["eventId"],
      referencedColumnNames: ["eventId"],
      onDelete: "CASCADE",
    }],
    checks: [
      { name: tenancySchemaObjectName(namespace, "ck_outbox_attempt_number"), expression: checks.attemptNumber },
      { name: tenancySchemaObjectName(namespace, "ck_outbox_attempt_outcome"), expression: checks.outcome },
      { name: tenancySchemaObjectName(namespace, "ck_outbox_attempt_classification"), expression: checks.classification },
      { name: tenancySchemaObjectName(namespace, "ck_outbox_attempt_result"), expression: checks.result },
    ],
  });
}
