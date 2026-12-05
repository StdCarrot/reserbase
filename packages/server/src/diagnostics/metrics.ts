import { AsyncLocalStorage } from "node:async_hooks";

import type { TypeOrmMetric } from "@reserbase/typeorm";

import type { CoreOperationId } from "../operations/core-operation-catalog.js";
import { emitDiagnostic, type DiagnosticSink } from "./logger.js";

export type RequestDiagnosticOperation = CoreOperationId
  | "rest" | "extension" | "oauth" | "credentialExchange" | "authInteraction"
  | "caldav" | "liveness" | "readiness" | "migrationDiagnostics"
  | "legacyHealth" | "unmatched";

export type RequestDiagnosticMethod =
  | "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS"
  | "PROPFIND" | "PROPPATCH" | "REPORT" | "MKCOL" | "OTHER";

export type RequestDiagnosticOutcome =
  | "informational" | "success" | "redirect" | "denial" | "conflict"
  | "clientError" | "serverError";

export interface RequestDiagnosticAttributes {
  readonly method: RequestDiagnosticMethod;
  readonly operation: RequestDiagnosticOperation;
  readonly outcome: RequestDiagnosticOutcome;
}

export type BookingConflict =
  | "inventoryCapacity" | "occurrenceCapacity" | "resourceAssignment";

export type DiagnosticMetric = TypeOrmMetric | Readonly<
  | { name: "request.duration"; value: number; unit: "ms"; attributes: RequestDiagnosticAttributes }
  | { name: "booking.conflict"; value: 1; unit: "count"; attributes: Readonly<{ kind: BookingConflict }> }
  | { name: "waitlist.promotion_outcome"; value: 1; unit: "count"; attributes: Readonly<{ outcome: "NO_CANDIDATE" | "OFFERED" | "PROMOTED" }> }
  | { name: "notification.failure"; value: 1; unit: "count"; attributes: Readonly<{ channel: "SMTP" | "WEBHOOK" }> }
  | { name: "outbox.dead_letter_count"; value: number; unit: "count"; attributes: Readonly<Record<string, never>> }
  | { name: "outbox.oldest_age" | "payment.reconciliation_age"; value: number; unit: "ms"; attributes: Readonly<Record<string, never>> }
  | { name: "payment.unresolved_age"; value: number; unit: "ms"; attributes: Readonly<{ intent: "PAYMENT" | "REFUND"; state: "DISPATCH_PENDING" | "CANCEL_PENDING" }> }
>;

type MetricCollection = {
  active: boolean;
  readonly pending: DiagnosticMetric[];
};

const metrics = new AsyncLocalStorage<MetricCollection>();
const maximumMetrics = 512;

export function hasMetricSink(): boolean {
  return metrics.getStore()?.active === true;
}

export function recordMetric(metric: DiagnosticMetric): void {
  const collection = metrics.getStore();
  if (!collection?.active || collection.pending.length >= maximumMetrics) return;
  if (!Number.isFinite(metric.value) || metric.value < 0) return;
  collection.pending.push(Object.freeze({
    name: metric.name,
    value: metric.value,
    unit: metric.unit,
    attributes: Object.freeze({ ...metric.attributes }),
  }) as DiagnosticMetric);
}

export function withoutDiagnosticMetrics<T>(run: () => T): T {
  return metrics.getStore() === undefined ? run() : metrics.exit(run);
}

export function withDiagnosticMetrics<T>(
  sink: DiagnosticSink<DiagnosticMetric> | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (sink === undefined) return withoutDiagnosticMetrics(run);
  const collection: MetricCollection = { active: true, pending: [] };
  return (async () => {
    try {
      return await metrics.run(collection, run);
    } finally {
      collection.active = false;
      withoutDiagnosticMetrics(() => {
        for (const metric of collection.pending) emitDiagnostic(sink, metric);
      });
    }
  })();
}
