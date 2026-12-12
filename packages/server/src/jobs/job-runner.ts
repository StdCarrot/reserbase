import type { OutboxStore } from "@reserbase/core";

import { hasMetricSink, recordMetric } from "../diagnostics/metrics.js";
import {
  classifyJobError,
  JobPermanentError,
  JobTransientError,
} from "./job-errors.js";
import {
  absoluteJobDeadline,
  createAbsoluteJobDeadline,
  raceWithAbsoluteJobDeadline,
  requireAbsoluteJobDeadline,
} from "./job-deadline.js";
import type { JobRegistry } from "./job-registry.js";

export interface JobRunInput {
  readonly batchSize: number;
  readonly attemptLimit: number;
  readonly deadlineMilliseconds: number;
  readonly leaseDurationSeconds: number;
  readonly leaseOwner: string;
  readonly jobId: string;
}

export interface JobRunResult {
  readonly claimed: number;
  readonly succeeded: number;
  readonly retried: number;
  /** Includes transitions reported by the store during claim and while finalizing failed attempts. */
  readonly deadLettered: number;
  readonly timedOut: boolean;
}

function integer(value: unknown, label: string, maximum: number) {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new TypeError(`${label} must be an integer from 1 through ${maximum}.`);
  }
  return value as number;
}

function owner(value: unknown) {
  if (typeof value !== "string" || value.trim().length === 0 || Array.from(value).length > 128) {
    throw new TypeError("Job lease owner is invalid.");
  }
  return value;
}

export function validateJobLeaseCoversDeadline(
  deadlineMilliseconds: number,
  leaseDurationSeconds: number,
) {
  if (leaseDurationSeconds * 1_000 < deadlineMilliseconds) {
    throw new TypeError("Job lease duration must cover the execution deadline.");
  }
}

function backoffSeconds(attemptNumber: number) {
  return Math.min(3_600, 2 ** Math.min(attemptNumber - 1, 11));
}

const MIN_FINALIZATION_RESERVE_MILLISECONDS = 50;
const MAX_FINALIZATION_RESERVE_MILLISECONDS = 500;

function finalizationReserveMilliseconds(remainingMilliseconds: number) {
  return Math.min(
    MAX_FINALIZATION_RESERVE_MILLISECONDS,
    Math.max(
      MIN_FINALIZATION_RESERVE_MILLISECONDS,
      Math.ceil(remainingMilliseconds / 5),
    ),
  );
}

function isDeadlineExceeded(error: unknown) {
  return error instanceof JobTransientError
    && error.code === "JOB_DEADLINE_EXCEEDED";
}

async function sampleDeliveryDiagnostics(store: OutboxStore, deadlineAt: number) {
  if (!hasMetricSink() || store.readDiagnostics === undefined) {
    return;
  }
  const controller = new AbortController();
  try {
    const snapshot = await raceWithAbsoluteJobDeadline(
      () => store.readDiagnostics!(controller.signal),
      deadlineAt,
      () => controller.abort(),
    );
    recordMetric({
      name: "outbox.oldest_age", value: snapshot.oldestPendingAgeMilliseconds,
      unit: "ms", attributes: {},
    });
    recordMetric({
      name: "outbox.dead_letter_count", value: snapshot.deadLetterCount,
      unit: "count", attributes: {},
    });
    recordMetric({
      name: "payment.reconciliation_age", value: snapshot.oldestReconciliationAgeMilliseconds,
      unit: "ms", attributes: {},
    });
    const unresolved = snapshot.oldestUnresolvedFinancialAgeMilliseconds;
    if (unresolved !== undefined) {
      recordMetric({ name: "payment.unresolved_age", value: unresolved.paymentDispatch,
        unit: "ms", attributes: { intent: "PAYMENT", state: "DISPATCH_PENDING" } });
      recordMetric({ name: "payment.unresolved_age", value: unresolved.paymentCancellation,
        unit: "ms", attributes: { intent: "PAYMENT", state: "CANCEL_PENDING" } });
      recordMetric({ name: "payment.unresolved_age", value: unresolved.refundDispatch,
        unit: "ms", attributes: { intent: "REFUND", state: "DISPATCH_PENDING" } });
    }
  } catch {
    // A failed observation cannot change a completed job run.
  }
}

