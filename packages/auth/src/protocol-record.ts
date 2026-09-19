import { types } from "node:util";

import type { AdapterPayload } from "oidc-provider";

export type StoredProtocolRecord = Readonly<{
  model: string;
  identifierKey: string;
  recordEnvelope: string;
  protectionKeyId: string;
  payload: string;
  grantId: string | null;
  userCodeKey: string | null;
  uidKey: string | null;
  expiresAt: Date | null;
  consumedAt: Date | null;
}>;

export type SensitivePathSegment = string | number;

export type ProtectedProtocolField = Readonly<{
  path: readonly SensitivePathSegment[];
  value: string;
}>;

export type PreparedProtocolPayload = Readonly<{
  payload: AdapterPayload;
  sensitiveFields: readonly ProtectedProtocolField[];
  serialized: string;
  uid: string | undefined;
  userCode: string | undefined;
}>;

const maximumPayloadBytes = 65_536;
const maximumPayloadDepth = 32;
const maximumPayloadNodes = 10_000;
const encoder = new TextEncoder();
const sensitiveCredentialFields = new Set([
  "cookie",
  "jti",
  "uid",
  "userCode",
]);

type CopyState = {
  nodes: number;
  readonly seen: WeakSet<object>;
  readonly sensitiveFields: ProtectedProtocolField[];
  jti: string | undefined;
  uid: string | undefined;
  userCode: string | undefined;
};

function invalidPayload(cause?: unknown): never {
  throw new TypeError("Protocol record payload cannot be persisted.", {
    ...(cause === undefined ? {} : { cause }),
  });
}

function invalidStoredPayload(): never {
  throw new TypeError("Protocol record payload cannot be read.");
}

function copyPrimitive(
  value: unknown,
  path: readonly SensitivePathSegment[],
) {
  if (
    value === null
    || typeof value === "string"
    || typeof value === "boolean"
  ) {
    return value;
  }
  if (
    typeof value === "number"
    && Number.isFinite(value)
    && !Object.is(value, -0)
  ) {
    return value;
  }
  invalidPayload(new TypeError(
    `Unsupported ${typeof value} value at ${JSON.stringify(path)}.`,
  ));
}

function ownDataDescriptor(value: object, key: PropertyKey) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (
    descriptor === undefined
    || !("value" in descriptor)
    || descriptor.get !== undefined
    || descriptor.set !== undefined
  ) {
    invalidPayload();
  }
  return descriptor;
}

function copyArray(
  value: unknown[],
  state: CopyState,
  depth: number,
  path: readonly SensitivePathSegment[],
) {
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    invalidPayload();
  }
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key === "symbol")) {
    invalidPayload();
  }
  const lengthDescriptor = ownDataDescriptor(value, "length");
  const length = lengthDescriptor.value;
  if (
    typeof length !== "number"
    || !Number.isSafeInteger(length)
    || length < 0
    || keys.length !== length + 1
  ) {
    invalidPayload();
  }
  const copied: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = ownDataDescriptor(value, String(index));
    if (!descriptor.enumerable) {
      invalidPayload();
    }
    copied.push(copyData(
      descriptor.value,
      state,
      depth + 1,
      [...path, index],
      false,
    ));
  }
  return copied;
}

function copyObject(
  value: object,
  state: CopyState,
  depth: number,
  path: readonly SensitivePathSegment[],
  root: boolean,
) {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalidPayload();
  }
  const copied = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      invalidPayload();
    }
    const descriptor = ownDataDescriptor(value, key);
    if (!descriptor.enumerable) {
      invalidPayload();
    }
    if (sensitiveCredentialFields.has(key)) {
      state.nodes += 1;
      if (
        state.nodes > maximumPayloadNodes
        || depth + 1 > maximumPayloadDepth
        || typeof descriptor.value !== "string"
      ) {
        invalidPayload();
      }
      state.sensitiveFields.push({
        path: [...path, key],
        value: descriptor.value,
      });
      if (root && key === "jti") {
        state.jti = descriptor.value;
      } else if (root && key === "userCode") {
        state.userCode = descriptor.value;
      } else if (root && key === "uid") {
        state.uid = descriptor.value;
      }
      continue;
    }
    const copiedValue = copyData(
      descriptor.value,
      state,
      depth + 1,
      [...path, key],
      false,
    );
    if (root && key === "consumed") {
      continue;
    }
    Object.defineProperty(copied, key, {
      configurable: true,
      enumerable: true,
      value: copiedValue,
      writable: true,
    });
  }
  return copied;
}

function copyData(
  value: unknown,
  state: CopyState,
  depth: number,
  path: readonly SensitivePathSegment[],
  root: boolean,
): unknown {
  state.nodes += 1;
  if (state.nodes > maximumPayloadNodes || depth > maximumPayloadDepth) {
    invalidPayload();
  }
  if (typeof value !== "object" || value === null) {
    return copyPrimitive(value, path);
  }
  if (types.isProxy(value)) {
    invalidPayload();
  }
  if (state.seen.has(value)) {
    invalidPayload(new TypeError(
      `Circular object reference at ${JSON.stringify(path)}.`,
    ));
  }
  state.seen.add(value);
  try {
    return Array.isArray(value)
      ? copyArray(value, state, depth, path)
      : copyObject(value, state, depth, path, root);
  } finally {
    state.seen.delete(value);
  }
}

function copyProtocolPayload(payload: unknown) {
  const state: CopyState = {
    nodes: 0,
    seen: new WeakSet(),
    sensitiveFields: [],
    jti: undefined,
    uid: undefined,
    userCode: undefined,
  };
  const copied = copyData(payload, state, 0, [], true);
  if (Array.isArray(copied) || typeof copied !== "object" || copied === null) {
    invalidPayload();
  }
  return {
    copied: copied as AdapterPayload,
    jti: state.jti,
    sensitiveFields: state.sensitiveFields,
    uid: state.uid,
    userCode: state.userCode,
  };
}

