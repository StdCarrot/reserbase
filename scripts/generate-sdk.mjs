import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { CORE_OPENAPI_DOCUMENT } from "../packages/server/dist/index.js";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const snapshotPath = new URL(
  "../packages/server/test/fixtures/openapi-v1.json",
  import.meta.url,
);
const sdkPath = new URL(
  "../packages/sdk/src/generated/v1.ts",
  import.meta.url,
);
const check = process.argv.slice(2).includes("--check");

function operations(document) {
  const result = [];
  for (const [path, pathItem] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(pathItem)) {
      if (!operation || typeof operation.operationId !== "string") continue;
      result.push({
        operationId: operation.operationId,
        method: method.toUpperCase(),
        path,
      });
    }
  }
  return result.sort((left, right) => (
    left.operationId.localeCompare(right.operationId)
  ));
}

function methodName(operationId) {
  const [first, ...rest] = operationId.split(".");
  return first + rest.map((segment) => (
    segment.slice(0, 1).toUpperCase() + segment.slice(1)
  )).join("");
}

function sdkSource(document) {
  const entries = operations(document);
  const literal = JSON.stringify(entries, null, 2)
    .replaceAll('"operationId":', "operationId:")
    .replaceAll('"method":', "method:")
    .replaceAll('"path":', "path:");
  const methods = entries.map(({ operationId }) => {
    const name = methodName(operationId);
    return `  ${name}(input: OperationInput = {}) {\n`
      + `    return this.invoke(${JSON.stringify(operationId)}, input);\n`
      + "  }";
  }).join("\n\n");

  return `export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject { readonly [key: string]: JsonValue | undefined }

export interface ApiErrorBody {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly requestId: string;
}

export const CORE_OPERATIONS = Object.freeze(${literal}.map((operation) => (
  Object.freeze(operation)
))) as readonly Readonly<{
  operationId: string;
  method: string;
  path: string;
}>[];

export type CoreOperationId = ${entries.map(({ operationId }) => (
    JSON.stringify(operationId)
  )).join("\n  | ")};

export interface OperationInput {
  readonly path?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | number | boolean | null | undefined>>;
  readonly body?: JsonObject;
  readonly organizationId?: string;
  readonly idempotencyKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface ReserbaseClientConfig {
  readonly baseUrl: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
}

export class ReserbaseApiError extends Error {
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly requestId: string;
  readonly status: number;

  constructor(status: number, body: ApiErrorBody) {
    super(body.message);
    this.name = "ReserbaseApiError";
    this.status = status;
    this.code = body.code;
    this.requestId = body.requestId;
    if (body.details !== undefined) this.details = body.details;
  }
}

const operationsById = new Map(CORE_OPERATIONS.map((operation) => (
  [operation.operationId as CoreOperationId, operation]
)));

function apiErrorBody(value: unknown): ApiErrorBody | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  if (
    typeof body.code !== "string"
    || typeof body.message !== "string"
    || typeof body.requestId !== "string"
    || (body.details !== undefined && (typeof body.details !== "object" || body.details === null))
  ) return;
  return {
    code: body.code,
    message: body.message,
    requestId: body.requestId,
    ...(body.details === undefined
      ? {}
      : { details: body.details as Readonly<Record<string, unknown>> }),
  };
}

function baseUrl(value: string) {
  const parsed = new URL(value);
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    || parsed.search !== ""
    || parsed.hash !== ""
  ) {
    throw new TypeError("Reserbase client base URL is invalid.");
  }
  return value.replace(/\\/+$/, "");
}

export class ReserbaseClient {
  readonly #baseUrl: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #headers: Readonly<Record<string, string>>;

  constructor(config: ReserbaseClientConfig) {
    this.#baseUrl = baseUrl(config.baseUrl);
    this.#fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.#headers = Object.freeze({ ...(config.headers ?? {}) });
  }

  async invoke(
    operationId: CoreOperationId,
    input: OperationInput = {},
  ): Promise<JsonValue | undefined> {
    const operation = operationsById.get(operationId);
    if (operation === undefined) throw new TypeError("Core operation is invalid.");
    const path = operation.path.replace(/\\{([^}]+)\\}/g, (_, key: string) => {
      const value = input.path?.[key];
      if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(\`Path field \${key} is required.\`);
      }
      return encodeURIComponent(value);
    });
    const url = new URL(\`\${this.#baseUrl}\${path}\`);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
    const headers = new Headers({
      accept: "application/json",
      ...this.#headers,
      ...(input.headers ?? {}),
    });
    if (input.organizationId !== undefined) {
      headers.set("x-organization-id", input.organizationId);
    }
    if (input.idempotencyKey !== undefined) {
      headers.set("idempotency-key", input.idempotencyKey);
    }
    if (input.body !== undefined) headers.set("content-type", "application/json");
    const response = await this.#fetch(new Request(url, {
      method: operation.method,
      headers,
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }));
    const text = response.status === 204 ? "" : await response.text();
    let decoded: unknown;
    if (text !== "") {
      try {
        decoded = JSON.parse(text);
      } catch {
        decoded = text;
      }
    }
    if (!response.ok) {
      const body = apiErrorBody(decoded) ?? {
        code: "INVALID_API_ERROR",
        message: "The server returned an invalid error response.",
        requestId: response.headers.get("x-request-id") ?? "unknown",
      };
      throw new ReserbaseApiError(response.status, body);
    }
    return decoded as JsonValue | undefined;
  }

${methods}
}

export function createReserbaseClient(config: ReserbaseClientConfig) {
  return new ReserbaseClient(config);
}
`;
}

const outputs = [
  [snapshotPath, `${JSON.stringify(CORE_OPENAPI_DOCUMENT, null, 2)}\n`],
  [sdkPath, sdkSource(CORE_OPENAPI_DOCUMENT)],
];

for (const [path, content] of outputs) {
  if (check) {
    const current = await readFile(path, "utf8").catch(() => "");
    if (current !== content) {
      const relative = fileURLToPath(path).slice(repositoryRoot.length);
      throw new Error(`Generated output is stale: ${relative}`);
    }
  } else {
    await writeFile(path, content, "utf8");
  }
}
