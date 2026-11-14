import type { RequestDiagnosticAttributes } from "./metrics.js";

export type DiagnosticSink<Entry> = (record: Readonly<Entry>) => void | Promise<void>;

export interface RequestDiagnosticLog {
  readonly event: "request.completed";
  readonly traceId?: string;
  readonly requestId?: string;
  readonly organizationId?: string;
  readonly durationMs: number;
  readonly status: number;
  readonly attributes: RequestDiagnosticAttributes;
}

export function emitDiagnostic<Entry>(
  sink: DiagnosticSink<Entry> | undefined,
  record: Entry,
) {
  if (sink === undefined) return;
  try {
    const delivery = sink(Object.freeze(record));
    if (delivery !== undefined) void Promise.resolve(delivery).catch(() => undefined);
  } catch {
    // A host telemetry sink cannot alter the outcome being observed.
  }
}
