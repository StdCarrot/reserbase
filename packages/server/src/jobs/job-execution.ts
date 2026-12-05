import type {
  MaintenanceBatchResult,
  MaintenanceJobStore,
  OutboxStore,
} from "@reserbase/core";

import type { JobRegistry } from "./job-registry.js";
import {
  createJobRunner,
  validateJobLeaseCoversDeadline,
  type JobRunInput,
  type JobRunResult,
} from "./job-runner.js";
import {
  AUDIT_RETENTION_MAINTENANCE_JOB_ID,
  createAuditRetentionMaintenanceHandler,
} from "./handlers/audit-retention-maintenance.js";
import {
  CALENDAR_SYNC_CLEANUP_JOB_ID,
  createCalendarSyncCleanupHandler,
} from "./handlers/calendar-sync-cleanup.js";
import {
  EXPIRED_HOLD_CLEANUP_JOB_ID,
  createExpiredHoldCleanupHandler,
} from "./handlers/expired-hold-cleanup.js";
import {
  OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID,
  createOccurrenceTemplateMaterializationHandler,
} from "./handlers/occurrence-template-materialization.js";
import { boundedPositiveInteger } from "./handlers/handler-input.js";
import {
  absoluteJobDeadline,
  createAbsoluteJobDeadline,
  raceWithAbsoluteJobDeadline,
  requireAbsoluteJobDeadline,
} from "./job-deadline.js";

type MaintenanceBase = Readonly<{
  kind: "MAINTENANCE";
  batchSize: number;
  deadlineMilliseconds: number;
}>;

export type MaintenanceJobRunInput =
  | MaintenanceBase & Readonly<{ jobId: typeof EXPIRED_HOLD_CLEANUP_JOB_ID }>
  | MaintenanceBase & Readonly<{
      jobId: typeof OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID;
      forwardWindowSeconds: number;
    }>
  | MaintenanceBase & Readonly<{
      jobId: typeof CALENDAR_SYNC_CLEANUP_JOB_ID;
      retentionSeconds: number;
    }>
  | MaintenanceBase & Readonly<{
      jobId: typeof AUDIT_RETENTION_MAINTENANCE_JOB_ID;
      auditRetentionSeconds: number;
      idempotencyRetentionSeconds: number;
    }>;

export type DeliveryOutboxJobRunInput = JobRunInput & Readonly<{
  kind: "DELIVERY_OUTBOX";
}>;

export type BoundedJobRunInput = MaintenanceJobRunInput | DeliveryOutboxJobRunInput;

export interface MaintenanceJobRunResult extends MaintenanceBatchResult {
  readonly kind: "MAINTENANCE";
  readonly jobId: MaintenanceJobRunInput["jobId"];
  readonly timedOut: false;
}

export interface DeliveryOutboxJobRunResult extends JobRunResult {
  readonly kind: "DELIVERY_OUTBOX";
  readonly jobId: string;
}

export type BoundedJobRunResult = MaintenanceJobRunResult | DeliveryOutboxJobRunResult;

export interface BoundedJobExecution {
  runOnce(input: BoundedJobRunInput): Promise<BoundedJobRunResult>;
}

export interface BoundedJobExecutionConfig {
  readonly [absoluteJobDeadline]?: number;
  readonly maintenanceStore?: MaintenanceJobStore;
  readonly delivery?: Readonly<{
    outboxStore: OutboxStore;
    registry: JobRegistry;
  }>;
}

function exactKeys(value: object, expected: readonly string[]) {
  const actual = Reflect.ownKeys(value);
  const allowed = new Set(expected);
  if (
    actual.length !== expected.length
    || actual.some((key) => typeof key !== "string" || !allowed.has(key))
  ) {
    throw new TypeError("Job execution input has invalid fields.");
  }
}

