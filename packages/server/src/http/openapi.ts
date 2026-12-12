import { isDeepStrictEqual } from "node:util";

import { CORE_PUBLIC_PERMISSION_IDS, MAXIMUM_PUBLIC_PAGE_SIZE } from "@reserbase/core";

import type { ReserbaseExtension } from "../extensions/extension-definition.js";
import {
  composeExtensionOpenApi,
  type ComposedOpenApiDocument,
} from "../extensions/extension-openapi.js";
import {
  CORE_OPERATION_CATALOG,
  type PublicOperationDefinition,
} from "../operations/core-operation-catalog.js";
import { CORE_ROUTES, type CoreRouteDefinition } from "./core-routes.js";
import { operationalPaths, operationalSchemas } from "./operational-openapi.js";
import { MAXIMUM_IDEMPOTENCY_KEY_LENGTH, publicFieldSchema } from "./request-schema.js";

export type OpenApiDocument = Readonly<Record<string, unknown>>;
export type OpenApiOrganizationContext = "CREDENTIAL_BOUND" | "HOST_RESOLVED";
export interface ConfiguredOpenApiOptions {
  readonly organizationContext: OpenApiOrganizationContext;
  readonly apiPath: string;
  readonly operations: readonly string[];
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"]);

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function openApiPath(path: string) {
  return path.replace(/:([A-Za-z][A-Za-z0-9]*)/g, "{$1}");
}

function pathParameters(path: string) {
  return [...path.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)].map((match) => (
    match[1]!
  ));
}

function parameter(
  name: string,
  location: "path" | "query" | "header",
  required: boolean,
  schema: Readonly<Record<string, unknown>>,
) {
  return {
    name,
    in: location,
    required,
    schema,
  };
}

function requestSchema(route: CoreRouteDefinition) {
  return {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(route.bodyKeys.map((key) => [
      key,
      publicFieldSchema(key),
    ])),
    required: route.bodyKeys.filter((key) => !route.optionalBodyKeys?.includes(key)),
  };
}

function successStatus(definition: PublicOperationDefinition) {
  switch (definition.success) {
    case "VALUE": return "200";
    case "CREATED": return "201";
    case "ACCEPTED": return "202";
    case "EMPTY": return "204";
  }
}

const identifierSchema = Object.freeze({ type: "string", minLength: 1 });
const timestampSchema = Object.freeze({
  type: ["string", "null"],
  format: "date-time",
});
const stringArraySchema = Object.freeze({
  type: "array",
  items: { type: "string" },
});

function issuanceResourceSchema(operationId: string) {
  if (operationId === "oauthClient.create") {
    return {
      type: "object",
      additionalProperties: false,
      required: [
        "clientId",
        "clientType",
        "redirectUris",
        "grantTypes",
        "scopes",
      ],
      properties: {
        clientId: identifierSchema,
        clientType: { type: "string", enum: ["PUBLIC", "CONFIDENTIAL"] },
        redirectUris: stringArraySchema,
        grantTypes: stringArraySchema,
        scopes: stringArraySchema,
      },
    };
  }
  if (operationId.startsWith("webhookSubscription.")) {
    return {
      type: "object",
      additionalProperties: false,
      required: [
        "organizationId",
        "subscriptionId",
        "endpointUrl",
        "eventTypes",
        "state",
        "signingVersion",
        "previousSigningValidUntil",
        "createdAt",
        "updatedAt",
        "disabledAt",
      ],
      properties: {
        organizationId: identifierSchema,
        subscriptionId: identifierSchema,
        endpointUrl: { type: "string", format: "uri", maxLength: 2_048 },
        eventTypes: stringArraySchema,
        state: { type: "string", enum: ["ACTIVE", "DISABLED"] },
        signingVersion: { type: "integer", minimum: 1 },
        previousSigningValidUntil: timestampSchema,
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
        disabledAt: timestampSchema,
      },
    };
  }
  const applicationPassword = operationId === "applicationPassword.create";
  const identifier = applicationPassword
    ? "applicationPasswordId"
    : "credentialId";
  return {
    type: "object",
    additionalProperties: false,
    required: [
      identifier,
      "organizationId",
      "principalId",
      ...(applicationPassword ? [] : ["subjectKind"]),
      "label",
      "scopes",
      "createdAt",
      "expiresAt",
      "lastUsedAt",
      "revokedAt",
    ],
    properties: {
      [identifier]: identifierSchema,
      organizationId: identifierSchema,
      principalId: identifierSchema,
      ...(applicationPassword
        ? {}
        : {
            subjectKind: {
              type: "string",
              enum: ["USER", "SERVICE_PRINCIPAL"],
            },
          }),
      label: { type: "string", minLength: 1 },
      scopes: stringArraySchema,
      createdAt: { type: "string", format: "date-time" },
      expiresAt: timestampSchema,
      lastUsedAt: timestampSchema,
      revokedAt: timestampSchema,
    },
  };
}

