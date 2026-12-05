import { snapshotPlainRecord } from "../internal/plain-data.js";
import { cloneApplicationResultData } from "../internal/application-result-data.js";
import { rejectSensitiveJsonKeys } from "../internal/sensitive-json.js";
import { StableError, type StableErrorDetails } from "../errors.js";
import {
  createInheritedValue,
  type JsonCompatibleValue,
} from "../policy/inherited-value.js";
import type { OperationScope } from "./operation-scope.js";

const MAX_OPERATION_ID_LENGTH = 128;
const MAX_KEY_LENGTH = 512;

export type ApplicationResultCategory =
  | "VALUE"
  | "CREATED"
  | "ACCEPTED"
  | "EMPTY";

export type ApplicationResult =
  | Readonly<{
      category: Exclude<ApplicationResultCategory, "EMPTY">;
      payload: JsonCompatibleValue;
    }>
  | Readonly<{
      category: "EMPTY";
      payload: null;
    }>;

export interface ApplicationResultInput {
  readonly category: ApplicationResultCategory;
  readonly payload: unknown;
}

export interface IdempotencyClaimInput {
  readonly operationId: string;
  readonly key: string;
  readonly requestValue: unknown;
}

export type StoredIdempotencyOutcome = ApplicationResult;

export interface StoredIdempotencyFailure {
  readonly category: "STABLE_ERROR";
  readonly code: string;
  readonly message: string;
  readonly details?: StableErrorDetails;
}

export type StoredIdempotencyRecordOutcome =
  | StoredIdempotencyOutcome
  | StoredIdempotencyFailure;

interface IdempotencyRecordBase {
  readonly claimId: string;
  readonly principalId: string;
  readonly operationId: string;
  readonly keyDigest: string;
  readonly requestFingerprint: string;
  readonly status: "PENDING" | "COMPLETED";
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly outcome: StoredIdempotencyRecordOutcome | null;
}

export type IdempotencyRecord =
  | (IdempotencyRecordBase & Readonly<{
      operationScope: "SYSTEM";
      organizationId: null;
    }>)
  | (IdempotencyRecordBase & Readonly<{
      operationScope: "ORGANIZATION";
      organizationId: string;
    }>);

export interface IdempotencyStoreClaimInput {
  readonly claimId: string;
  readonly operationId: string;
  readonly keyDigest: string;
  readonly requestFingerprint: string;
  readonly legacyRequestFingerprints?: readonly string[];
  readonly retentionSeconds: number;
}

export interface IdempotencyCompletionInput {
  readonly claimId: string;
  readonly outcome: StoredIdempotencyOutcome;
}

export interface IdempotencyFailureCompletionInput {
  readonly claimId: string;
  readonly failure: StoredIdempotencyFailure;
}

export type IdempotencyClaim =
  | Readonly<{ state: "STARTED"; claimId: string }>
  | Readonly<{ state: "REPLAY"; outcome: StoredIdempotencyOutcome }>;

export interface IdempotencyStore {
  claim(
    scope: OperationScope,
    input: IdempotencyStoreClaimInput,
  ): Promise<IdempotencyClaim>;
  complete(
    scope: OperationScope,
    input: IdempotencyCompletionInput,
  ): Promise<StoredIdempotencyOutcome>;
  fail(
    scope: OperationScope,
    input: IdempotencyFailureCompletionInput,
  ): Promise<StoredIdempotencyFailure>;
  abandon?(scope: OperationScope, claimId: string): Promise<void>;
}

function requireExactKeys(
  snapshot: Readonly<Record<string, unknown>>,
  expected: readonly string[],
  label: string,
): void {
  const expectedKeys = new Set(expected);
  if (
    Object.keys(snapshot).length !== expected.length
    || Object.keys(snapshot).some((key) => !expectedKeys.has(key))
  ) {
    throw new TypeError(`${label} has invalid fields.`);
  }
}

