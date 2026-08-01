import { createHash, randomUUID } from "node:crypto";

import {
  StableError,
  createIdempotencyClaimInput,
  createStoredIdempotencyOutcome,
  requireTrustedOrganizationId,
  type IdempotencyClaim,
  type IdempotencyClaimInput,
  type IdempotencyStore,
  type JsonCompatibleValue,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
} from "@reserbase/core";

const DEFAULT_RETENTION_SECONDS = 86_400;

export interface IdempotencyService {
  claim(
    context: TrustedOrganizationContext,
    input: IdempotencyClaimInput,
  ): Promise<IdempotencyClaim>;
  complete(
    context: TrustedOrganizationContext,
    claimId: string,
    outcome: Readonly<{
      status: number;
      headers: Readonly<Record<string, string>>;
      body: unknown;
    }>,
  ): Promise<StoredIdempotencyOutcome>;
}

function requireAuthenticated(context: TrustedOrganizationContext): void {
  requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw new StableError(
      "AUTHENTICATED_PRINCIPAL_REQUIRED",
      "An authenticated principal is required.",
    );
  }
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
    async claim(context, suppliedInput) {
      requireAuthenticated(context);
      const input = createIdempotencyClaimInput(suppliedInput);
      const normalizedKey = input.key.normalize("NFC").trim();
      return store.claim(context, Object.freeze({
        claimId: randomUUID(),
        operation: input.operation,
        route: input.route,
        keyDigest: digest(normalizedKey),
        requestFingerprint: digest(canonicalJson(
          input.requestValue as JsonCompatibleValue,
        )),
        retentionSeconds,
      }));
    },

    async complete(context, claimId, suppliedOutcome) {
      requireAuthenticated(context);
      const outcome = createStoredIdempotencyOutcome(suppliedOutcome);
      return store.complete(context, Object.freeze({ claimId, outcome }));
    },
  });
}
