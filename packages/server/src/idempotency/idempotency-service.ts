import { createHash, randomUUID } from "node:crypto";

import {
  StableError,
  createIdempotencyClaimInput,
  createStoredIdempotencyFailure,
  createStoredIdempotencyOutcome,
  requireCreatedOperationScope,
  type ApplicationResultInput,
  type IdempotencyClaim,
  type IdempotencyClaimInput,
  type IdempotencyStore,
  type JsonCompatibleValue,
  type OperationScope,
  type StoredIdempotencyOutcome,
  type StoredIdempotencyFailure,
} from "@reserbase/core";

const DEFAULT_RETENTION_SECONDS = 86_400;

export interface IdempotencyService {
  claim(
    scope: OperationScope,
    input: IdempotencyClaimInput,
  ): Promise<IdempotencyClaim>;
  complete(
    scope: OperationScope,
    claimId: string,
    outcome: ApplicationResultInput,
  ): Promise<StoredIdempotencyOutcome>;
  fail(
    scope: OperationScope,
    claimId: string,
    error: StableError,
  ): Promise<StoredIdempotencyFailure>;
  abandon?(scope: OperationScope, claimId: string): Promise<void>;
}

function requireAuthenticated(scope: OperationScope): OperationScope {
  const operationScope = requireCreatedOperationScope(scope);
  if (operationScope.principal.kind !== "principal") {
    throw new StableError(
      "AUTHENTICATED_PRINCIPAL_REQUIRED",
      "An authenticated principal is required.",
    );
  }
  return operationScope;
}

function canonicalJson(value: JsonCompatibleValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as { readonly [key: string]: JsonCompatibleValue };
  return `{${Object.keys(record).sort().map((key) => (
    `${JSON.stringify(key)}:${canonicalJson(record[key]!)}`
  )).join(",")}}`;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function requestFingerprints(value: JsonCompatibleValue, key: string) {
  const fingerprint = (request: JsonCompatibleValue) => digest(canonicalJson(request));
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { requestFingerprint: fingerprint(value) };
  }
  const { idempotencyKey, ...request } = value as Readonly<Record<string, JsonCompatibleValue>>;
  const canonicalKey = key.normalize("NFC").trim();
  if (typeof idempotencyKey !== "string" || idempotencyKey.normalize("NFC").trim() !== canonicalKey) {
    return { requestFingerprint: fingerprint(value) };
  }
  const legacyKeys = new Set([
    idempotencyKey,
    canonicalKey,
    canonicalKey.normalize("NFD"),
  ]);
  return {
    requestFingerprint: fingerprint(request),
    legacyRequestFingerprints: Object.freeze([...legacyKeys].map((legacyKey) => (
      fingerprint({ ...request, idempotencyKey: legacyKey })
    ))),
  };
}

export function createIdempotencyService(
  config: Readonly<{
    store: IdempotencyStore;
    retentionSeconds?: number;
  }>,
): IdempotencyService {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.store !== "object"
    || config.store === null
    || typeof config.store.claim !== "function"
    || typeof config.store.complete !== "function"
    || typeof config.store.fail !== "function"
  ) {
    throw new TypeError("Idempotency service configuration is invalid.");
  }
  const retentionSeconds = config.retentionSeconds ?? DEFAULT_RETENTION_SECONDS;
  if (
    !Number.isSafeInteger(retentionSeconds)
    || retentionSeconds < 1
    || retentionSeconds > DEFAULT_RETENTION_SECONDS
  ) {
    throw new TypeError("Idempotency retention must be 1 through 86400 seconds.");
  }
  const store = config.store;

  return Object.freeze<IdempotencyService>({
    ...(store.abandon === undefined ? {} : {
      abandon(scope: OperationScope, claimId: string) {
        return store.abandon!(requireAuthenticated(scope), claimId);
      },
    }),
    async claim(scope, suppliedInput) {
      const operationScope = requireAuthenticated(scope);
      const input = createIdempotencyClaimInput(suppliedInput);
      const normalizedKey = input.key.normalize("NFC").trim();
      return store.claim(operationScope, Object.freeze({
        claimId: randomUUID(),
        operationId: input.operationId,
        keyDigest: digest(normalizedKey),
        ...requestFingerprints(input.requestValue as JsonCompatibleValue, input.key),
        retentionSeconds,
      }));
    },

    async complete(scope, claimId, suppliedOutcome) {
      const operationScope = requireAuthenticated(scope);
      const outcome = createStoredIdempotencyOutcome(suppliedOutcome);
      return store.complete(operationScope, Object.freeze({ claimId, outcome }));
    },

    async fail(scope, claimId, error) {
      const operationScope = requireAuthenticated(scope);
      if (!(error instanceof StableError)) {
        throw new TypeError("Idempotency failure must be a stable error.");
      }
      const failure = createStoredIdempotencyFailure({
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      });
      return store.fail(operationScope, Object.freeze({ claimId, failure }));
    },
  });
}
