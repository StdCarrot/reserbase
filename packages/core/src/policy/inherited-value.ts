import {
  rejectProxyInput,
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";

export type JsonPrimitive = boolean | number | string | null;

export type JsonCompatibleValue =
  | JsonPrimitive
  | readonly JsonCompatibleValue[]
  | { readonly [key: string]: JsonCompatibleValue };

type IsAny<T> = 0 extends (1 & T) ? true : false;

type IsBroadJsonObject<T> =
  [T] extends [object]
    ? keyof T extends never
      ? true
      : false
    : false;

type JsonCompatibleAliasRelation<T> =
  [JsonCompatibleValue] extends [T]
    ? [T] extends [JsonCompatibleValue]
      ? "EXACT"
      : "WIDER"
    : "UNRELATED";

type JsonObjectCompatibility<T extends object> =
  keyof T extends never
    ? false
    : string extends keyof T
      ? Exclude<keyof T, string | number> extends never
        ? T extends { readonly [key: string]: infer Value }
          ? IsJsonCompatible<Value>
          : false
        : false
      : false extends {
          [Key in keyof T]-?: Key extends string
            ? IsJsonCompatible<T[Key]>
            : false;
        }[keyof T]
        ? false
        : true;

export type IsJsonCompatible<T> =
  IsAny<T> extends true
    ? false
    : [T] extends [never]
      ? false
      : IsBroadJsonObject<T> extends true
        ? false
        : JsonCompatibleAliasRelation<T> extends "EXACT"
          ? true
          : JsonCompatibleAliasRelation<T> extends "WIDER"
            ? false
            : T extends JsonPrimitive
              ? true
              : T extends readonly (infer Item)[]
                ? [Item] extends [never]
                  ? true
                  : false extends IsJsonCompatible<Item>
                    ? false
                    : true
                : T extends (...arguments_: never[]) => unknown
                  ? false
                  : T extends object
                    ? JsonObjectCompatibility<T>
                    : false;

export type JsonCompatibleInput<T> =
  [IsJsonCompatible<T>] extends [true] ? T : never;

export type DeepReadonlyJson<T> =
  IsAny<T> extends true
    ? never
    : [T] extends [never]
      ? never
      : IsBroadJsonObject<T> extends true
        ? never
        : JsonCompatibleAliasRelation<T> extends "EXACT"
          ? JsonCompatibleValue
          : JsonCompatibleAliasRelation<T> extends "WIDER"
            ? never
            : T extends JsonPrimitive
              ? T
              : T extends readonly unknown[]
                ? Readonly<{
                    [Key in keyof T]: DeepReadonlyJson<T[Key]>;
                  }>
                : T extends object
                  ? { readonly [Key in keyof T]: DeepReadonlyJson<T[Key]> }
                  : never;

export type InheritedValue<T> =
  [IsJsonCompatible<T>] extends [true]
    ? { readonly state: "INHERIT" }
      | { readonly state: "VALUE"; readonly value: DeepReadonlyJson<T> }
      | { readonly state: "DISABLED" }
      | { readonly state: "UNLIMITED" }
    : never;

export type InheritedValueInput<T> =
  [IsJsonCompatible<T>] extends [true]
    ? { readonly state: "INHERIT" }
      | { readonly state: "VALUE"; readonly value: T }
      | { readonly state: "DISABLED" }
      | { readonly state: "UNLIMITED" }
    : never;

export type PolicyOwnerKind = "ORGANIZATION" | "SCOPE" | "RESOURCE" | "OFFERING";

export interface PolicyOwnerReference {
  readonly kind: PolicyOwnerKind;
  readonly ownerId: string;
  readonly organizationId: string;
}

export interface PolicyAssignment {
  readonly owner: PolicyOwnerReference;
  readonly policyKey: string;
  readonly value: InheritedValue<JsonCompatibleValue>;
}

const MAX_COLLECTION_SIZE = 64;
const MAX_DEPTH = 8;
const MAX_NODES = 256;
const MAX_KEY_LENGTH = 128;
const MAX_STRING_LENGTH = 4_096;

interface CloneState {
  readonly active: WeakSet<object>;
  nodes: number;
}

function invalidValue(reason: string): never {
  throw new TypeError(`Inherited VALUE ${reason}.`);
}

function cloneJsonValue(value: unknown, state: CloneState, depth: number): unknown {
  state.nodes += 1;
  if (state.nodes > MAX_NODES) {
    invalidValue("contains too many values");
  }
  if (depth > MAX_DEPTH) {
    invalidValue("is nested too deeply");
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      invalidValue("contains a non-finite number");
    }
    return value;
  }
  if (typeof value === "string") {
    if (value.length > MAX_STRING_LENGTH) {
      invalidValue("contains an oversized string");
    }
    return value;
  }
  if (typeof value !== "object") {
    invalidValue("contains a non-JSON value");
  }
  rejectProxyInput(value, "Inherited VALUE");
  if (state.active.has(value)) {
    invalidValue("contains a cycle");
  }
  state.active.add(value);

  try {
    if (Array.isArray(value)) {
      const snapshot = snapshotPlainArray(
        value,
        "Inherited VALUE array",
        MAX_COLLECTION_SIZE,
      );
      const copy: unknown[] = [];
      for (const entry of snapshot) {
        copy.push(cloneJsonValue(entry, state, depth + 1));
      }
      return Object.freeze(copy);
    }

    const snapshot = snapshotPlainRecord(value, "Inherited VALUE object");
    const keys = Object.keys(snapshot);
    if (keys.length > MAX_COLLECTION_SIZE) {
      invalidValue("contains an oversized object");
    }
    const copy: Record<string, unknown> = {};
    for (const key of keys) {
      if (key.length === 0 || key.length > MAX_KEY_LENGTH) {
        invalidValue("contains an unsafe object key");
      }
      copy[key] = cloneJsonValue(snapshot[key], state, depth + 1);
    }
    return Object.freeze(copy);
  } finally {
    state.active.delete(value);
  }
}