function serializedPath(path: readonly SensitivePathSegment[]) {
  return JSON.stringify(path);
}

function sortedSensitiveFields(fields: readonly ProtectedProtocolField[]) {
  return [...fields].sort((left, right) =>
    serializedPath(left.path).localeCompare(serializedPath(right.path))
  );
}

function validatePath(path: unknown): SensitivePathSegment[] {
  if (!Array.isArray(path) || path.length === 0) {
    invalidStoredPayload();
  }
  const validated = path.map((segment) => {
    if (typeof segment === "string") {
      return segment;
    }
    if (
      typeof segment === "number"
      && Number.isSafeInteger(segment)
      && segment >= 0
    ) {
      return segment;
    }
    invalidStoredPayload();
  });
  if (
    validated.length > maximumPayloadDepth
    || typeof validated.at(-1) !== "string"
    || !sensitiveCredentialFields.has(validated.at(-1) as string)
  ) {
    invalidStoredPayload();
  }
  return validated;
}

function protectedFieldsFromUnknown(value: unknown) {
  if (!Array.isArray(value) || value.length > maximumPayloadNodes) {
    invalidStoredPayload();
  }
  const seenPaths = new Set<string>();
  return value.map((entry) => {
    if (types.isProxy(entry) || typeof entry !== "object" || entry === null) {
      invalidStoredPayload();
    }
    const keys = Reflect.ownKeys(entry);
    if (
      keys.length !== 2
      || !keys.includes("path")
      || !keys.includes("value")
    ) {
      invalidStoredPayload();
    }
    const pathDescriptor = ownDataDescriptor(entry, "path");
    const valueDescriptor = ownDataDescriptor(entry, "value");
    if (
      !pathDescriptor.enumerable
      || !valueDescriptor.enumerable
      || typeof valueDescriptor.value !== "string"
    ) {
      invalidStoredPayload();
    }
    const path = validatePath(pathDescriptor.value);
    const key = serializedPath(path);
    if (seenPaths.has(key)) {
      invalidStoredPayload();
    }
    seenPaths.add(key);
    return { path, value: valueDescriptor.value };
  });
}

function ownContainerValue(container: object, segment: SensitivePathSegment) {
  if (types.isProxy(container)) {
    invalidStoredPayload();
  }
  if (typeof segment === "number" && !Array.isArray(container)) {
    invalidStoredPayload();
  }
  if (typeof segment === "string" && Array.isArray(container)) {
    invalidStoredPayload();
  }
  const descriptor = Object.getOwnPropertyDescriptor(
    container,
    String(segment),
  );
  if (
    descriptor === undefined
    || !("value" in descriptor)
    || typeof descriptor.value !== "object"
    || descriptor.value === null
  ) {
    invalidStoredPayload();
  }
  return descriptor.value as object;
}

function restoreProtectedFields(
  payload: AdapterPayload,
  fields: readonly ProtectedProtocolField[],
) {
  for (const field of fields) {
    let container: object = payload;
    for (const segment of field.path.slice(0, -1)) {
      container = ownContainerValue(container, segment);
    }
    const finalSegment = field.path.at(-1)!;
    if (
      typeof finalSegment !== "string"
      || Array.isArray(container)
      || Object.getOwnPropertyDescriptor(container, finalSegment) !== undefined
    ) {
      invalidStoredPayload();
    }
    Object.defineProperty(container, finalSegment, {
      configurable: true,
      enumerable: true,
      value: field.value,
      writable: true,
    });
  }
}

export function prepareProtocolPayload(
  payload: AdapterPayload,
  identifier: string,
): PreparedProtocolPayload {
  try {
    const prepared = copyProtocolPayload(payload);
    if (prepared.jti !== undefined && prepared.jti !== identifier) {
      invalidPayload();
    }
    const serialized = JSON.stringify(prepared.copied);
    const protectedSerialized = JSON.stringify({
      identifier,
      sensitiveFields: prepared.sensitiveFields,
    });
    if (
      encoder.encode(serialized).byteLength
        + encoder.encode(protectedSerialized).byteLength
      > maximumPayloadBytes
    ) {
      invalidPayload();
    }
    return {
      payload: prepared.copied,
      sensitiveFields: prepared.sensitiveFields,
      serialized,
      uid: prepared.uid,
      userCode: prepared.userCode,
    };
  } catch (error) {
    invalidPayload(error);
  }
}

export function rehydrateProtocolPayload(
  serialized: string,
  identifier: string,
  suppliedFields: unknown,
) {
  try {
    if (encoder.encode(serialized).byteLength > maximumPayloadBytes) {
      invalidStoredPayload();
    }
    const parsed = JSON.parse(serialized) as unknown;
    const credentialFree = copyProtocolPayload(parsed);
    if (credentialFree.sensitiveFields.length !== 0) {
      invalidStoredPayload();
    }
    const fields = protectedFieldsFromUnknown(suppliedFields);
    restoreProtectedFields(credentialFree.copied, fields);
    const verified = prepareProtocolPayload(credentialFree.copied, identifier);
    const expected = sortedSensitiveFields(fields);
    const actual = sortedSensitiveFields(verified.sensitiveFields);
    if (
      verified.serialized !== serialized
      || JSON.stringify(actual) !== JSON.stringify(expected)
    ) {
      invalidStoredPayload();
    }
    return credentialFree.copied;
  } catch {
    invalidStoredPayload();
  }
}
