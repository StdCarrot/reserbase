import { StableError, type StableErrorDetails } from "@reserbase/core";

export interface ApiError {
  readonly code: string;
  readonly message: string;
  readonly details?: StableErrorDetails;
  readonly requestId: string;
}

export class HttpBoundaryError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: StableErrorDetails;
  readonly headers?: Readonly<Record<string, string>>;

  constructor(
    code: string,
    message: string,
    status: number,
    options: Readonly<{
      details?: StableErrorDetails;
      headers?: Readonly<Record<string, string>>;
    }> = {},
  ) {
    super(message);
    this.name = "HttpBoundaryError";
    this.code = code;
    this.status = status;
    if (options.details !== undefined) this.details = options.details;
    if (options.headers !== undefined) this.headers = options.headers;
  }
}

const NOT_FOUND_CODES = new Set([
  "AUTHORIZATION_DENIED",
  "SYSTEM_RECORD_NOT_FOUND",
  "TENANT_RECORD_NOT_FOUND",
]);

const CONFLICT_CODES = new Set([
  "IDEMPOTENCY_CONFLICT",
  "IDEMPOTENCY_IN_PROGRESS",
  "INVENTORY_CAPACITY_CONFLICT",
  "OCCURRENCE_CAPACITY_CONFLICT",
  "RESOURCE_ASSIGNMENT_CONFLICT",
  "WAITLIST_STATE_CONFLICT",
]);

function stableErrorStatus(error: StableError) {
  if (NOT_FOUND_CODES.has(error.code)) return 404;
  if (error.code === "AUTHENTICATED_PRINCIPAL_REQUIRED") return 401;
  if (CONFLICT_CODES.has(error.code) || error.code.endsWith("_CONFLICT")) {
    return 409;
  }
  if (error.code === "INVENTORY_CONTENTION") return 503;
  if (
    error.code.endsWith("_INVALID")
    || error.code.endsWith("_REQUIRED")
    || error.code.startsWith("REQUEST_")
  ) {
    return 400;
  }
  return 422;
}

export function apiErrorFromUnknown(
  error: unknown,
  requestId: string,
): Readonly<{
  body: ApiError;
  headers?: Readonly<Record<string, string>>;
  status: number;
}> {
  if (error instanceof HttpBoundaryError) {
    return Object.freeze({
      body: Object.freeze({
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
        requestId,
      }),
      ...(error.headers === undefined ? {} : { headers: error.headers }),
      status: error.status,
    });
  }

  if (error instanceof StableError) {
    const hidden = NOT_FOUND_CODES.has(error.code);
    return Object.freeze({
      body: Object.freeze({
        code: error.code,
        message: hidden
          ? "The requested record was not found."
          : error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
        requestId,
      }),
      ...(error.code === "INVENTORY_CONTENTION"
        ? { headers: Object.freeze({ "retry-after": "1" }) }
        : {}),
      status: stableErrorStatus(error),
    });
  }

  if (error instanceof TypeError) {
    return Object.freeze({
      body: Object.freeze({
        code: "REQUEST_VALIDATION_FAILED",
        message: "The request does not match the public contract.",
        requestId,
      }),
      status: 400,
    });
  }

  return Object.freeze({
    body: Object.freeze({
      code: "INTERNAL_ERROR",
      message: "The request could not be completed.",
      requestId,
    }),
    status: 500,
  });
}