export function createInheritedValue<const T>(
  input: {
    readonly state: "VALUE";
    readonly value: T & JsonCompatibleInput<NoInfer<T>>;
  },
): { readonly state: "VALUE"; readonly value: DeepReadonlyJson<T> };
export function createInheritedValue(
  input: { readonly state: "INHERIT" },
): { readonly state: "INHERIT" };
export function createInheritedValue(
  input: { readonly state: "DISABLED" },
): { readonly state: "DISABLED" };
export function createInheritedValue(
  input: { readonly state: "UNLIMITED" },
): { readonly state: "UNLIMITED" };
export function createInheritedValue<T>(
  input: InheritedValueInput<T>,
): InheritedValue<T>;
export function createInheritedValue(input: object): unknown {
  const snapshot = snapshotPlainRecord(input, "Inherited value input");
  const state = snapshot.state;
  const hasValue = Object.hasOwn(snapshot, "value");
  if (state === "VALUE") {
    if (!hasValue || snapshot.value === undefined) {
      invalidValue("must be defined");
    }
    const value = cloneJsonValue(snapshot.value, {
      active: new WeakSet<object>(),
      nodes: 0,
    }, 0);
    return Object.freeze({ state: "VALUE", value });
  }
  if (state !== "INHERIT" && state !== "DISABLED" && state !== "UNLIMITED") {
    throw new TypeError("Inherited value state is invalid.");
  }
  if (hasValue) {
    throw new TypeError(`${state} must not include a value.`);
  }
  return Object.freeze({ state });
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
}

export function createPolicyOwnerReference(
  input: PolicyOwnerReference,
): PolicyOwnerReference {
  const snapshot = snapshotPlainRecord(input, "PolicyOwnerReference");
  const { kind, ownerId, organizationId } = snapshot;
  if (
    kind !== "ORGANIZATION"
    && kind !== "SCOPE"
    && kind !== "RESOURCE"
    && kind !== "OFFERING"
  ) {
    throw new TypeError("kind must identify a policy owner.");
  }
  requireText(ownerId, "ownerId");
  requireText(organizationId, "organizationId");

  return Object.freeze({
    kind,
    ownerId,
    organizationId,
  });
}
