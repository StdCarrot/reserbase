import { snapshotPlainRecord } from "../internal/plain-data.js";
import { rejectSensitiveJsonKeys } from "../internal/sensitive-json.js";
import {
  createInheritedValue,
  type JsonCompatibleValue,
} from "../policy/inherited-value.js";
import type { TrustedOrganizationContext } from "./organization-context.js";

const MAX_OPERATION_LENGTH = 128;
const MAX_ROUTE_LENGTH = 255;
const MAX_KEY_LENGTH = 512;
const MAX_HEADER_VALUE_LENGTH = 4_096;
const ALLOWED_OUTCOME_HEADERS = new Set([
  "content-type",
  "etag",
  "location",
  "retry-after",
]);

export interface IdempotencyClaimInput {
  readonly operation: string;
  readonly route: string;
  readonly key: string;
  readonly requestValue: unknown;
}

export interface StoredIdempotencyOutcome {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: JsonCompatibleValue;
}

export interface IdempotencyRecord {
  readonly claimId: string;
  readonly organizationId: string;
  readonly principalId: string;
  readonly operation: string;
  readonly route: string;
  readonly keyDigest: string;
  readonly requestFingerprint: string;
  readonly status: "PENDING" | "COMPLETED";
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly outcome: StoredIdempotencyOutcome | null;
}

export interface IdempotencyStoreClaimInput {
  readonly claimId: string;
  readonly operation: string;
  readonly route: string;
  readonly keyDigest: string;
  readonly requestFingerprint: string;
  readonly retentionSeconds: number;
}

export interface IdempotencyCompletionInput {
  readonly claimId: string;
  readonly outcome: StoredIdempotencyOutcome;
}

export type IdempotencyClaim =
  | Readonly<{ state: "STARTED"; claimId: string }>
  | Readonly<{ state: "REPLAY"; outcome: StoredIdempotencyOutcome }>;

export interface IdempotencyStore {
  claim(
    context: TrustedOrganizationContext,
    input: IdempotencyStoreClaimInput,
  ): Promise<IdempotencyClaim>;
  complete(
    context: TrustedOrganizationContext,
    input: IdempotencyCompletionInput,
  ): Promise<StoredIdempotencyOutcome>;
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

export function createIdempotencyClaimInput(
  input: IdempotencyClaimInput,
): IdempotencyClaimInput {
  const snapshot = snapshotPlainRecord(input, "Idempotency claim input");
  requireExactKeys(
    snapshot,
    ["operation", "route", "key", "requestValue"],
    "Idempotency claim input",
  );
  return Object.freeze({
    operation: requireBoundedText(
      snapshot.operation,
      "Idempotency operation",
      MAX_OPERATION_LENGTH,
    ),
    route: requireBoundedText(
      snapshot.route,
      "Idempotency route",
      MAX_ROUTE_LENGTH,
    ),
    key: requireBoundedText(
      snapshot.key,
      "Idempotency key",
      MAX_KEY_LENGTH,
    ),
    requestValue: cloneBoundedJson(snapshot.requestValue),
  });
}

export function createStoredIdempotencyOutcome(
  input: Readonly<{
    status: number;
    headers: Readonly<Record<string, string>>;
    body: unknown;
  }>,
): StoredIdempotencyOutcome {
  const snapshot = snapshotPlainRecord(input, "Stored idempotency outcome");
  requireExactKeys(
    snapshot,
    ["status", "headers", "body"],
    "Stored idempotency outcome",
  );
  if (
    !Number.isSafeInteger(snapshot.status)
    || (snapshot.status as number) < 100
    || (snapshot.status as number) > 599
  ) {
    throw new TypeError("Stored idempotency status must be between 100 and 599.");
  }
  const suppliedHeaders = snapshotPlainRecord(
    snapshot.headers,
    "Stored idempotency headers",
  );
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(suppliedHeaders)) {
    const normalizedName = name.toLowerCase();
    if (
      !ALLOWED_OUTCOME_HEADERS.has(normalizedName)
      || Object.hasOwn(headers, normalizedName)
      || typeof value !== "string"
      || value.length > MAX_HEADER_VALUE_LENGTH
    ) {
      throw new TypeError("Stored idempotency header is invalid.");
    }
    headers[normalizedName] = value;
  }
  const body = cloneBoundedJson(snapshot.body);
  rejectSensitiveJsonKeys(body, "Stored idempotency outcome body");
  return Object.freeze({
    status: snapshot.status as number,
    headers: Object.freeze(headers),
    body,
  });
}
