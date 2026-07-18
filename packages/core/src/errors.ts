export type StableErrorDetailValue =
  | boolean
  | number
  | string
  | null
  | StableErrorDetails
  | readonly StableErrorDetailValue[];

export interface StableErrorDetails {
  readonly [key: string]: StableErrorDetailValue;
}

export interface StableErrorOptions {
  readonly details?: StableErrorDetails;
  readonly cause?: unknown;
}

const MAX_COLLECTION_SIZE = 64;
const MAX_DEPTH = 6;
const MAX_DETAIL_NODES = 256;
const MAX_KEY_LENGTH = 128;
const MAX_STRING_LENGTH = 4_096;
const STABLE_CODE = /^[A-Za-z0-9]+(?:[._:-][A-Za-z0-9]+)*$/;
const SENSITIVE_KEY_PARTS = [
  "apikey",
  "authorization",
  "cookie",
  "credential",
  "password",
  "secret",
  "token",
] as const;

interface CloneState {
  readonly active: WeakSet<object>;
  nodes: number;
}

function invalidDetails(reason: string): never {
  throw new TypeError(`Stable error details ${reason}.`);
}

function cloneDetailValue(
  value: unknown,
  state: CloneState,
  depth: number,
): StableErrorDetailValue {
  state.nodes += 1;
  if (state.nodes > MAX_DETAIL_NODES) {
    invalidDetails("contain too many values");
  }
  if (depth > MAX_DEPTH) {
    invalidDetails("are nested too deeply");
  }

  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      invalidDetails("contain a non-finite number");
    }
    return value;
  }
  if (typeof value === "string") {
    if (value.length > MAX_STRING_LENGTH) {
      invalidDetails("contain an oversized string");
    }
    return value;
  }
  if (typeof value !== "object") {
    invalidDetails("contain an unsupported value");
  }

  if (state.active.has(value)) {
    invalidDetails("contain a cycle");
  }
  state.active.add(value);

  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_COLLECTION_SIZE) {
        invalidDetails("contain an oversized array");
      }
      const expectedKeys = new Set<string>(["length"]);
      const copy: StableErrorDetailValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const key = String(index);
        expectedKeys.add(key);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor === undefined || !("value" in descriptor)) {
          invalidDetails("contain an unsafe array entry");
        }
        copy.push(cloneDetailValue(descriptor.value, state, depth + 1));
      }
      if (Reflect.ownKeys(value).some((key) => (
        typeof key !== "string" || !expectedKeys.has(key)
      ))) {
        invalidDetails("contain an unsafe array property");
      }
      return Object.freeze(copy);
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      invalidDetails("contain a non-plain object");
    }

    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_COLLECTION_SIZE) {
      invalidDetails("contain an oversized object");
    }
    const copy: Record<string, StableErrorDetailValue> = {};

    for (const key of keys) {
      if (typeof key !== "string") {
        invalidDetails("contain a symbol key");
      }
      if (key.length === 0 || key.length > MAX_KEY_LENGTH) {
        invalidDetails("contain an invalid key");
      }
      const normalizedKey = key.replaceAll(/[^A-Za-z0-9]/g, "").toLowerCase();
      if (
        key === "__proto__"
        || key === "constructor"
        || key === "prototype"
        || SENSITIVE_KEY_PARTS.some((part) => normalizedKey.includes(part))
      ) {
        invalidDetails("contain an unsafe key");
      }

      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor)) {
        invalidDetails("contain an accessor");
      }
      copy[key] = cloneDetailValue(descriptor.value, state, depth + 1);
    }

    return Object.freeze(copy);
  } finally {
    state.active.delete(value);
  }
}

function cloneDetails(details: StableErrorDetails): StableErrorDetails {
  const cloned = cloneDetailValue(details, {
    active: new WeakSet<object>(),
    nodes: 0,
  }, 0);

  if (cloned === null || Array.isArray(cloned) || typeof cloned !== "object") {
    invalidDetails("must be a plain object");
  }
  return cloned as StableErrorDetails;
}

export class StableError extends Error {
  readonly code: string;
  readonly details?: StableErrorDetails;

  constructor(code: string, message: string, options: StableErrorOptions = {}) {
    if (typeof code !== "string" || !STABLE_CODE.test(code)) {
      throw new TypeError("Stable error code must be a non-empty stable identifier.");
    }
    if (typeof message !== "string" || message.trim().length === 0) {
      throw new TypeError("Stable error message must be non-empty.");
    }
    if (options.cause === undefined) {
      super(message);
    } else {
      super(message, { cause: options.cause });
    }
    this.name = "StableError";
    this.code = code;
    this.details = options.details === undefined
      ? undefined
      : cloneDetails(options.details);
  }
}
