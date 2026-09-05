import { randomUUID } from "node:crypto";

import { HttpBoundaryError } from "./api-error.js";

export const MAX_PUBLIC_REQUEST_BODY_BYTES = 1_048_576;

const JSON_MEDIA_TYPE = /^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;.*)?$/i;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/;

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
  if (Object.keys(object).some((key) => !allowed.has(key))) {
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
