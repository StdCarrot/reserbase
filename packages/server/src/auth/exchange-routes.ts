import type { ReserbaseRequestContext } from "@reserbase/core";

import {
  hashRateLimitKey,
  type RateLimitStore,
} from "../http/rate-limit.js";

export interface CredentialExchangeRouteConfig {
  readonly path: string;
  readonly allowedOrigins?: readonly string[];
  exchange(input: Readonly<{
    apiCredential: string;
    organizationId: string;
  }>): Promise<Readonly<{
    accessToken: string;
    expiresIn: number;
    scope: string;
    tokenType: "Bearer";
  }>>;
}

export interface CredentialExchangeRoutes {
  handle(request: Request): Promise<Response | null>;
}

function canonicalPath(value: unknown) {
  if (
    typeof value !== "string"
    || !value.startsWith("/")
    || value === "/"
    || value.endsWith("/")
    || value.includes("//")
    || value.includes("\\")
    || value.includes("?")
    || value.includes("#")
  ) {
    throw new TypeError("Credential exchange path is invalid.");
  }
  return value;
}

function canonicalOrigins(values: readonly string[] | undefined) {
  if (!Array.isArray(values ?? [])) {
    throw new TypeError("Credential exchange CORS configuration is invalid.");
  }
  const origins = (values ?? []).map((value) => {
    if (typeof value !== "string") {
      throw new TypeError(
        "Credential exchange CORS configuration is invalid.",
      );
    }
    const url = new URL(value);
    if (
      url.origin !== value
      || (
        url.protocol !== "https:"
        && url.hostname !== "localhost"
        && url.hostname !== "127.0.0.1"
      )
    ) {
      throw new TypeError(
        "Credential exchange CORS configuration is invalid.",
      );
    }
    return value;
  });
  if (new Set(origins).size !== origins.length) {
    throw new TypeError("Credential exchange CORS configuration is invalid.");
  }
  return Object.freeze(origins);
}

function responseHeaders(origin: string | undefined) {
  const headers = new Headers({
    "cache-control": "no-store",
    pragma: "no-cache",
  });
  if (origin !== undefined) {
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", "Origin");
  }
  return headers;
}

function json(value: unknown, status: number, origin?: string) {
  const headers = responseHeaders(origin);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(value), { status, headers });
}

async function parseInput(request: Request) {
  if (
    !request.headers.get("content-type")
      ?.toLowerCase()
      .startsWith("application/json")
  ) {
    throw new TypeError("JSON is required.");
  }
  const contentLength = request.headers.get("content-length");
  if (
    contentLength !== null
    && (
      !/^[0-9]+$/u.test(contentLength)
      || Number(contentLength) > 2_048
    )
  ) {
    throw new TypeError("Credential exchange input is invalid.");
  }
  const body = await request.text();
  if (Buffer.byteLength(body, "utf8") > 2_048) {
    throw new TypeError("Credential exchange input is invalid.");
  }
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch (error) {
    throw new TypeError("Credential exchange input is invalid.", {
      cause: error,
    });
  }
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || Object.keys(value).length !== 2
    || !Object.hasOwn(value, "apiCredential")
    || !Object.hasOwn(value, "organizationId")
  ) {
    throw new TypeError("Credential exchange input is invalid.");
  }
  const input = value as Record<string, unknown>;
  if (
    typeof input.apiCredential !== "string"
    || typeof input.organizationId !== "string"
    || input.apiCredential.length > 128
    || input.organizationId.length === 0
    || input.organizationId.length > 64
  ) {
    throw new TypeError("Credential exchange input is invalid.");
  }
  return Object.freeze({
    apiCredential: input.apiCredential,
    organizationId: input.organizationId,
  });
}

export function createCredentialExchangeRoutes(input: Readonly<{
  config: CredentialExchangeRouteConfig;
  initializeDataSource: () => Promise<void>;
  rateLimit: Readonly<{
    key(
      request: Request,
      context: ReserbaseRequestContext,
    ): string | Promise<string>;
    limit: number;
    store: RateLimitStore;
    windowSeconds: number;
  }>;
  resolveRequestContext(
    request: Request,
  ): Promise<ReserbaseRequestContext>;
}>): CredentialExchangeRoutes {
  if (
    typeof input !== "object"
    || input === null
    || typeof input.config?.exchange !== "function"
    || typeof input.initializeDataSource !== "function"
    || typeof input.rateLimit?.key !== "function"
    || typeof input.rateLimit?.store?.consume !== "function"
    || typeof input.resolveRequestContext !== "function"
  ) {
    throw new TypeError("Credential exchange route configuration is invalid.");
  }
  const path = canonicalPath(input.config.path);
  const allowedOrigins = canonicalOrigins(input.config.allowedOrigins);

  return Object.freeze({
    async handle(request: Request) {
      const url = new URL(request.url);
      if (url.pathname !== path) return null;
      const requestOrigin = request.headers.get("origin");
      const origin = requestOrigin === null || requestOrigin === url.origin
        ? requestOrigin ?? undefined
        : allowedOrigins.includes(requestOrigin)
          ? requestOrigin
          : null;
      if (origin === null) {
        return json({
          error: "access_denied",
          error_description: "The request origin is not allowed.",
        }, 403);
      }
      if (request.method === "OPTIONS") {
        const headers = responseHeaders(origin);
        headers.set("allow", "POST, OPTIONS");
        headers.set("access-control-allow-headers", "content-type");
        headers.set("access-control-allow-methods", "POST, OPTIONS");
        return new Response(null, { status: 204, headers });
      }
      if (request.method !== "POST") {
        const headers = responseHeaders(origin);
        headers.set("allow", "POST, OPTIONS");
        return new Response(JSON.stringify({
          error: "invalid_request",
          error_description: "The HTTP method is not supported.",
        }), { status: 405, headers });
      }

      await input.initializeDataSource();
      const context = await input.resolveRequestContext(request);
      const limited = await input.rateLimit.store.consume({
        bucketKey: hashRateLimitKey(
          `credential-exchange:${await input.rateLimit.key(
            request,
            context,
          )}`,
        ),
        limit: input.rateLimit.limit,
        windowSeconds: input.rateLimit.windowSeconds,
      });
      if (!limited.allowed) {
        const response = json({
          error: "slow_down",
          error_description: "The credential exchange rate limit was exceeded.",
        }, 429, origin);
        response.headers.set("retry-after", String(Math.max(
          1,
          Math.ceil(
            (new Date(limited.resetAt).getTime() - Date.now()) / 1_000,
          ),
        )));
        return response;
      }
      try {
        const result = await input.config.exchange(await parseInput(request));
        const response = json({
          access_token: result.accessToken,
          expires_in: result.expiresIn,
          scope: result.scope,
          token_type: result.tokenType,
        }, 200, origin);
        response.headers.set("x-ratelimit-limit", String(limited.limit));
        response.headers.set(
          "x-ratelimit-remaining",
          String(limited.remaining),
        );
        response.headers.set("x-ratelimit-reset", limited.resetAt);
        return response;
      } catch {
        return json({
          error: "invalid_grant",
          error_description: "The API credential is invalid.",
        }, 401, origin);
      }
    },
  });
}
