import { createHash } from "node:crypto";

import type { ReserbaseRequestContext } from "@reserbase/core";

export interface RateLimitConsumeInput {
  readonly bucketKey: string;
  readonly limit: number;
  readonly windowSeconds: number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAt: string;
}

export interface RateLimitStore {
  consume(input: RateLimitConsumeInput): Promise<RateLimitResult>;
}

export interface RateLimitConfig {
  readonly limit?: number;
  readonly windowSeconds?: number;
  readonly store?: RateLimitStore;
  /** The store and key must be usable before authentication or database initialization. */
  readonly admission?: Readonly<{
    limit?: number;
    windowSeconds?: number;
    store?: RateLimitStore;
    key?: (request: Request) => string | Promise<string>;
  }>;
  readonly key?: (
    request: Request,
    context: ReserbaseRequestContext,
  ) => string | Promise<string>;
}

export interface ResolvedRateLimitConfig {
  readonly limit: number;
  readonly windowSeconds: number;
  readonly store?: RateLimitStore;
  readonly admission?: Readonly<{
    limit: number;
    windowSeconds: number;
    store: RateLimitStore;
    key: (request: Request) => string | Promise<string>;
  }>;
  readonly key: (
    request: Request,
    context: ReserbaseRequestContext,
  ) => string | Promise<string>;
}

function positiveInteger(value: unknown, fallback: number, maximum: number) {
  const resolved = value ?? fallback;
  if (
    !Number.isSafeInteger(resolved)
    || (resolved as number) < 1
    || (resolved as number) > maximum
  ) {
    throw new TypeError("Rate limit configuration is invalid.");
  }
  return resolved as number;
}

function defaultKey(_request: Request, context: ReserbaseRequestContext) {
  if (context.principal.kind === "principal") {
    return `${context.organizationId ?? "system"}:principal:${context.principal.principalId}`;
  }
  return context.organizationId === undefined
    ? "system:anonymous"
    : `organization:${context.organizationId}:anonymous`;
}

export function resolveRateLimitConfig(
  input: RateLimitConfig | undefined,
): ResolvedRateLimitConfig & Required<Pick<ResolvedRateLimitConfig, "admission">> {
  if (
    input !== undefined
    && (
      typeof input !== "object"
      || input === null
      || (input.store !== undefined && typeof input.store.consume !== "function")
      || (input.key !== undefined && typeof input.key !== "function")
    )
  ) {
    throw new TypeError("Rate limit configuration is invalid.");
  }
  const admission = input?.admission;
  if (admission !== undefined && (
    typeof admission !== "object"
    || admission === null
    || (admission.store !== undefined && typeof admission.store.consume !== "function")
    || (admission.key !== undefined && typeof admission.key !== "function")
  )) {
    throw new TypeError("REST admission limit configuration is invalid.");
  }
  return Object.freeze({
    limit: positiveInteger(input?.limit, 100, 1_000_000),
    windowSeconds: positiveInteger(input?.windowSeconds, 60, 86_400),
    ...(input?.store === undefined ? {} : { store: input.store }),
    admission: Object.freeze({
      limit: positiveInteger(admission?.limit, 1_000, 1_000_000),
      windowSeconds: positiveInteger(admission?.windowSeconds, 60, 86_400),
      store: admission?.store ?? createMemoryRateLimitStore(),
      key: admission?.key ?? (() => "rest"),
    }),
    key: input?.key ?? defaultKey,
  });
}

export function hashRateLimitKey(value: string) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError("Rate limit key must be a non-empty string.");
  }
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function createMemoryRateLimitStore(): RateLimitStore {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return Object.freeze<RateLimitStore>({
    async consume(input: RateLimitConsumeInput) {
      const now = Date.now();
      const current = buckets.get(input.bucketKey);
      const bucket = current === undefined || current.resetAt <= now
        ? { count: 0, resetAt: now + input.windowSeconds * 1_000 }
        : current;
      const allowed = bucket.count < input.limit;
      if (allowed) bucket.count += 1;
      buckets.set(input.bucketKey, bucket);
      return Object.freeze({
        allowed,
        limit: input.limit,
        remaining: Math.max(0, input.limit - bucket.count),
        resetAt: new Date(bucket.resetAt).toISOString(),
      });
    },
  });
}
