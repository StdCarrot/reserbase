import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { CORE_OPENAPI_DOCUMENT, findRetainedOpenApiBreakingChanges } from "../packages/server/dist/index.js";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const snapshotPath = new URL(
  "../packages/server/test/fixtures/openapi-v1.json",
  import.meta.url,
);
const sdkPath = new URL(
  "../packages/sdk/src/generated/v1.ts",
  import.meta.url,
);
const mountPathSource = new URL("../packages/server/src/canonical-mount-path.ts", import.meta.url);
const check = process.argv.slice(2).includes("--check");
// Retained OpenAPI contract from 02e66ab397b962dc8a94d3a81a0670899976f957.
const contractBaseline = new URL("../packages/server/test/fixtures/openapi-v1-baseline.json", import.meta.url);
const contractBaselineDigest = "5dc7360bed9af2617d0a9b645d5c391d3e30190d825e9dc15f9bbc9041328ebb";

function operations(document) {
  const result = [];
  for (const [path, pathItem] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(pathItem)) {
      if (!operation || typeof operation.operationId !== "string") continue;
      result.push({
        operationId: operation.operationId,
        method: method.toUpperCase(),
        path,
        resultPolicy: operation["x-reserbase-result-policy"],
        operational: operation["x-reserbase-operational"] === true,
        queryParameters: (operation.parameters ?? []).filter(({ in: location }) => location === "query"),
        responses: operation.responses,
        requestSchema: operation.requestBody?.content?.["application/json"]?.schema,
        successResponse: Object.entries(operation.responses ?? {})
          .find(([status]) => /^2\d\d$/u.test(status))?.[1],
      });
    }
  }
  return result.sort((left, right) => (
    left.operationId.localeCompare(right.operationId)
  ));
}

const issuanceTypes = new Map([
  ["apiCredential.create", {
    resourceName: "ApiCredentialResource",
    secretType: "string",
  }],
  ["applicationPassword.create", {
    resourceName: "ApplicationPasswordResource",
    secretType: "string",
  }],
  ["oauthClient.create", {
    resourceName: "OAuthClientResource",
    secretType: "string | null",
  }],
  ["webhookSubscription.create", {
    resourceName: "WebhookSubscriptionResource",
    secretType: "string",
  }],
  ["webhookSubscription.rotate", {
    resourceName: "WebhookSubscriptionResource",
    secretType: "string",
  }],
]);

function schemaType(schema) {
  if (typeof schema?.$ref === "string") return schema.$ref.split("/").at(-1);
  if (Array.isArray(schema?.oneOf)) return schema.oneOf.map(schemaType).join(" | ");
  if (Array.isArray(schema?.type)) {
    return schema.type.map((type) => schemaType({ ...schema, type })).join(" | ");
  }
  if (Array.isArray(schema?.enum)) {
    return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  }
  if (schema?.type === "array") {
    return `readonly ${schemaType(schema.items)}[]`;
  }
  if (schema?.type === "string") return "string";
  if (schema?.type === "number" || schema?.type === "integer") return "number";
  if (schema?.type === "boolean") return "boolean";
  if (schema?.type === "null") return "null";
  return "JsonValue";
}

function operationalTypes(document) {
  const schemas = Object.fromEntries(Object.entries(document.components.schemas)
    .filter(([name]) => name.startsWith("Operational")));
  const interfaces = Object.entries(schemas).map(([name, schema]) => {
    const required = new Set(schema.required);
    const fields = Object.entries(schema.properties).map(([field, property]) => (
      `  readonly ${field}${required.has(field) ? "" : "?"}: ${schemaType(property)};`
    ));
    return `export interface ${name} {\n${fields.join("\n")}\n}`;
  }).join("\n\n");
  return { schemas, interfaces };
}

function resourceInterfaces(entries) {
  const emitted = new Set();
  return entries.flatMap((entry) => {
    const issuance = issuanceTypes.get(entry.operationId);
    if (issuance === undefined) return [];
    const properties = entry.successResponse?.content?.["application/json"]
      ?.schema?.properties;
    const resource = properties?.resource;
    const actualSecretType = schemaType(properties?.secret);
    if (
      resource?.type !== "object"
      || typeof resource.properties !== "object"
      || resource.properties === null
      || actualSecretType !== issuance.secretType
    ) {
      throw new TypeError(
        `One-time issuance schema is invalid: ${entry.operationId}`,
      );
    }
    if (emitted.has(issuance.resourceName)) return [];
    emitted.add(issuance.resourceName);
    const required = new Set(resource.required ?? []);
    const fields = Object.entries(resource.properties).map(([field, schema]) => (
      `  readonly ${field}${required.has(field) ? "" : "?"}: ${schemaType(schema)};`
    )).join("\n");
    return [`export interface ${issuance.resourceName} {\n${fields}\n}`];
  }).join("\n\n");
}