function boundedText(value: unknown, label: string) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > 128
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function validateMaintenanceInput(
  supplied: Record<string, unknown>,
): MaintenanceJobRunInput {
  const jobId = supplied.jobId;
  const batchSize = boundedPositiveInteger(
    supplied.batchSize,
    "Maintenance job batch size",
    100,
  );
  const deadlineMilliseconds = boundedPositiveInteger(
    supplied.deadlineMilliseconds,
    "Job execution deadline",
    60_000,
  );
  switch (jobId) {
    case EXPIRED_HOLD_CLEANUP_JOB_ID:
      exactKeys(supplied, [
        "kind",
        "jobId",
        "batchSize",
        "deadlineMilliseconds",
      ]);
      return Object.freeze({
        kind: "MAINTENANCE",
        jobId,
        batchSize,
        deadlineMilliseconds,
      });
    case OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID:
      exactKeys(supplied, [
        "kind",
        "jobId",
        "batchSize",
        "deadlineMilliseconds",
        "forwardWindowSeconds",
      ]);
      return Object.freeze({
        kind: "MAINTENANCE",
        jobId,
        batchSize,
        deadlineMilliseconds,
        forwardWindowSeconds: boundedPositiveInteger(
          supplied.forwardWindowSeconds,
          "Occurrence forward window",
          366 * 24 * 3_600,
        ),
      });
    case CALENDAR_SYNC_CLEANUP_JOB_ID:
      exactKeys(supplied, [
        "kind",
        "jobId",
        "batchSize",
        "deadlineMilliseconds",
        "retentionSeconds",
      ]);
      return Object.freeze({
        kind: "MAINTENANCE",
        jobId,
        batchSize,
        deadlineMilliseconds,
        retentionSeconds: boundedPositiveInteger(
          supplied.retentionSeconds,
          "Calendar retention",
          10 * 366 * 24 * 3_600,
        ),
      });
    case AUDIT_RETENTION_MAINTENANCE_JOB_ID:
      exactKeys(supplied, [
        "kind",
        "jobId",
        "batchSize",
        "deadlineMilliseconds",
        "auditRetentionSeconds",
        "idempotencyRetentionSeconds",
      ]);
      return Object.freeze({
        kind: "MAINTENANCE",
        jobId,
        batchSize,
        deadlineMilliseconds,
        auditRetentionSeconds: boundedPositiveInteger(
          supplied.auditRetentionSeconds,
          "Audit retention",
          10 * 366 * 24 * 3_600,
        ),
        idempotencyRetentionSeconds: boundedPositiveInteger(
          supplied.idempotencyRetentionSeconds,
          "Idempotency retention",
          10 * 366 * 24 * 3_600,
        ),
      });
    default:
      throw new TypeError("Maintenance job identifier is invalid.");
  }
}

export function validateBoundedJobRunInput(
  supplied: unknown,
): BoundedJobRunInput {
  if (typeof supplied !== "object" || supplied === null) {
    throw new TypeError("Job execution input is invalid.");
  }
  const input = supplied as Record<string, unknown>;
  if (input.kind === "MAINTENANCE") {
    return validateMaintenanceInput(input);
  }
  if (input.kind === "DELIVERY_OUTBOX") {
    exactKeys(input, [
      "kind",
      "jobId",
      "batchSize",
      "attemptLimit",
      "deadlineMilliseconds",
      "leaseDurationSeconds",
      "leaseOwner",
    ]);
    const deadlineMilliseconds = boundedPositiveInteger(
      input.deadlineMilliseconds,
      "Job execution deadline",
      60_000,
    );
    const leaseDurationSeconds = boundedPositiveInteger(
      input.leaseDurationSeconds,
      "Delivery outbox lease duration",
      3_600,
    );
    validateJobLeaseCoversDeadline(
      deadlineMilliseconds,
      leaseDurationSeconds,
    );
    return Object.freeze({
      kind: "DELIVERY_OUTBOX",
      jobId: boundedText(input.jobId, "Delivery outbox job identifier"),
      batchSize: boundedPositiveInteger(
        input.batchSize,
        "Delivery outbox batch size",
        100,
      ),
      attemptLimit: boundedPositiveInteger(
        input.attemptLimit,
        "Delivery outbox attempt limit",
        100,
      ),
      deadlineMilliseconds,
      leaseDurationSeconds,
      leaseOwner: boundedText(input.leaseOwner, "Delivery outbox lease owner"),
    });
  }
  throw new TypeError("Job execution kind is invalid.");
}

