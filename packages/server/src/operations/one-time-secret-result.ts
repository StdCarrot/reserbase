import { types as utilTypes } from "node:util";

import {
  createApplicationResult,
  type JsonCompatibleInput,
  type JsonPrimitive,
  type JsonCompatibleValue,
} from "@reserbase/core";

const oneTimeSecretIssuanceBrand: unique symbol = Symbol(
  "reserbase.one-time-secret-issuance",
);
const MAXIMUM_SECRET_LENGTH = 4_096;

type JsonMetadata = { readonly [key: string]: JsonCompatibleValue };
type DeepReadonlyMetadata<T> =
  T extends JsonPrimitive
    ? T
    : T extends readonly (infer Item)[]
      ? readonly DeepReadonlyMetadata<Item>[]
      : T extends object
        ? { readonly [Key in keyof T]: DeepReadonlyMetadata<T[Key]> }
        : never;

function normalizedDenseKey(key: string): string {
  return key
    .normalize("NFKC")
    .normalize("NFKD")
    .replaceAll(/\p{M}+/gu, "")
    .replaceAll(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

function rejectPrivateMetadataKeys(value: JsonCompatibleValue): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const entry of value) rejectPrivateMetadataKeys(entry);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (normalizedDenseKey(key).includes("private")) {
      throw new TypeError(
        "One-time secret resource metadata contains a sensitive key.",
      );
    }
    rejectPrivateMetadataKeys(entry);
  }
}

export type OneTimeSecretIssuance<
  TResource = JsonMetadata,
> = Readonly<{
  resource: TResource;
  secret: string | null;
}>;

function exactInput(
  value: unknown,
): Readonly<{ resource: unknown; secret: unknown }> {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || utilTypes.isProxy(value)
    || (
      Object.getPrototypeOf(value) !== Object.prototype
      && Object.getPrototypeOf(value) !== null
    )
  ) {
    throw new TypeError("One-time secret issuance must be a plain data object.");
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== 2
    || !keys.includes("resource")
    || !keys.includes("secret")
  ) {
    throw new TypeError("One-time secret issuance has invalid fields.");
  }
  const resource = Object.getOwnPropertyDescriptor(value, "resource");
  const secret = Object.getOwnPropertyDescriptor(value, "secret");
  if (
    resource === undefined
    || !("value" in resource)
    || secret === undefined
    || !("value" in secret)
  ) {
    throw new TypeError(
      "One-time secret issuance must contain data properties only.",
    );
  }
  return Object.freeze({
    resource: resource.value,
    secret: secret.value,
  });
}

function requireDeepFrozen(
  value: unknown,
  visited = new WeakSet<object>(),
): void {
  if (typeof value !== "object" || value === null || visited.has(value)) return;
  if (utilTypes.isProxy(value)) {
    throw new TypeError("One-time secret resource metadata must not be a Proxy.");
  }
  if (!Object.isFrozen(value)) {
    throw new TypeError("One-time secret resource metadata must be immutable.");
  }
  visited.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === "length") continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(
        "One-time secret resource metadata must contain data properties only.",
      );
    }
    requireDeepFrozen(descriptor.value, visited);
  }
}

function requireSecret(
  value: unknown,
  resource: JsonMetadata,
): string | null {
  if (value === null) {
    if (
      resource.clientType !== "PUBLIC"
      || typeof resource.clientId !== "string"
      || resource.clientId.length === 0
    ) {
      throw new TypeError(
        "A null one-time secret requires public OAuth client metadata.",
      );
    }
    return null;
  }
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > MAXIMUM_SECRET_LENGTH
  ) {
    throw new TypeError("One-time secret value is invalid.");
  }
  return value;
}

export function createOneTimeSecretIssuance<const TResource extends object>(
  input: Readonly<{
    resource: TResource & JsonCompatibleInput<NoInfer<TResource>>;
    secret: string | null;
  }>,
): OneTimeSecretIssuance<DeepReadonlyMetadata<TResource>> {
  const snapshot = exactInput(input);
  const result = createApplicationResult({
    category: "VALUE",
    payload: snapshot.resource,
  });
  if (
    typeof result.payload !== "object"
    || result.payload === null
    || Array.isArray(result.payload)
  ) {
    throw new TypeError(
      "One-time secret resource metadata must be a plain data object.",
    );
  }
  rejectPrivateMetadataKeys(result.payload);
  requireDeepFrozen(snapshot.resource);
  const issuance = {
    resource: result.payload as DeepReadonlyMetadata<TResource>,
    secret: requireSecret(snapshot.secret, result.payload as JsonMetadata),
  } as {
    resource: DeepReadonlyMetadata<TResource>;
    secret: string | null;
    [oneTimeSecretIssuanceBrand]: true;
  };
  Object.defineProperty(issuance, oneTimeSecretIssuanceBrand, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  });
  return Object.freeze(issuance);
}

export function isOneTimeSecretIssuance(
  value: unknown,
): value is OneTimeSecretIssuance {
  return (
    typeof value === "object"
    && value !== null
    && (value as { [oneTimeSecretIssuanceBrand]?: unknown })[
      oneTimeSecretIssuanceBrand
    ] === true
  );
}