function methodName(operationId) {
  const [first, ...rest] = operationId.split(".");
  return first + rest.map((segment) => (
    segment.slice(0, 1).toUpperCase() + segment.slice(1)
  )).join("");
}

function sdkSource(document, mountPathValidation) {
  const allEntries = operations(document);
  const entries = allEntries.filter(({ operational }) => !operational);
  const diagnostics = allEntries.filter(({ operational }) => operational);
  const availabilityQueryFields = entries.find(({ operationId }) => (
    operationId === "availability.read"
  )).queryParameters.map(({ name, required, schema }) => (
    `  readonly ${name}${required ? "" : "?"}: ${schemaType(schema)};`
  )).join("\n");
  const bookingSchema = entries.find(({ operationId }) => operationId === "booking.create")?.requestSchema;
  if (
    bookingSchema?.properties?.extensionData?.type !== "object"
    || bookingSchema.required?.includes("extensionData")
  ) {
    throw new TypeError("Booking extension data must be an optional JSON object.");
  }
  const diagnosticMethods = diagnostics.map(({ operationId, path, responses }) => {
    const schemas = Object.fromEntries(Object.entries(responses).map(([status, value]) => [
      status,
      value.content?.["application/json"]?.schema ?? null,
    ]));
    const result = Object.entries(schemas).map(([status, schema]) => (
      `{ readonly status: ${status}; readonly body: ${schema === null ? "undefined" : schemaType(schema)} }`
    )).join(" | ");
    const schemaArgument = JSON.stringify(schemas, null, 2).replaceAll("\n", "\n      ");
    return `  ${methodName(operationId)}(input: DiagnosticInput = {}) {\n`
      + `    return this.#diagnostic(\n      ${JSON.stringify(path)},\n      ${schemaArgument},\n`
      + `      input,\n    ) as Promise<${result}>;\n  }`;
  }).join("\n\n");
  const operational = operationalTypes(document);
  const applicationContracts = entries.map(({ operationId, queryParameters, successResponse }) => {
    const requiredQueryFields = queryParameters.filter(({ required }) => required).map(({ name }) => name);
    return `  ${JSON.stringify(operationId)}: ${JSON.stringify({
      queryFields: queryParameters.map(({ name }) => name),
      ...(requiredQueryFields.length === 0 ? {} : { requiredQueryFields }),
      schema: successResponse?.content?.["application/json"]?.schema ?? null,
    })},`;
  }).join("\n");
  const publicEntries = entries.map(({
    operationId,
    method,
    path,
    resultPolicy,
  }) => ({ operationId, method, path, resultPolicy }));
  const literal = JSON.stringify(publicEntries, null, 2)
    .replaceAll('"operationId":', "operationId:")
    .replaceAll('"method":', "method:")
    .replaceAll('"path":', "path:")
    .replaceAll('"resultPolicy":', "resultPolicy:");
  const methods = entries.map(({ operationId, resultPolicy }) => {
    const name = methodName(operationId);
    const issuance = issuanceTypes.get(operationId);
    const oneTime = resultPolicy === "ONE_TIME_SECRET";
    if (oneTime && issuance === undefined) {
      throw new TypeError(`One-time SDK result is not typed: ${operationId}`);
    }
    if (operationId === "availability.read") {
      return `  ${name}(input: AvailabilityReadInput) {\n`
        + `    return this.invoke(${JSON.stringify(operationId)}, input);\n  }`;
    }
    const inputType = oneTime ? "OneTimeSecretOperationInput"
      : operationId === "booking.create" ? "BookingCreateInput" : "OperationInput";
    return `  ${name}(input: ${inputType} = {}) {\n`
      + `    return this.invoke(${JSON.stringify(operationId)}, input)`
      + (oneTime
        ? ` as unknown as Promise<OneTimeSecretIssuance<${issuance.resourceName}, ${issuance.secretType}>>;\n`
        : ";\n")
      + "  }";
  }).join("\n\n");
  const interfaces = resourceInterfaces(entries);

  return `${mountPathValidation}
export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject { readonly [key: string]: JsonValue | undefined }

export type ResultPolicy = "APPLICATION" | "ONE_TIME_SECRET";

export interface OneTimeSecretIssuance<
  TResource,
  TSecret extends string | null = TResource extends
    ApiCredentialResource | ApplicationPasswordResource
    ? string
    : string | null,
> {
  readonly resource: TResource;
  readonly secret: TSecret;
}

${interfaces}

${operational.interfaces}

export type DiagnosticInput = Pick<OperationInput, "headers" | "signal">;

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
  resultPolicy: ResultPolicy;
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

export type OneTimeSecretOperationInput =
  Omit<OperationInput, "idempotencyKey">
  & { readonly idempotencyKey?: never };

export interface BookingCreateInput extends OperationInput {
  readonly body?: JsonObject & { readonly extensionData?: JsonObject };
}

export type AvailabilityReadQuery = {
${availabilityQueryFields}
};

export interface AvailabilityReadInput extends OperationInput {
  readonly query: AvailabilityReadQuery;
}

export interface ReserbaseClientConfig {
  readonly baseUrl: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentials?: RequestCredentials;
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

type ResponseSchema = Readonly<{
  $ref?: string;
  type?: string | readonly string[];
  required?: readonly string[];
  additionalProperties?: boolean | ResponseSchema;
  properties?: Readonly<Record<string, ResponseSchema>>;
  oneOf?: readonly ResponseSchema[];
  items?: ResponseSchema;
  enum?: readonly JsonPrimitive[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
}>;

const responseSchemas: Readonly<Record<string, ResponseSchema>> =
  ${JSON.stringify(document.components.schemas, null, 2)};
const applicationContracts: Readonly<Record<CoreOperationId, Readonly<{
  queryFields: readonly string[];
  requiredQueryFields?: readonly string[];
  schema: ResponseSchema | null;
}>>> = {
${applicationContracts}
};

function validResponse(schema: ResponseSchema, value: unknown): boolean {
  if (schema.$ref !== undefined) {
    const target = responseSchemas[schema.$ref.split("/").at(-1) ?? ""];
    return target !== undefined && validResponse(target, value);
  }
  if (schema.oneOf !== undefined) {
    return schema.oneOf.filter((candidate) => validResponse(candidate, value)).length === 1;
  }
  if (schema.enum !== undefined && !schema.enum.some((candidate) => candidate === value)) return false;
  if (typeof schema.type === "object") {
    return schema.type.some((type) => validResponse({ ...schema, type }, value));
  }
  if (schema.type === "null") return value === null;
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "string") {
    if (typeof value !== "string") return false;
    const length = Array.from(value).length;
    return (schema.minLength === undefined || length >= schema.minLength)
      && (schema.maxLength === undefined || length <= schema.maxLength);
  }
  if (schema.type === "integer" || schema.type === "number") {
    return typeof value === "number" && Number.isFinite(value)
      && (schema.type !== "integer" || Number.isSafeInteger(value))
      && (schema.minimum === undefined || value >= schema.minimum)
      && (schema.maximum === undefined || value <= schema.maximum);
  }
  if (schema.type === "array") {
    const items = schema.items;
    return Array.isArray(value) && (items === undefined || value.every((item) => validResponse(items, item)));
  }
  if (schema.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const fields = schema.properties ?? {};
    return (schema.required ?? []).every((name) => Object.hasOwn(value, name))
      && Object.entries(value).every(([name, field]) => {
        if (Object.hasOwn(fields, name)) return validResponse(fields[name]!, field);
        return typeof schema.additionalProperties === "object"
          ? validResponse(schema.additionalProperties, field)
          : schema.additionalProperties !== false;
      });
  }
  return schema.type === undefined && value !== undefined;
}

async function jsonResponse(response: Response): Promise<unknown> {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") return undefined;
  return response.json().catch(() => undefined);
}

function apiErrorBody(value: unknown): ApiErrorBody | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const body = value as Record<string, unknown>;
  if (
    typeof body.code !== "string"
    || typeof body.message !== "string"
    || typeof body.requestId !== "string"
    || (body.details !== undefined && (typeof body.details !== "object" || body.details === null || Array.isArray(body.details)))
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
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.href !== parsed.origin + parsed.pathname
  ) {
    throw new TypeError("Reserbase client base URL is invalid.");
  }
  return parsed.href.replace(/\\/+$/, "");
}

export class ReserbaseClient {
  readonly #baseUrl: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #credentials: RequestCredentials;

  constructor(config: ReserbaseClientConfig) {
    this.#baseUrl = baseUrl(config.baseUrl);
    this.#fetch = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.#headers = Object.freeze({ ...(config.headers ?? {}) });
    this.#credentials = config.credentials ?? "same-origin";
  }

  #requestHeaders(overrides?: Readonly<Record<string, string>>): Headers {
    const headers = new Headers({ accept: "application/json" });
    for (const [name, value] of Object.entries(this.#headers)) headers.set(name, value);
    for (const [name, value] of Object.entries(overrides ?? {})) headers.set(name, value);
    return headers;
  }

  async #diagnostic(
    path: string,
    schemas: Readonly<Record<string, ResponseSchema | null>>,
    input: DiagnosticInput,
  ): Promise<{ readonly status: number; readonly body: unknown }> {
    const response = await this.#fetch(new Request(new URL(\`\${this.#baseUrl}\${path}\`), {
      headers: this.#requestHeaders(input.headers),
      credentials: this.#credentials,
      redirect: "error",
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }));
    const schema = schemas[response.status];
    if (schema === null && !response.redirected && await response.text() === "") {
      return { status: response.status, body: undefined };
    }
    const body = schema === null ? undefined : await jsonResponse(response);
    if (schema != null && !response.redirected && validResponse(schema, body)) {
      return { status: response.status, body };
    }
    throw new ReserbaseApiError(response.status, apiErrorBody(body) ?? {
      code: "INVALID_API_ERROR",
      message: "The server returned an invalid diagnostic response.",
      requestId: response.headers.get("x-request-id") ?? "unknown",
    });
  }

  async invoke(
    operationId: CoreOperationId,
    input: OperationInput = {},
  ): Promise<JsonValue | undefined> {
    const operation = operationsById.get(operationId);
    if (operation === undefined) throw new TypeError("Core operation is invalid.");
    const contract = applicationContracts[operationId];
    const path = operation.path.replace(/\\{([^}]+)\\}/g, (_, key: string) => {
      const value = input.path?.[key];
      if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(\`Path field \${key} is required.\`);
      }
      if (value === "." || value === ".." || value.includes("/") || value.includes("\\\\")) {
        throw new TypeError(\`Path field \${key} cannot be represented as a URL segment.\`);
      }
      return encodeURIComponent(value);
    });
    const url = new URL(\`\${this.#baseUrl}\${path}\`);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined && value !== null) {
        if (!contract.queryFields.includes(key)
          || (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
          || (typeof value === "number" && !Number.isFinite(value))) {
          throw new TypeError(\`Query field \${key} is invalid for this operation.\`);
        }
        url.searchParams.set(key, String(value));
      }
    }
    for (const key of contract.requiredQueryFields ?? []) {
      if (!url.searchParams.get(key)) {
        throw new TypeError(\`Query field \${key} is required.\`);
      }
    }
    const headers = this.#requestHeaders(input.headers);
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
      credentials: this.#credentials,
      redirect: "error",
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }));
    const decoded = response.status === 204 ? undefined : await jsonResponse(response);
    if (!response.ok) {
      const body = apiErrorBody(decoded) ?? {
        code: "INVALID_API_ERROR",
        message: "The server returned an invalid error response.",
        requestId: response.headers.get("x-request-id") ?? "unknown",
      };
      throw new ReserbaseApiError(response.status, body);
    }
    if (response.redirected || (contract.schema === null
      ? response.status !== 204
      : !validResponse(contract.schema, decoded))) {
      throw new ReserbaseApiError(response.status, {
        code: "INVALID_API_RESPONSE",
        message: "The server returned an invalid operation response.",
        requestId: response.headers.get("x-request-id") ?? "unknown",
      });
    }
    return decoded as JsonValue | undefined;
  }

${methods}

${diagnosticMethods}
}

export function createReserbaseClient(config: ReserbaseClientConfig) {
  return new ReserbaseClient(config);
}
`;
}

if (check) {
  const baseline = await readFile(contractBaseline);
  if (createHash("sha256").update(baseline).digest("hex") !== contractBaselineDigest) {
    throw new Error("The retained OpenAPI compatibility baseline has changed.");
  }
  const incompatibilities = findRetainedOpenApiBreakingChanges(JSON.parse(baseline), CORE_OPENAPI_DOCUMENT);
  if (incompatibilities.length > 0) {
    throw new Error(`OpenAPI changes require compatibility review:\n${incompatibilities.join("\n")}`);
  }
}

const outputs = [
  [snapshotPath, `${JSON.stringify(CORE_OPENAPI_DOCUMENT, null, 2)}\n`],
  [sdkPath, sdkSource(CORE_OPENAPI_DOCUMENT, await readFile(mountPathSource, "utf8"))],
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