function issuanceResponse(definition: PublicOperationDefinition) {
  return {
    description: `The ${definition.operationId} secret was issued once.`,
    headers: {
      "Cache-Control": {
        description: "Prevents storage of the one-time secret response.",
        schema: { type: "string", const: "no-store" },
      },
    },
    content: {
      "application/json": {
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["resource", "secret"],
          properties: {
            resource: issuanceResourceSchema(definition.operationId),
            secret: {
              type: definition.operationId === "oauthClient.create"
                ? ["string", "null"]
                : "string",
              minLength: 1,
              maxLength: 4_096,
            },
          },
        },
      },
    },
  };
}

const bookingAvailabilitySlotSchema = {
  type: "object",
  required: [
    "startInstant", "endInstant", "allocationStartInstant",
    "allocationEndInstant", "displayTimeZone",
  ],
  properties: {
    startInstant: { type: "string", format: "date-time" },
    endInstant: { type: "string", format: "date-time" },
    allocationStartInstant: { type: "string", format: "date-time" },
    allocationEndInstant: { type: "string", format: "date-time" },
    displayTimeZone: { type: "string" },
    occurrenceId: {
      type: "string",
      description: "Present for a published fixed occurrence.",
    },
  },
};

function successResponse(
  definition: PublicOperationDefinition,
  bookingHost: boolean,
) {
  if (definition.operationId === "booking.confirmHold") {
    return {
      description: "The confirmed booking summary.",
      content: {
        "application/json": {
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["allocationIds", "bookingId", "endInstant", "partySize", "startInstant", "status"],
            properties: {
              allocationIds: { type: "array", items: { type: "string", minLength: 1 } },
              bookingId: { type: "string", minLength: 1 },
              endInstant: { type: "string", format: "date-time" },
              partySize: { type: "integer", minimum: 1 },
              startInstant: { type: "string", format: "date-time" },
              status: { type: "string", enum: ["CONFIRMED"] },
            },
          },
        },
      },
    };
  }
  if (bookingHost && definition.operationId === "availability.read") {
    return {
      description: "Available candidate starts and published fixed occurrences.",
      content: {
        "application/json": {
          schema: { type: "array", items: bookingAvailabilitySlotSchema },
        },
      },
    };
  }
  if (definition.resultPolicy === "ONE_TIME_SECRET") {
    return issuanceResponse(definition);
  }
  if (definition.success === "EMPTY") {
    return { description: "The operation completed without a response body." };
  }
  return {
    description: `The ${definition.operationId} operation completed.`,
    content: {
      "application/json": {
        schema: {},
      },
    },
  };
}

const cursorLimitSchema = Object.freeze({
  type: "integer", minimum: 1, maximum: MAXIMUM_PUBLIC_PAGE_SIZE,
});

function operationObject(
  route: CoreRouteDefinition,
  definition: PublicOperationDefinition,
  bookingHost: boolean,
  organizationContext: OpenApiOrganizationContext,
) {
  const parameters = [
    ...pathParameters(route.path).map((name) => parameter(
      name,
      "path",
      true,
      { type: "string", minLength: 1 },
    )),
    ...route.queryKeys.map((name) => parameter(
      name,
      "query",
      route.requiredQueryKeys?.includes(name) ?? false,
      name === "limit" && route.adapter === "CURSOR" ? cursorLimitSchema : publicFieldSchema(name),
    )),
    ...(definition.organizationContextRequired && !bookingHost && organizationContext === "HOST_RESOLVED"
      ? [parameter(
          "X-Organization-Id",
          "header",
          false,
          { type: "string", minLength: 1 },
        )]
      : []),
    ...(definition.mutation && definition.resultPolicy === "APPLICATION"
      ? [parameter(
          "Idempotency-Key",
          "header",
          definition.idempotencyRequired,
          { type: "string", minLength: 1, maxLength: MAXIMUM_IDEMPOTENCY_KEY_LENGTH },
        )]
      : []),
  ];
  return {
    operationId: definition.operationId,
    tags: [definition.operationId.split(".", 1)[0]],
    parameters,
    ...(route.bodyKeys.length === 0
      ? {}
      : {
          requestBody: {
            required: route.bodyRequired,
            content: {
              "application/json": { schema: requestSchema(route) },
            },
          },
        }),
    responses: {
      [successStatus(definition)]: successResponse(definition, bookingHost),
      default: {
        description: "A stable public API error.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ApiError" },
          },
        },
      },
    },
    security: definition.anonymousAccess.allowed && (
      !definition.organizationContextRequired || organizationContext === "HOST_RESOLVED"
    )
      ? [{}, { bearerAuth: [] }]
      : [{ bearerAuth: [] }],
    "x-reserbase-errors": [...definition.errorCodes],
    "x-reserbase-idempotency-scope": definition.idempotencyScope,
    "x-reserbase-organization-context": definition.organizationContextRequired,
    ...(definition.organizationContextRequired
      ? { "x-reserbase-organization-context-source": organizationContext }
      : {}),
    "x-reserbase-result-policy": definition.resultPolicy,
    "x-reserbase-scenarios": [...definition.scenarioIds],
  };
}

