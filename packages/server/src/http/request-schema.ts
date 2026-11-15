import { randomUUID } from "node:crypto";

import { BOOKING_EXTENSION_NAMESPACE_PATTERN } from "../operations/commands/booking-command.js";
import { HttpBoundaryError } from "./api-error.js";

export const MAX_PUBLIC_REQUEST_BODY_BYTES = 1_048_576;

const JSON_MEDIA_TYPE = /^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;.*)?$/i;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/;

export type PublicJsonSchema = Readonly<Record<string, unknown>>;

const INTEGER_FIELDS = new Set([
  "capacity",
  "amountMinor",
  "count",
  "durationMinutes",
  "intervalWeeks",
  "limit",
  "overlapSeconds",
  "partySize",
  "quantity",
  "revision",
]);
const ARRAY_FIELDS = new Set([
  "additionalScopeNodeIds",
  "assignedScopeNodeIds",
  "byWeekday",
  "grantTypes",
  "exclusionRecurrenceIds",
  "eventTypes",
  "occurrenceIds",
  "participantIds",
  "permissionIds",
  "resourceIds",
  "resourceSelections",
  "roles",
  "redirectUris",
  "scopes",
]);
const UNCONSTRAINED_JSON_FIELDS = new Set([
  "capacityState",
  "capacity",
  "ownership",
  "priceDefinition",
  "promotionPolicy",
  "recurrence",
  "replacement",
  "requestedTime",
  "schedule",
  "target",
  "value",
]);
const NULLABLE_STRING_FIELDS = new Set([
  "html",
  "newParentScopeNodeId",
  "parentScopeNodeId",
  "reason",
]);
const INTEGER_SCHEMA = Object.freeze({
  type: "integer",
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
});
const ARRAY_SCHEMA = Object.freeze({
  type: "array",
  maxItems: 366,
  items: Object.freeze({}),
});
const STRING_SCHEMA = Object.freeze({ type: "string", minLength: 1 });
const NULLABLE_STRING_SCHEMA = Object.freeze({
  type: Object.freeze(["string", "null"]),
});
const UNCONSTRAINED_SCHEMA = Object.freeze({});
const BOOKING_EXTENSION_SCHEMA = Object.freeze({
  type: "object",
  description: "Bounded host-defined booking data keyed by registered extension names.",
  maxProperties: 64,
  propertyNames: Object.freeze({ pattern: BOOKING_EXTENSION_NAMESPACE_PATTERN.source }),
});

export function publicFieldSchema(field: string): PublicJsonSchema {
  if (field === "extensionData") return BOOKING_EXTENSION_SCHEMA;
  if (UNCONSTRAINED_JSON_FIELDS.has(field)) return UNCONSTRAINED_SCHEMA;
  if (INTEGER_FIELDS.has(field)) return INTEGER_SCHEMA;
  if (ARRAY_FIELDS.has(field)) return ARRAY_SCHEMA;
  if (NULLABLE_STRING_FIELDS.has(field)) return NULLABLE_STRING_SCHEMA;
  return STRING_SCHEMA;
}

function matchesSchema(value: unknown, schema: PublicJsonSchema) {
  const suppliedType = schema.type;
  const types = Array.isArray(suppliedType) ? suppliedType : [suppliedType];
  if (types.includes(undefined)) return true;
  if (value === null) return types.includes("null");
  if (types.includes("integer")) {
    return Number.isSafeInteger(value) && (value as number) >= 1;
  }
  if (types.includes("array")) return Array.isArray(value);
  if (types.includes("object")) {
    return typeof value === "object" && !Array.isArray(value);
  }
  if (types.includes("string")) return typeof value === "string";
  if (types.includes("boolean")) return typeof value === "boolean";
  return false;
}

export function requestIdentifier(request: Request) {
  const supplied = request.headers.get("x-request-id");
  return supplied !== null && REQUEST_ID.test(supplied)
    ? supplied
    : randomUUID();
}

export function requireJsonResponseAccepted(request: Request) {
  const accept = request.headers.get("accept");
  if (accept === null || accept.trim() === "") return;
  const accepted = accept.split(",").some((entry) => {
    const mediaType = entry.split(";", 1)[0]?.trim().toLowerCase();
    return mediaType === "*/*"
      || mediaType === "application/json"
      || mediaType?.endsWith("+json") === true;
  });
  if (!accepted) {
    throw new HttpBoundaryError(
      "RESPONSE_MEDIA_TYPE_NOT_ACCEPTABLE",
      "The endpoint produces application/json.",
      406,
    );
  }
}

function requirePlainJsonObject(value: unknown) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new TypeError("The request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

export async function readJsonObject(
  request: Request,
  allowedKeys: readonly string[],
  bodyRequired: boolean,
  fieldSchemas?: Readonly<Record<string, PublicJsonSchema>>,
) {
  const declaredLength = request.headers.get("content-length");
  if (
    declaredLength !== null
    && /^\d+$/.test(declaredLength)
    && Number(declaredLength) > MAX_PUBLIC_REQUEST_BODY_BYTES
  ) {
    throw new HttpBoundaryError(
      "REQUEST_BODY_TOO_LARGE",
      "The request body exceeds the public limit.",
      413,
    );
  }

  const source = new Uint8Array(await request.arrayBuffer());
  if (source.byteLength > MAX_PUBLIC_REQUEST_BODY_BYTES) {
    throw new HttpBoundaryError(
      "REQUEST_BODY_TOO_LARGE",
      "The request body exceeds the public limit.",
      413,
    );
  }
  if (source.byteLength === 0) {
    if (bodyRequired) throw new TypeError("The request body is required.");
    return Object.freeze({}) as Readonly<Record<string, unknown>>;
  }
  const contentType = request.headers.get("content-type");
  if (contentType === null || !JSON_MEDIA_TYPE.test(contentType)) {
    throw new HttpBoundaryError(
      "REQUEST_MEDIA_TYPE_UNSUPPORTED",
      "The request body must use application/json.",
      415,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source));
  } catch (error) {
    throw new TypeError("The request body must contain valid UTF-8 JSON.", {
      cause: error,
    });
  }
  const object = requirePlainJsonObject(parsed);
  const allowed = new Set(allowedKeys);
  if (Object.entries(object).some(([key, value]) => (
    !allowed.has(key)
    || !matchesSchema(value, fieldSchemas?.[key] ?? publicFieldSchema(key))
  ))) {
    throw new TypeError("The request body contains an unknown field.");
  }
  return Object.freeze({ ...object });
}

export function readQuery(
  url: URL,
  allowedKeys: readonly string[],
  numericKeys: readonly string[] = [],
) {
  const allowed = new Set(allowedKeys);
  const numeric = new Set(numericKeys);
  const result: Record<string, string | number> = {};
  for (const key of new Set(url.searchParams.keys())) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) {
      throw new TypeError("The request query contains an unknown or repeated field.");
    }
    const value = url.searchParams.get(key)!;
    if (numeric.has(key)) {
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new TypeError(`Query field ${key} must be a positive integer.`);
      }
      result[key] = Number(value);
    } else {
      result[key] = value;
    }
  }
  return Object.freeze(result);
}
