import type {
  RequestDiagnosticAttributes,
  RequestDiagnosticMethod,
} from "./metrics.js";

export type RequestDiagnosticTrace =
  | Readonly<{
      phase: "start";
      traceId: string;
      method: RequestDiagnosticMethod;
    }>
  | Readonly<{
      phase: "finish";
      traceId: string;
      requestId?: string;
      organizationId?: string;
      status: number;
      durationMs: number;
      attributes: RequestDiagnosticAttributes;
    }>;
