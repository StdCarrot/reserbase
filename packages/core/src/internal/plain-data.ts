import { types as utilTypes } from "node:util";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function invalidPlainData(label: string, reason: string): never {
  throw new TypeError(`${label} ${reason}.`);
}

export function rejectProxyInput(value: unknown, label: string): void {
  if (typeof value === "object" && value !== null && utilTypes.isProxy(value)) {
    invalidPlainData(label, "must not be a Proxy");
  }
}

export function snapshotPlainRecord(
  value: unknown,
  label: string,
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null) {
    invalidPlainData(label, "must be a plain data object");
  }
  rejectProxyInput(value, label);
  if (Array.isArray(value)) {
    invalidPlainData(label, "must be a plain data object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalidPlainData(label, "must be a plain data object");
  }

  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || UNSAFE_KEYS.has(key)) {
      invalidPlainData(label, "contains an unsafe key");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      invalidPlainData(label, "must contain data properties only");
    }
    Object.defineProperty(snapshot, key, {
      configurable: false,
      enumerable: true,
      value: descriptor.value,
      writable: false,
    });
  }
  return Object.freeze(snapshot);
}

export function snapshotPlainArray(
  value: unknown,
  label: string,
  maximumLength = Number.MAX_SAFE_INTEGER,
): readonly unknown[] {
  if (typeof value !== "object" || value === null) {
    invalidPlainData(label, "must be a plain data array");
  }
  rejectProxyInput(value, label);
  if (!Array.isArray(value)) {
    invalidPlainData(label, "must be a plain data array");
  }

  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined
    || !("value" in lengthDescriptor)
    || !Number.isSafeInteger(lengthDescriptor.value)
    || lengthDescriptor.value < 0
    || lengthDescriptor.value > maximumLength
  ) {
    invalidPlainData(label, "has an invalid length");
  }
  const length = lengthDescriptor.value;
  const expectedKeys = new Set<string>(["length"]);
  const snapshot: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const key = String(index);
    expectedKeys.add(key);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      invalidPlainData(label, "must be a dense data array");
    }
    snapshot.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).some((key) => (
    typeof key !== "string" || !expectedKeys.has(key)
  ))) {
    invalidPlainData(label, "contains an unsafe property");
  }
  return Object.freeze(snapshot);
}
