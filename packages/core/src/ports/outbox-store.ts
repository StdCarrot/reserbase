import type { JsonCompatibleValue } from "../policy/inherited-value.js";
import { rejectSensitiveJsonKeys } from "../internal/sensitive-json.js";
import type { OperationScope } from "./operation-scope.js";
import type {
  PublicCursorQuery,
  PublicPage,
} from "./public-operation-repositories.js";

export type OutboxScope =
  | Readonly<{ kind: "SYSTEM"; organizationId: null }>
  | Readonly<{ kind: "ORGANIZATION"; organizationId: string }>;

export type OutboxState = "AVAILABLE" | "LEASED" | "COMPLETED" | "DEAD_LETTER";
export type OutboxFailureClassification = "TRANSIENT" | "PERMANENT";
export type OutboxFailureCode =
  | "JOB_DEADLINE_EXCEEDED"
  | "JOB_NOT_REGISTERED"
  | "UNEXPECTED_JOB_ERROR"
  | "CLASSIFIED_TRANSIENT_JOB_ERROR"
  | "CLASSIFIED_PERMANENT_JOB_ERROR";

const outboxFailureMetadataBrand = Symbol("reserbase.outboxFailureMetadata");
const createdOutboxFailureMetadata = new WeakSet<object>();

const OUTBOX_FAILURE_POLICY = Object.freeze({
  JOB_DEADLINE_EXCEEDED: Object.freeze({
    classification: "TRANSIENT" as const,
    message: "The total job execution deadline was exceeded.",
  }),
  JOB_NOT_REGISTERED: Object.freeze({
    classification: "PERMANENT" as const,
    message: "The outbox job is not registered.",
  }),
  UNEXPECTED_JOB_ERROR: Object.freeze({
    classification: "TRANSIENT" as const,
    message: "The job failed unexpectedly.",
  }),
  CLASSIFIED_TRANSIENT_JOB_ERROR: Object.freeze({
    classification: "TRANSIENT" as const,
    message: "The job failed with a classified transient error.",
  }),
  CLASSIFIED_PERMANENT_JOB_ERROR: Object.freeze({
    classification: "PERMANENT" as const,
    message: "The job failed with a classified permanent error.",
  }),
});

export interface OutboxFailureMetadata {
  readonly [outboxFailureMetadataBrand]: true;
  readonly classification: OutboxFailureClassification;
  readonly code: OutboxFailureCode;
  readonly message: string;
}

export function createOutboxFailureMetadata(
  suppliedCode: OutboxFailureCode,
): OutboxFailureMetadata {
  const policy = OUTBOX_FAILURE_POLICY[suppliedCode];
  if (policy === undefined) {
    throw new TypeError("Outbox failure code is invalid.");
  }
  const metadata: OutboxFailureMetadata = Object.freeze({
    [outboxFailureMetadataBrand]: true as const,
    classification: policy.classification,
    code: suppliedCode,
    message: policy.message,
  });
  createdOutboxFailureMetadata.add(metadata);
  return metadata;
}

export function requireCreatedOutboxFailureMetadata(
  value: unknown,
): OutboxFailureMetadata {
  if (
    typeof value !== "object"
    || value === null
    || !createdOutboxFailureMetadata.has(value)
  ) {
    throw new TypeError("Outbox retry requires library-created failure metadata.");
  }
  const metadata = value as OutboxFailureMetadata;
  const policy = OUTBOX_FAILURE_POLICY[metadata.code];
  if (
    policy === undefined
    || metadata.classification !== policy.classification
    || metadata.message !== policy.message
  ) {
    throw new TypeError("Outbox retry requires library-created failure metadata.");
  }
  return metadata;
}

export interface OutboxAppendInput {
  readonly schemaVersion: number;
  readonly eventId: string;
  readonly eventType: string;
  readonly scope: OutboxScope;
  readonly aggregate: Readonly<{ type: string; id: string }>;
  readonly payload: JsonCompatibleValue;
  readonly jobId: string;
  readonly availableDelaySeconds?: number;
  readonly attemptLimit: number;
}

export interface OutboxRecord {
  readonly schemaVersion: number;
  readonly eventId: string;
  readonly eventType: string;
  readonly scope: OutboxScope;
  readonly aggregate: Readonly<{ type: string; id: string }>;
  readonly payload: JsonCompatibleValue;
  readonly jobId: string;
  readonly attemptLimit: number;
  readonly occurredAt: string;
  readonly availableAt: string;
  readonly createdAt: string;
  readonly state: OutboxState;
  readonly attemptCount: number;
  readonly cycleAttemptCount: number;
  readonly leaseOwner: string | null;
  readonly leaseToken: string | null;
  readonly leaseExpiresAt: string | null;
  readonly completedAt: string | null;
}

export interface OutboxClaimedRecord extends OutboxRecord {
  readonly state: "LEASED";
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly leaseExpiresAt: string;
  readonly attemptNumber: number;
}

