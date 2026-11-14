import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import type { ReserbaseRequestContext } from "@reserbase/core";
import { withTypeOrmDiagnostics } from "@reserbase/typeorm";

import type { ReserbaseDataSource } from "../config.js";
import { emitDiagnostic, type DiagnosticSink, type RequestDiagnosticLog } from "./logger.js";
import {
  recordMetric,
  withDiagnosticMetrics,
  withoutDiagnosticMetrics,
  type BookingConflict,
  type DiagnosticMetric,
  type RequestDiagnosticAttributes,
  type RequestDiagnosticMethod,
  type RequestDiagnosticOperation,
  type RequestDiagnosticOutcome,
} from "./metrics.js";
import type { RequestDiagnosticTrace } from "./tracing.js";

export interface ReserbaseDiagnostics {
  readonly logger?: DiagnosticSink<RequestDiagnosticLog>;
  readonly metrics?: DiagnosticSink<DiagnosticMetric>;
  readonly tracing?: DiagnosticSink<RequestDiagnosticTrace>;
}

const methods = new Set<string>([
  "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS",
  "PROPFIND", "PROPPATCH", "REPORT", "MKCOL",
] satisfies RequestDiagnosticMethod[]);
const correlationId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

type Observation = {
  operation: RequestDiagnosticOperation;
  requestId?: string;
  organizationId?: string;
  denied?: true;
};
const requests = new AsyncLocalStorage<Observation>();

export function resolveDiagnostics(
  config: ReserbaseDiagnostics | undefined,
): ReserbaseDiagnostics | undefined {
  if (config === undefined) return undefined;
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new TypeError("Reserbase diagnostics configuration is invalid.");
  }
  const { logger, metrics, tracing } = config;
  if ([logger, metrics, tracing].some((sink) => sink !== undefined && typeof sink !== "function")) {
    throw new TypeError("Reserbase diagnostics configuration is invalid.");
  }
  return logger === undefined && metrics === undefined && tracing === undefined
    ? undefined
    : Object.freeze({ logger, metrics, tracing });
}

export function markDiagnosticOperation(operation: RequestDiagnosticOperation) {
  const observation = requests.getStore();
  if (observation !== undefined) observation.operation = operation;
}

export function correlateDiagnosticRequest(
  context: Pick<ReserbaseRequestContext, "requestId" | "organizationId">,
) {
  const observation = requests.getStore();
  if (observation === undefined) return;
  if (typeof context.requestId === "string" && correlationId.test(context.requestId)) {
    observation.requestId = context.requestId;
  }
  if (typeof context.organizationId === "string" && correlationId.test(context.organizationId)) {
    observation.organizationId = context.organizationId;
  }
}

function outcome(status: number, denied: boolean): RequestDiagnosticOutcome {
  if (denied || status === 401 || status === 403) return "denial";
  if (status === 409) return "conflict";
  if (status >= 500) return "serverError";
  if (status >= 400) return "clientError";
  if (status >= 300) return "redirect";
  if (status >= 200) return "success";
  return "informational";
}

export function recordDiagnosticError(errorCode: string) {
  const observation = requests.getStore();
  if (observation === undefined) return;
  if (errorCode === "AUTHORIZATION_DENIED") observation.denied = true;
  if (!observation.operation.startsWith("booking")) return;
  let kind: BookingConflict;
  switch (errorCode) {
    case "INVENTORY_CAPACITY_CONFLICT": kind = "inventoryCapacity"; break;
    case "OCCURRENCE_CAPACITY_CONFLICT": kind = "occurrenceCapacity"; break;
    case "RESOURCE_ASSIGNMENT_CONFLICT": kind = "resourceAssignment"; break;
    default: return;
  }
  recordMetric({ name: "booking.conflict", value: 1, unit: "count", attributes: { kind } });
}

export function withDiagnostics<T>(
  config: ReserbaseDiagnostics | undefined,
  dataSource: ReserbaseDataSource,
  run: () => Promise<T>,
): Promise<T> {
  return withDiagnosticMetrics(config?.metrics, () => {
    if (!("options" in dataSource) || dataSource.options == null) return run();
    const sink = config?.metrics === undefined ? undefined : recordMetric;
    return withTypeOrmDiagnostics(dataSource as never, sink, run);
  });
}

export function observeDiagnosticRequest(
  config: ReserbaseDiagnostics | undefined,
  dataSource: ReserbaseDataSource,
  request: Request,
  run: () => Promise<Response>,
): Promise<Response> {
  if (config === undefined) {
    return requests.getStore() === undefined
      ? withDiagnostics(undefined, dataSource, run)
      : requests.exit(() => withDiagnostics(undefined, dataSource, run));
  }
  const method = methods.has(request.method) ? request.method as RequestDiagnosticMethod : "OTHER";
  const traceId = config.tracing === undefined ? undefined : randomUUID();
  const observation: Observation = { operation: "unmatched" };
  if (traceId !== undefined) {
    withoutDiagnosticMetrics(() => requests.exit(() => {
      emitDiagnostic(config.tracing, { phase: "start", traceId, method });
    }));
  }
  const started = performance.now();
  return (async () => {
    let status = 500;
    let durationMs = 0;
    try {
      return await withDiagnostics(config, dataSource, async () => {
        try {
          const response = await requests.run(observation, run);
          status = response.status;
          return response;
        } finally {
          durationMs = Math.max(0, performance.now() - started);
        }
      });
    } finally {
      const attributes: RequestDiagnosticAttributes = Object.freeze({
        method,
        operation: observation.operation,
        outcome: outcome(status, observation.denied === true),
      });
      const { requestId, organizationId } = observation;
      const record = {
        status, durationMs, attributes,
        ...(requestId === undefined ? {} : { requestId }),
        ...(organizationId === undefined ? {} : { organizationId }),
      };
      withoutDiagnosticMetrics(() => requests.exit(() => {
        emitDiagnostic(config.metrics, {
          name: "request.duration", value: durationMs, unit: "ms", attributes,
        });
        emitDiagnostic(config.logger, {
          event: "request.completed",
          ...(traceId === undefined ? {} : { traceId }),
          ...record,
        });
        if (traceId !== undefined) {
          emitDiagnostic(config.tracing, { phase: "finish", traceId, ...record });
        }
      }));
    }
  })();
}
