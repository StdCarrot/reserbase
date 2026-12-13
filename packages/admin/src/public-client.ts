import {
  CORE_OPERATIONS,
  ReserbaseApiError,
  createReserbaseClient,
  type CoreOperationId,
  type JsonValue,
  type OperationInput,
  type ResultPolicy,
} from "@reserbase/sdk";

const RETRYABLE_CODES = new Set([
  "CONTENTION_RETRY_EXHAUSTED",
  "ADMIN_CONNECTION_FAILURE",
  "INVALID_API_RESPONSE",
  "RATE_LIMITED",
  "SERVICE_UNAVAILABLE",
]);
const operations = new Map(CORE_OPERATIONS.map((operation) => [
  operation.operationId as CoreOperationId,
  operation,
]));

export class AdminPublicClientError extends Error {
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly requestId: string;
  readonly retryable: boolean;
  readonly status: number;

  constructor(error: ReserbaseApiError) {
    super(error.code, { cause: error });
    this.name = "AdminPublicClientError";
    this.code = error.code;
    if (error.details !== undefined) this.details = error.details;
    this.requestId = error.requestId;
    this.retryable = RETRYABLE_CODES.has(error.code) || error.status >= 500;
    this.status = error.status;
  }
}

export interface AdminMutation {
  readonly resultPolicy: ResultPolicy;
  readonly idempotencyKey?: string;
  submit(input?: OperationInput): Promise<JsonValue | undefined>;
}

export interface AdminPublicClient {
  query(operationId: CoreOperationId, input?: OperationInput): Promise<JsonValue | undefined>;
  createMutation(operationId: CoreOperationId): AdminMutation;
}

function normalizeError(error: unknown): never {
  if (error instanceof ReserbaseApiError) {
    throw new AdminPublicClientError(error);
  }
  throw error;
}

export function createAdminPublicClient(config: Readonly<{
  apiBaseUrl: string;
  organizationId?: string;
  csrfToken?: string;
  csrfHeaderName?: string;
  fetch?: typeof globalThis.fetch;
  verifySession?: () => boolean;
  createIdempotencyKey?: () => string;
}>): AdminPublicClient {
  const fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
  const verifySession = () => {
    if (config.verifySession?.() === false) {
      throw new DOMException("Administration session changed.", "AbortError");
    }
  };
  const client = createReserbaseClient({
    baseUrl: config.apiBaseUrl,
    credentials: "same-origin",
    async fetch(request, init) {
      try {
        const response = await fetch(request, init);
        verifySession();
        return response;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new ReserbaseApiError(0, {
          code: "ADMIN_CONNECTION_FAILURE",
          message: "The administration request did not complete.",
          requestId: "unknown",
        });
      }
    },
  });
  const headers = config.csrfToken === undefined
    ? undefined
    : Object.freeze({ [config.csrfHeaderName ?? "x-csrf-token"]: config.csrfToken });
  const commonInput = (input: OperationInput = {}): OperationInput => ({
    ...input,
    ...(config.organizationId === undefined
      ? {}
      : { organizationId: config.organizationId }),
    ...(headers === undefined
      ? {}
      : { headers: Object.freeze({ ...headers, ...(input.headers ?? {}) }) }),
  });
  async function invoke(operationId: CoreOperationId, input: OperationInput) {
    verifySession();
    try {
      return await client.invoke(operationId, commonInput(input));
    } catch (error) {
      return normalizeError(error);
    } finally {
      verifySession();
    }
  }

  return Object.freeze({
    async query(operationId: CoreOperationId, input: OperationInput = {}) {
      const operation = operations.get(operationId);
      if (operation === undefined || operation.method !== "GET") {
        throw new TypeError("Administration query operation is invalid.");
      }
      return invoke(operationId, input);
    },
    createMutation(operationId: CoreOperationId): AdminMutation {
      const operation = operations.get(operationId);
      if (operation === undefined || operation.method === "GET") {
        throw new TypeError("Administration mutation operation is invalid.");
      }
      if (operation.resultPolicy === "ONE_TIME_SECRET") {
        return Object.freeze({
          resultPolicy: operation.resultPolicy,
          async submit(input: OperationInput = {}) {
            if (input.idempotencyKey !== undefined) {
              throw new TypeError(
                "One-time administration issuance does not support idempotency.",
              );
            }
            return invoke(operationId, input);
          },
        });
      }
      const idempotencyKey = (
        config.createIdempotencyKey ?? (() => crypto.randomUUID())
      )();
      if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0) {
        throw new TypeError("Administration idempotency key is invalid.");
      }
      return Object.freeze({
        resultPolicy: operation.resultPolicy,
        idempotencyKey,
        async submit(input: OperationInput = {}) {
          return invoke(operationId, { ...input, idempotencyKey });
        },
      });
    },
  });
}