function maintenanceHandler(store: MaintenanceJobStore, supplied: MaintenanceJobRunInput) {
  if (typeof supplied !== "object" || supplied === null) {
    throw new TypeError("Maintenance job execution input is invalid.");
  }
  const deadlineMilliseconds = boundedPositiveInteger(
    supplied.deadlineMilliseconds,
    "Job execution deadline",
    60_000,
  );
  switch (supplied.jobId) {
    case EXPIRED_HOLD_CLEANUP_JOB_ID:
      exactKeys(supplied, ["kind", "jobId", "batchSize", "deadlineMilliseconds"]);
      return Object.freeze({
        deadlineMilliseconds,
        handler: createExpiredHoldCleanupHandler({ store, batchSize: supplied.batchSize }),
      });
    case OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID:
      exactKeys(supplied, ["kind", "jobId", "batchSize", "deadlineMilliseconds", "forwardWindowSeconds"]);
      return Object.freeze({
        deadlineMilliseconds,
        handler: createOccurrenceTemplateMaterializationHandler({
          store,
          batchSize: supplied.batchSize,
          forwardWindowSeconds: supplied.forwardWindowSeconds,
        }),
      });
    case CALENDAR_SYNC_CLEANUP_JOB_ID:
      exactKeys(supplied, ["kind", "jobId", "batchSize", "deadlineMilliseconds", "retentionSeconds"]);
      return Object.freeze({
        deadlineMilliseconds,
        handler: createCalendarSyncCleanupHandler({
          store,
          batchSize: supplied.batchSize,
          retentionSeconds: supplied.retentionSeconds,
        }),
      });
    case AUDIT_RETENTION_MAINTENANCE_JOB_ID:
      exactKeys(supplied, ["kind", "jobId", "batchSize", "deadlineMilliseconds", "auditRetentionSeconds", "idempotencyRetentionSeconds"]);
      return Object.freeze({
        deadlineMilliseconds,
        handler: createAuditRetentionMaintenanceHandler({
          store,
          batchSize: supplied.batchSize,
          auditRetentionSeconds: supplied.auditRetentionSeconds,
          idempotencyRetentionSeconds: supplied.idempotencyRetentionSeconds,
        }),
      });
    default:
      throw new TypeError("Maintenance job identifier is invalid.");
  }
}

async function runMaintenanceOnce(
  store: MaintenanceJobStore,
  input: MaintenanceJobRunInput,
  deadlineAtMilliseconds: number,
): Promise<MaintenanceJobRunResult> {
  const configured = maintenanceHandler(store, input);
  const controller = new AbortController();
  const value = await raceWithAbsoluteJobDeadline(
    () => configured.handler.jobId === AUDIT_RETENTION_MAINTENANCE_JOB_ID
      ? configured.handler.run(controller.signal)
      : configured.handler.run(),
    deadlineAtMilliseconds,
    () => controller.abort(),
  );
  return Object.freeze({
    kind: "MAINTENANCE",
    jobId: input.jobId,
    affected: value.affected,
    hasMore: value.hasMore,
    timedOut: false,
  });
}

export function createBoundedJobExecution(config: BoundedJobExecutionConfig): BoundedJobExecution {
  if (typeof config !== "object" || config === null) {
    throw new TypeError("Bounded job execution configuration is invalid.");
  }
  return Object.freeze({
    async runOnce(supplied: BoundedJobRunInput): Promise<BoundedJobRunResult> {
      const input = validateBoundedJobRunInput(supplied);
      if (input.kind === "MAINTENANCE") {
        if (config.maintenanceStore === undefined) {
          throw new TypeError("Maintenance job execution is not configured.");
        }
        const suppliedAbsoluteDeadline = config[absoluteJobDeadline];
        const deadlineAt = suppliedAbsoluteDeadline === undefined
          ? createAbsoluteJobDeadline(input.deadlineMilliseconds)
          : requireAbsoluteJobDeadline(suppliedAbsoluteDeadline);
        return runMaintenanceOnce(config.maintenanceStore, input, deadlineAt);
      }
      if (input.kind === "DELIVERY_OUTBOX") {
        if (config.delivery === undefined) {
          throw new TypeError("Delivery outbox execution is not configured.");
        }
        const suppliedAbsoluteDeadline = config[absoluteJobDeadline];
        const deadlineAt = suppliedAbsoluteDeadline === undefined
          ? createAbsoluteJobDeadline(input.deadlineMilliseconds)
          : requireAbsoluteJobDeadline(suppliedAbsoluteDeadline);
        return createJobRunner({
          ...config.delivery,
          [absoluteJobDeadline]: deadlineAt,
        }).runOnce(input).then((result) => Object.freeze({
          kind: "DELIVERY_OUTBOX" as const,
          jobId: input.jobId,
          ...result,
        }));
      }
      throw new TypeError("Job execution kind is invalid.");
    },
  });
}