export interface BookingDeliveryProgressStore {
  listCompleted(event: OutboxClaimedRecord): Promise<readonly string[]>;
  complete(event: OutboxClaimedRecord, effectId: string): Promise<void>;
}

export interface OutboxAttempt {
  readonly eventId: string;
  readonly attemptNumber: number;
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly outcome: "STARTED" | "SUCCEEDED" | "RETRY" | "DEAD_LETTER";
  readonly classification: OutboxFailureClassification | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export interface OutboxClaimInput {
  readonly batchSize: number;
  readonly attemptLimit: number;
  readonly jobId: string;
  readonly leaseOwner: string;
  readonly leaseDurationSeconds: number;
  /** Reserve rows without recording attempts. Valid only with startAttempt. */
  readonly deferAttempt?: boolean;
}

export interface OutboxClaimResult {
  readonly claimed: readonly OutboxClaimedRecord[];
  /** Number of records moved to DEAD_LETTER during this claim. */
  readonly deadLettered: number;
}

export interface OutboxLeaseIdentity {
  readonly eventId: string;
  readonly leaseOwner: string;
  readonly leaseToken: string;
}

export interface OutboxRetryInput extends OutboxLeaseIdentity {
  readonly attemptLimit?: number;
  readonly failure: OutboxFailureMetadata;
  readonly retryDelaySeconds: number;
}

export type OutboxReplayAuthorizer = (
  scope: OperationScope,
  record: OutboxRecord,
) => Promise<boolean>;

export interface OutboxDiagnosticsSnapshot {
  readonly oldestPendingAgeMilliseconds: number;
  readonly deadLetterCount: number;
  readonly oldestReconciliationAgeMilliseconds: number;
  readonly oldestUnresolvedFinancialAgeMilliseconds?: Readonly<{
    paymentDispatch: number;
    paymentCancellation: number;
    refundDispatch: number;
  }>;
}

export interface OutboxStore {
  append(input: OutboxAppendInput): Promise<OutboxRecord>;
  claim(input: OutboxClaimInput): Promise<readonly OutboxClaimedRecord[]>;
  /** Claim and report transitions from the same operation. */
  claimWithResult?(input: OutboxClaimInput): Promise<OutboxClaimResult>;
  startAttempt?(claim: OutboxClaimedRecord, deadlineAt: number): Promise<OutboxClaimedRecord | null>;
  complete(input: OutboxLeaseIdentity): Promise<OutboxRecord>;
  retry(input: OutboxRetryInput): Promise<OutboxRecord>;
  replayDeadLetter(
    scope: OperationScope,
    eventId: string,
    authorize: OutboxReplayAuthorizer,
  ): Promise<OutboxRecord>;
  listAttempts(eventId: string): Promise<readonly OutboxAttempt[]>;
  readDiagnostics?(signal: AbortSignal): Promise<OutboxDiagnosticsSnapshot>;
}

export interface OutboxAdministrationStore {
  listDeadLetters(
    scope: OperationScope,
    query: PublicCursorQuery,
  ): Promise<PublicPage<OutboxRecord>>;
  findDeadLetter(
    scope: OperationScope,
    eventId: string,
  ): Promise<OutboxRecord | null>;
  replayDeadLetter(
    scope: OperationScope,
    eventId: string,
    authorize: OutboxReplayAuthorizer,
  ): Promise<OutboxRecord>;
  listAttempts(eventId: string): Promise<readonly OutboxAttempt[]>;
}

export function rejectOutboxSensitivePayload(value: JsonCompatibleValue): void {
  rejectSensitiveJsonKeys(value, "Outbox payload");
  rejectOutboxSpecificSensitiveKeys(value);
}

const OUTBOX_SENSITIVE_KEY_CONCEPTS = [
  "authorization",
  "apikey",
  "privatekey",
  "signingkey",
  "smtpcredential",
  "paymentcredential",
  "rendered",
] as const;

const OUTBOX_RENDERED_CONTENT_KEYS = new Set([
  "body",
  "message",
  "html",
  "text",
  "htmlbody",
  "textbody",
  "messagebody",
]);

function normalizedDenseKey(key: string) {
  return key
    .normalize("NFKC")
    .normalize("NFKD")
    .replaceAll(/\p{M}+/gu, "")
    .replaceAll(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

function rejectOutboxSpecificSensitiveKeys(value: JsonCompatibleValue): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach(rejectOutboxSpecificSensitiveKeys);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    const denseKey = normalizedDenseKey(key);
    if (
      OUTBOX_RENDERED_CONTENT_KEYS.has(denseKey)
      || OUTBOX_SENSITIVE_KEY_CONCEPTS.some((concept) => denseKey.includes(concept))
    ) {
      throw new TypeError("Outbox payload contains a sensitive key.");
    }
    rejectOutboxSpecificSensitiveKeys(entry);
  }
}