function requireBoundedText(
  value: unknown,
  label: string,
  maximumLength: number,
): string {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximumLength
  ) {
    throw new TypeError(
      `${label} must contain 1 through ${maximumLength} characters.`,
    );
  }
  return value;
}

function cloneBoundedJson(value: unknown): JsonCompatibleValue {
  const validate = createInheritedValue as (input: object) => Readonly<{
    state: "VALUE";
    value: JsonCompatibleValue;
  }>;
  return validate({ state: "VALUE", value }).value;
}

function cloneBoundedApplicationResult(value: unknown): JsonCompatibleValue {
  return cloneApplicationResultData(value);
}

export function createIdempotencyClaimInput(
  input: IdempotencyClaimInput,
): IdempotencyClaimInput {
  const snapshot = snapshotPlainRecord(input, "Idempotency claim input");
  requireExactKeys(
    snapshot,
    ["operationId", "key", "requestValue"],
    "Idempotency claim input",
  );
  return Object.freeze({
    operationId: requireBoundedText(
      snapshot.operationId,
      "Idempotency operation identifier",
      MAX_OPERATION_ID_LENGTH,
    ),
    key: requireBoundedText(
      snapshot.key,
      "Idempotency key",
      MAX_KEY_LENGTH,
    ),
    requestValue: cloneBoundedJson(snapshot.requestValue),
  });
}

export function createApplicationResult(
  input: ApplicationResultInput,
): ApplicationResult {
  const snapshot = snapshotPlainRecord(input, "Application result");
  requireExactKeys(snapshot, ["category", "payload"], "Application result");
  if (
    snapshot.category !== "VALUE"
    && snapshot.category !== "CREATED"
    && snapshot.category !== "ACCEPTED"
    && snapshot.category !== "EMPTY"
  ) {
    throw new TypeError("Application result category is invalid.");
  }
  const payload = cloneBoundedApplicationResult(snapshot.payload);
  if (snapshot.category === "EMPTY" && payload !== null) {
    throw new TypeError("EMPTY application results require a null payload.");
  }
  rejectSensitiveJsonKeys(payload, "Application result payload");
  return Object.freeze({
    category: snapshot.category,
    payload,
  }) as ApplicationResult;
}

export function createStoredIdempotencyOutcome(
  input: ApplicationResultInput,
): StoredIdempotencyOutcome {
  return createApplicationResult(input);
}

export function createStoredIdempotencyFailure(
  input: Readonly<{
    category?: "STABLE_ERROR";
    code: string;
    message: string;
    details?: StableErrorDetails;
  }>,
): StoredIdempotencyFailure {
  const snapshot = snapshotPlainRecord(input, "Idempotency failure");
  requireExactKeys(
    snapshot,
    [
      ...(snapshot.category === undefined ? [] : ["category"]),
      "code",
      ...(snapshot.details === undefined ? [] : ["details"]),
      "message",
    ],
    "Idempotency failure",
  );
  if (
    snapshot.category !== undefined
    && snapshot.category !== "STABLE_ERROR"
  ) {
    throw new TypeError("Idempotency failure category is invalid.");
  }
  if (
    typeof snapshot.message !== "string"
    || snapshot.message.trim().length === 0
    || Array.from(snapshot.message).length > 4_096
  ) {
    throw new TypeError(
      "Idempotency failure message must contain 1 through 4096 characters.",
    );
  }
  const stable = new StableError(
    snapshot.code as string,
    snapshot.message,
    snapshot.details === undefined
      ? {}
      : { details: snapshot.details as StableErrorDetails },
  );
  return Object.freeze({
    category: "STABLE_ERROR",
    code: stable.code,
    message: stable.message,
    ...(stable.details === undefined ? {} : { details: stable.details }),
  });
}

export function restoreStoredIdempotencyFailure(
  input: StoredIdempotencyFailure,
): StableError {
  const failure = createStoredIdempotencyFailure(input);
  return new StableError(
    failure.code,
    failure.message,
    failure.details === undefined ? {} : { details: failure.details },
  );
}