export function createCoreOpenApiDocument(
  selection?: Readonly<{
    routes: readonly CoreRouteDefinition[];
    apiPath: string;
    organizationContext?: OpenApiOrganizationContext;
  }>,
  options?: ConfiguredOpenApiOptions,
): OpenApiDocument {
  const definitions = new Map(CORE_OPERATION_CATALOG.map((definition) => (
    [definition.operationId, definition]
  )));
  const paths: Record<string, Record<string, unknown>> = {};
  const permissionIds = new Set<string>();
  const enabledOperations = options === undefined ? undefined : new Set(options.operations);
  for (const route of selection?.routes ?? CORE_ROUTES) {
    if (enabledOperations !== undefined && !enabledOperations.has(route.operationId)) continue;
    const definition = definitions.get(route.operationId);
    if (definition === undefined) {
      throw new TypeError("The core OpenAPI operation catalog is incomplete.");
    }
    for (const alternative of definition.authorization.alternatives) {
      for (const permissionId of alternative.permissionIds) permissionIds.add(permissionId);
    }
    const path = openApiPath(route.path);
    const item = paths[path] ?? {};
    const method = route.method.toLowerCase();
    if (Object.hasOwn(item, method)) {
      throw new TypeError("The core OpenAPI route table has a collision.");
    }
    item[method] = operationObject(
      route,
      definition,
      selection !== undefined,
      options?.organizationContext ?? selection?.organizationContext ?? "HOST_RESOLVED",
    );
    paths[path] = item;
  }
  return deepFreeze({
    openapi: "3.1.0",
    info: {
      title: "Reserbase Public API",
      version: "1.0.0",
    },
    ...(selection === undefined && options === undefined
      ? {}
      : { servers: [{ url: selection?.apiPath ?? options!.apiPath }] }),
    paths: selection === undefined ? { ...paths, ...operationalPaths } : paths,
    components: {
      securitySchemes: {
        ...(selection === undefined ? {
          operationalProbeBearer: { type: "http", scheme: "bearer" },
        } : {}),
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          ...(selection === undefined ? { bearerFormat: "JWT" } : {}),
        },
      },
      schemas: {
        ...(selection === undefined ? operationalSchemas : {}),
        ApiError: {
          type: "object",
          additionalProperties: false,
          required: ["code", "message", "requestId"],
          properties: {
            code: { type: "string" },
            message: { type: "string" },
            details: { type: "object", additionalProperties: true },
            requestId: { type: "string" },
          },
        },
      },
    },
    "x-reserbase-permissions": [
      ...(selection === undefined && options === undefined ? CORE_PUBLIC_PERMISSION_IDS : permissionIds),
    ].sort(),
  });
}

export const CORE_OPENAPI_DOCUMENT = createCoreOpenApiDocument();