export function createJobRunner(config: Readonly<{
  readonly [absoluteJobDeadline]?: number;
  outboxStore: OutboxStore;
  registry: JobRegistry;
}>) {
  if (typeof config !== "object" || config === null || typeof config.outboxStore?.claim !== "function" || typeof config.registry?.resolve !== "function") {
    throw new TypeError("Job runner configuration is invalid.");
  }
  return Object.freeze({
    async runOnce(supplied: JobRunInput): Promise<JobRunResult> {
      const deadlineMilliseconds = integer(
        supplied.deadlineMilliseconds,
        "Job execution deadline",
        60_000,
      );
      const leaseDurationSeconds = integer(
        supplied.leaseDurationSeconds,
        "Job lease duration",
        3_600,
      );
      validateJobLeaseCoversDeadline(
        deadlineMilliseconds,
        leaseDurationSeconds,
      );
      const input = Object.freeze({
        batchSize: integer(supplied.batchSize, "Job batch size", 100),
        attemptLimit: integer(supplied.attemptLimit, "Job attempt limit", 100),
        deadlineMilliseconds,
        leaseDurationSeconds,
        leaseOwner: owner(supplied.leaseOwner),
        jobId: owner(supplied.jobId),
      });
      const suppliedAbsoluteDeadline = config[absoluteJobDeadline];
      const deadlineAt = suppliedAbsoluteDeadline === undefined
        ? createAbsoluteJobDeadline(input.deadlineMilliseconds)
        : requireAbsoluteJobDeadline(suppliedAbsoluteDeadline);
      const store = config.outboxStore;
      const startAttempt = store.startAttempt?.bind(store);
      const claimInput = {
        batchSize: input.batchSize,
        attemptLimit: input.attemptLimit,
        jobId: input.jobId,
        leaseDurationSeconds: input.leaseDurationSeconds,
        leaseOwner: input.leaseOwner,
        ...(startAttempt === undefined ? {} : { deferAttempt: true }),
      };
      const claimResult = await raceWithAbsoluteJobDeadline(async () => (
        store.claimWithResult === undefined
          ? { claimed: await store.claim(claimInput), deadLettered: 0 }
          : store.claimWithResult(claimInput)
      ), deadlineAt);
      const { claimed } = claimResult;
      let succeeded = 0;
      let retried = 0;
      let deadLettered = claimResult.deadLettered;
      let timedOut = false;
      for (const claim of claimed) {
        if (Date.now() >= deadlineAt) { timedOut = true; break; }
        const controller = new AbortController();
        const remaining = deadlineAt - Date.now();
        const finalizeReserve = finalizationReserveMilliseconds(remaining);
        const handlerDeadlineAt = deadlineAt - finalizeReserve;
        const event = startAttempt === undefined ? claim : await raceWithAbsoluteJobDeadline(
          () => startAttempt(claim, handlerDeadlineAt),
          handlerDeadlineAt,
        ).catch((error: unknown) => {
          if (isDeadlineExceeded(error)) return null;
          throw error;
        });
        if (event === null) { timedOut = true; break; }
        let handlerCompleted = false;
        let handlerFailed: unknown;
        try {
          const registered = config.registry.resolve(event.jobId);
          if (registered === null) throw new JobPermanentError("JOB_NOT_REGISTERED", "The outbox job is not registered.");
          await raceWithAbsoluteJobDeadline(() => registered.run(event, Object.freeze({
            deadlineAt: new Date(handlerDeadlineAt).toISOString(),
            signal: controller.signal,
          })), handlerDeadlineAt, () => controller.abort());
          handlerCompleted = true;
        } catch (error) {
          handlerFailed = error;
        }
        if (controller.signal.aborted || isDeadlineExceeded(handlerFailed)) {
          timedOut = true;
          break;
        }
        if (!handlerCompleted) {
          const classified = classifyJobError(handlerFailed);
          const result = await raceWithAbsoluteJobDeadline(() => config.outboxStore.retry({
            eventId: event.eventId,
            leaseOwner: event.leaseOwner,
            leaseToken: event.leaseToken,
            attemptLimit: input.attemptLimit,
            failure: classified,
            retryDelaySeconds: backoffSeconds(event.attemptNumber),
          }), deadlineAt);
          if (result.state === "DEAD_LETTER") deadLettered += 1;
          else retried += 1;
          continue;
        }
        await raceWithAbsoluteJobDeadline(() => config.outboxStore.complete({
          eventId: event.eventId,
          leaseOwner: event.leaseOwner,
          leaseToken: event.leaseToken,
        }), deadlineAt);
        succeeded += 1;
      }
      await sampleDeliveryDiagnostics(config.outboxStore, deadlineAt);
      return Object.freeze({ claimed: claimed.length, succeeded, retried, deadLettered, timedOut });
    },
  });
}
