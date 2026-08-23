import {
  rejectProxyInput,
  snapshotPlainArray,
  snapshotPlainRecord,
} from "./plain-data.js";
import type { JsonCompatibleValue } from "../policy/inherited-value.js";

const MAX_COLLECTION_SIZE = 366;
const MAX_DEPTH = 8;
const MAX_NODES = 2_048;
const MAX_KEY_LENGTH = 128;
const MAX_STRING_LENGTH = 4_096;

interface CloneState {
  readonly active: WeakSet<object>;
  nodes: number;
}

function invalidResultData(reason: string): never {
  throw new TypeError(`Application result payload ${reason}.`);
}

function cloneValue(value: unknown, state: CloneState, depth: number): JsonCompatibleValue {
  state.nodes += 1;
  if (state.nodes > MAX_NODES) {
    invalidResultData("contains too many values");
  }
  if (depth > MAX_DEPTH) {
    invalidResultData("is nested too deeply");
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      invalidResultData("contains a non-finite number");
    }
    return value;
  }
  if (typeof value === "string") {
    if (value.length > MAX_STRING_LENGTH) {
      invalidResultData("contains an oversized string");
    }
    return value;
  }
  if (typeof value !== "object") {
    invalidResultData("contains a non-JSON value");
  }
  rejectProxyInput(value, "Application result payload");
  if (state.active.has(value)) {
    invalidResultData("contains a cycle");
  }
  state.active.add(value);

  try {
    if (Array.isArray(value)) {
      const snapshot = snapshotPlainArray(
        value,
        "Application result payload array",
        MAX_COLLECTION_SIZE,
      );
      return Object.freeze(snapshot.map((entry) => (
        cloneValue(entry, state, depth + 1)
      )));
    }

    const snapshot = snapshotPlainRecord(value, "Application result payload object");
    const keys = Object.keys(snapshot);
    if (keys.length > MAX_COLLECTION_SIZE) {
      invalidResultData("contains an oversized object");
    }
    const copy: Record<string, JsonCompatibleValue> = {};
    for (const key of keys) {
      if (key.length === 0 || key.length > MAX_KEY_LENGTH) {
        invalidResultData("contains an unsafe object key");
      }
      copy[key] = cloneValue(snapshot[key], state, depth + 1);
    }
    return Object.freeze(copy);
  } finally {
    state.active.delete(value);
  }
}

export function cloneApplicationResultData(value: unknown): JsonCompatibleValue {
  return cloneValue(value, { active: new WeakSet<object>(), nodes: 0 }, 0);
}