export function createConfiguredOpenApiDocument(
  extensions: readonly ReserbaseExtension[],
  options?: ConfiguredOpenApiOptions,
): ComposedOpenApiDocument {
  return composeExtensionOpenApi(
    options === undefined ? CORE_OPENAPI_DOCUMENT : createCoreOpenApiDocument(undefined, options),
    extensions,
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

interface IndexedOperation {
  readonly path: string;
  readonly method: string;
  readonly operation: Record<string, unknown>;
}

function indexOperations(document: unknown) {
  const indexed = new Map<string, IndexedOperation>();
  const paths = record(record(document)?.paths) ?? {};
  for (const [path, itemValue] of Object.entries(paths)) {
    const item = record(itemValue) ?? {};
    for (const [method, operationValue] of Object.entries(item)) {
      if (!HTTP_METHODS.has(method)) continue;
      const operation = record(operationValue);
      if (operation === undefined || typeof operation.operationId !== "string") {
        continue;
      }
      indexed.set(operation.operationId, { path, method, operation });
    }
  }
  return indexed;
}

function stringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function bodySchema(operation: Record<string, unknown>) {
  const requestBody = record(operation.requestBody);
  const content = record(requestBody?.content);
  const media = record(content?.["application/json"]);
  return record(media?.schema);
}

function resolveContract(
  value: unknown,
  document: unknown,
  references: ReadonlySet<string> = new Set(),
  namedEntries = false,
): unknown {
  if (Array.isArray(value)) return value.map((entry) => resolveContract(entry, document, references));
  const object = record(value);
  if (object === undefined) return value;

  const { $ref, ...fields } = object;
  if (!namedEntries && typeof $ref === "string" && $ref.startsWith("#/") && !references.has($ref)) {
    const target = $ref.slice(2).split("/").reduce<unknown>((current, segment) => (
      record(current)?.[segment.replaceAll("~1", "/").replaceAll("~0", "~")]
    ), document);
    if (record(target) !== undefined) {
      return resolveContract({ ...record(target), ...fields }, document, new Set([...references, $ref]));
    }
  }
  return Object.fromEntries(Object.entries(object)
    .filter(([key]) => namedEntries || !["title", "description", "examples", "example"].includes(key))
    .map(([key, entry]) => [
      key,
      resolveContract(entry, document, references, !namedEntries && [
        "properties", "patternProperties", "$defs", "content", "headers",
      ].includes(key)),
    ]));
}

const lowerBounds = ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"];
const upperBounds = ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"];

function requestNarrowed(baseline: unknown, candidate: unknown): boolean {
  const previous = record(baseline) ?? {};
  const next = record(candidate) ?? {};
  const {
    type, enum: values, required, properties, items, additionalProperties,
    ...other
  } = next;
  const previousTypes = Array.isArray(previous.type) ? previous.type : [previous.type];
  const nextTypes = Array.isArray(type) ? type : [type];
  if (type !== undefined && previousTypes.some((kind) => !nextTypes.includes(kind))) return true;
  const previousValues = previous.enum;
  if (Array.isArray(values) && (!Array.isArray(previousValues)
    || previousValues.some((entry) => !values.some((value) => isDeepStrictEqual(entry, value))))) return true;
  if (stringArray(required).some((name) => !stringArray(previous.required).includes(name))) return true;
  const beforeProperties = record(previous.properties) ?? {};
  const afterProperties = record(properties) ?? {};
  if (Object.entries(beforeProperties).some(([name, schema]) => (
    Object.hasOwn(afterProperties, name)
      ? requestNarrowed(schema, afterProperties[name])
      : additionalProperties === false || requestNarrowed(schema, additionalProperties)
  ))) return true;
  if (items !== undefined && requestNarrowed(previous.items, items)) return true;
  if (additionalProperties === false && previous.additionalProperties !== false) return true;
  if (record(additionalProperties) !== undefined && previous.additionalProperties !== false
    && requestNarrowed(previous.additionalProperties, additionalProperties)) return true;

  for (const [key, value] of Object.entries(other)) {
    const old = previous[key];
    if (typeof value === "number" && lowerBounds.includes(key)) {
      if (typeof old !== "number" || value > old) return true;
    } else if (typeof value === "number" && upperBounds.includes(key)) {
      if (typeof old !== "number" || value < old) return true;
    } else if (!isDeepStrictEqual(value, old)) {
      return true;
    }
  }
  return false;
}

function securityAlternatives(operation: Record<string, unknown>, document: unknown) {
  const value = operation.security ?? record(document)?.security;
  return Array.isArray(value) && value.length > 0 ? value.map((entry) => record(entry) ?? {}) : [{}];
}

function accessNarrowed(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  baseline: unknown,
  candidate: unknown,
) {
  const requirements = securityAlternatives(after, candidate);
  return securityAlternatives(before, baseline).some((previous) => !requirements.some((next) => (
    Object.entries(next).every(([name, scopes]) => (
      Object.hasOwn(previous, name)
      && stringArray(scopes).every((scope) => stringArray(previous[name]).includes(scope))
    ))
  )));
}

function operationParameters(operation: Record<string, unknown>, document: unknown) {
  const entries = Array.isArray(operation.parameters) ? operation.parameters : [];
  const parameters = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    const parameter = record(resolveContract(entry, document));
    if (typeof parameter?.name === "string" && typeof parameter.in === "string") {
      const name = parameter.in === "header" ? parameter.name.toLowerCase() : parameter.name;
      parameters.set(`${parameter.in} ${name}`, parameter);
    }
  }
  return parameters;
}

export function findOpenApiBreakingChanges(
  baseline: unknown,
  candidate: unknown,
): readonly string[] {
  const before = indexOperations(baseline);
  const after = indexOperations(candidate);
  const issues: string[] = [];
  for (const [operationId, baselineEntry] of before) {
    const candidateEntry = after.get(operationId);
    if (candidateEntry === undefined) {
      issues.push(`operation removed: ${operationId}`);
      continue;
    }
    if (
      candidateEntry.path !== baselineEntry.path
      || candidateEntry.method !== baselineEntry.method
    ) {
      issues.push(`operation route changed: ${operationId}`);
    }
    const baselineSchema = bodySchema(baselineEntry.operation);
    const candidateSchema = bodySchema(candidateEntry.operation);
    const baselineBody = record(baselineEntry.operation.requestBody);
    const candidateBody = record(candidateEntry.operation.requestBody);
    if ((baselineBody?.required !== true && candidateBody?.required === true)
      || (baselineSchema !== undefined && candidateSchema === undefined)
      || requestNarrowed(resolveContract(baselineSchema, baseline), resolveContract(candidateSchema, candidate))) {
      issues.push(`request narrowed: ${operationId}`);
    }
    const beforeParameters = operationParameters(baselineEntry.operation, baseline);
    const afterParameters = operationParameters(candidateEntry.operation, candidate);
    for (const [key, previous] of beforeParameters) {
      const next = afterParameters.get(key);
      if (next === undefined || (next.required === true && previous.required !== true)
        || requestNarrowed(previous.schema, next.schema)
        || ["style", "explode", "allowReserved"].some((field) => previous[field] !== next[field])) {
        issues.push(`parameter narrowed: ${operationId} ${previous.in} ${previous.name}`);
      }
    }
    for (const [key, parameter] of afterParameters) {
      if (!beforeParameters.has(key) && parameter.required === true) {
        issues.push(`required parameter added: ${operationId} ${parameter.in} ${parameter.name}`);
      }
    }
    if (accessNarrowed(baselineEntry.operation, candidateEntry.operation, baseline, candidate)) {
      issues.push(`access narrowed: ${operationId}`);
    }
    const baselineErrors = stringArray(
      baselineEntry.operation["x-reserbase-errors"],
    );
    const candidateErrors = new Set(stringArray(
      candidateEntry.operation["x-reserbase-errors"],
    ));
    if (baselineErrors.some((code) => !candidateErrors.has(code))) {
      issues.push(`stable error removed: ${operationId}`);
    }
    const baselineResponses = record(baselineEntry.operation.responses) ?? {};
    const candidateResponses = record(candidateEntry.operation.responses) ?? {};
    for (const status of Object.keys(baselineResponses)) {
      if (!Object.hasOwn(candidateResponses, status)) {
        issues.push(`response removed: ${operationId} ${status}`);
      } else if (!isDeepStrictEqual(
        resolveContract(baselineResponses[status], baseline),
        resolveContract(candidateResponses[status], candidate),
      )) {
        issues.push(`response schema changed: ${operationId} ${status}`);
      }
    }
  }
  return Object.freeze(issues);
}

/** Compare with the retained contract after correcting its request metadata. */
export function findRetainedOpenApiBreakingChanges(
  baseline: unknown,
  candidate: unknown,
): readonly string[] {
  const supportedBaseline = structuredClone(baseline);
  const priorOperations = indexOperations(supportedBaseline);
  for (const route of CORE_ROUTES) {
    const parameters = priorOperations.get(route.operationId)?.operation.parameters;
    if (!Array.isArray(parameters)) continue;
    for (const parameterValue of parameters) {
      const parameter = record(parameterValue);
      if (parameter?.in !== "query") continue;
      if (route.adapter === "CURSOR" && parameter.name === "limit"
        && isDeepStrictEqual(parameter.schema, publicFieldSchema("limit"))) {
        parameter.schema = cursorLimitSchema;
      }
      if (route.operationId === "availability.read" && parameter.required === false
        && (parameter.name === "serviceOfferingId" || parameter.name === "startLocalDate"
          || parameter.name === "endLocalDate" || parameter.name === "durationMinutes")
        && isDeepStrictEqual(parameter.schema, publicFieldSchema(parameter.name))) {
        parameter.required = true;
      }
    }
  }
  return findOpenApiBreakingChanges(supportedBaseline, candidate);
}
