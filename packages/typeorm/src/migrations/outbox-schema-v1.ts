import type { DatabaseNamespace } from "../namespace.js";
import {
  enumCheckExpression,
  maximumSafeIntegerSql,
  quotedColumn,
} from "../entities/tenancy-schema.js";

function indexColumn(propertyName: string, databaseName: string) {
  return Object.freeze([propertyName, databaseName] as const);
}

export const OUTBOX_RECORD_V1_CLAIM_INDEX = Object.freeze([
  indexColumn("jobId", "job_id"),
  indexColumn("state", "state"),
  indexColumn("availableAt", "available_at"),
  indexColumn("createdAt", "created_at"),
  indexColumn("eventId", "event_id"),
  indexColumn("leaseExpiresAt", "lease_expires_at"),
]);

export const OCCURRENCE_TEMPLATE_V1_MATERIALIZE_INDEX = Object.freeze([
  indexColumn("lifecycleState", "lifecycle_state"),
  indexColumn("nextMaterializeAt", "next_materialize_at"),
  indexColumn("organizationId", "organization_id"),
  indexColumn("occurrenceTemplateId", "occurrence_template_id"),
  indexColumn("revision", "revision"),
]);

export const OCCURRENCE_MATERIALIZATION_V1_LOCAL_DATE_INDEX = Object.freeze([
  indexColumn("organizationId", "organization_id"),
  indexColumn("occurrenceTemplateId", "occurrence_template_id"),
  indexColumn("revision", "revision"),
  indexColumn("localDate", "local_date"),
]);

function boundedIntegerExpression(
  namespace: DatabaseNamespace,
  columnName: string,
  minimum: number,
  maximum: number | string,
) {
  const column = quotedColumn(namespace, columnName);
  const integral = namespace.dialect === "sqlite"
    ? `typeof(${column}) = 'integer'`
    : namespace.dialect === "postgres"
      ? `${column} = trunc(${column})`
      : `${column} = FLOOR(${column})`;
  return `${integral} AND ${column} BETWEEN ${minimum} AND ${maximum}`;
}

export function outboxRecordV1CheckExpressions(
  namespace: DatabaseNamespace,
) {
  const state = quotedColumn(namespace, "state");
  const organizationId = quotedColumn(namespace, "organization_id");
  const leaseOwner = quotedColumn(namespace, "lease_owner");
  const leaseToken = quotedColumn(namespace, "lease_token");
  const leaseExpiresAt = quotedColumn(namespace, "lease_expires_at");
  const completedAt = quotedColumn(namespace, "completed_at");
  const attemptLimit = quotedColumn(namespace, "attempt_limit");
  const attemptCount = quotedColumn(namespace, "attempt_count");
  const cycleAttemptCount = quotedColumn(namespace, "cycle_attempt_count");
  return Object.freeze({
    scope: `((${quotedColumn(namespace, "scope_kind")} = 'SYSTEM' AND ${organizationId} IS NULL) OR (${quotedColumn(namespace, "scope_kind")} = 'ORGANIZATION' AND ${organizationId} IS NOT NULL))`,
    state: enumCheckExpression(namespace, "state", [
      "AVAILABLE",
      "LEASED",
      "COMPLETED",
      "DEAD_LETTER",
    ]),
    schemaVersion: boundedIntegerExpression(
      namespace,
      "schema_version",
      1,
      1_000,
    ),
    attempts: `(${boundedIntegerExpression(namespace, "attempt_limit", 1, 100)}) AND (${boundedIntegerExpression(namespace, "attempt_count", 0, 9_999_999_999)}) AND (${boundedIntegerExpression(namespace, "cycle_attempt_count", 0, 100)}) AND ${cycleAttemptCount} <= ${attemptLimit} AND ${attemptCount} >= ${cycleAttemptCount}`,
    lifecycle: `((${state} = 'LEASED' AND ${leaseOwner} IS NOT NULL AND ${leaseToken} IS NOT NULL AND ${leaseExpiresAt} IS NOT NULL AND ${completedAt} IS NULL) OR (${state} = 'COMPLETED' AND ${leaseOwner} IS NULL AND ${leaseToken} IS NULL AND ${leaseExpiresAt} IS NULL AND ${completedAt} IS NOT NULL) OR (${state} IN ('AVAILABLE', 'DEAD_LETTER') AND ${leaseOwner} IS NULL AND ${leaseToken} IS NULL AND ${leaseExpiresAt} IS NULL AND ${completedAt} IS NULL))`,
  });
}

export function outboxAttemptV1CheckExpressions(
  namespace: DatabaseNamespace,
) {
  const attemptNumber = quotedColumn(namespace, "attempt_number");
  const outcome = quotedColumn(namespace, "outcome");
  const completedAt = quotedColumn(namespace, "completed_at");
  const classification = quotedColumn(namespace, "classification");
  const errorCode = quotedColumn(namespace, "error_code");
  const errorMessage = quotedColumn(namespace, "error_message");
  return Object.freeze({
    attemptNumber: boundedIntegerExpression(
      namespace,
      "attempt_number",
      1,
      9_999_999_999,
    ),
    outcome: enumCheckExpression(namespace, "outcome", [
      "STARTED",
      "SUCCEEDED",
      "RETRY",
      "DEAD_LETTER",
    ]),
    classification: `${classification} IS NULL OR ${classification} IN ('TRANSIENT', 'PERMANENT')`,
    result: `((${outcome} = 'STARTED' AND ${completedAt} IS NULL AND ${classification} IS NULL AND ${errorCode} IS NULL AND ${errorMessage} IS NULL) OR (${outcome} = 'SUCCEEDED' AND ${completedAt} IS NOT NULL AND ${classification} IS NULL AND ${errorCode} IS NULL AND ${errorMessage} IS NULL) OR (${outcome} IN ('RETRY', 'DEAD_LETTER') AND ${completedAt} IS NOT NULL AND ${classification} IS NOT NULL AND ${errorCode} IS NOT NULL AND ${errorMessage} IS NOT NULL))`,
  });
}

export function occurrenceTemplateV1CheckExpressions(
  namespace: DatabaseNamespace,
) {
  const capacityState = quotedColumn(namespace, "capacity_state");
  const capacity = quotedColumn(namespace, "capacity");
  return Object.freeze({
    lifecycle: enumCheckExpression(namespace, "lifecycle_state", [
      "PUBLISHED",
      "RETIRED",
    ]),
    capacity: `((${capacityState} = 'FINITE' AND ${capacity} IS NOT NULL AND ${capacity} >= 1) OR (${capacityState} = 'UNLIMITED' AND ${capacity} IS NULL))`,
    revision: boundedIntegerExpression(namespace, "revision", 1, 1_000_000),
    duration: boundedIntegerExpression(namespace, "duration_minutes", 1, 10_080),
    interval: boundedIntegerExpression(namespace, "interval_weeks", 1, 52),
    finiteCapacity: `${capacity} IS NULL OR (${boundedIntegerExpression(namespace, "capacity", 1, maximumSafeIntegerSql)})`,
  });
}
