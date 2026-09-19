export interface AuthProtocolRouteConfig {
  readonly issuerPath: string;
  readonly allowedOrigins?: readonly string[];
  readonly handle: (request: Request) => Promise<Response>;
}

export interface AuthProtocolRoutes {
  handle(request: Request): Promise<Response | null>;
}

const AUTH_METHODS = Object.freeze([
  "GET",
  "POST",
  "HEAD",
  "OPTIONS",
]);

function canonicalPath(value: unknown) {
  if (
    typeof value !== "string"
    || !value.startsWith("/")
    || value.endsWith("/")
    || value.includes("//")
    || value.includes("\\")
    || value.includes("?")
    || value.includes("#")
  ) {
    throw new TypeError("OAuth issuer path is invalid.");
  }
  return value;
}

function canonicalOrigins(values: readonly string[] | undefined) {
  if (
    values !== undefined
    && (
      !Array.isArray(values)
      || values.some((value) => typeof value !== "string")
    )
  ) {
    throw new TypeError("OAuth CORS configuration is invalid.");
  }
  const origins = (values ?? []).map((value) => {
    const url = new URL(value);
    if (
      url.origin !== value
      || (
        url.protocol !== "https:"
        && url.hostname !== "localhost"
        && url.hostname !== "127.0.0.1"
      )
    ) {
      throw new TypeError("OAuth CORS configuration is invalid.");
    }
    return value;
  });
  if (new Set(origins).size !== origins.length) {
    throw new TypeError("OAuth CORS configuration is invalid.");
  }
  return Object.freeze(origins);
}

function isIssuerPath(pathname: string, issuerPath: string) {
  return pathname === issuerPath || pathname.startsWith(`${issuerPath}/`);
}

function appendVary(headers: Headers, value: string) {
  const values = new Set((headers.get("vary") ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean));
  values.add(value);
  headers.set("vary", [...values].join(", "));
}

export function createAuthProtocolRoutes(input: Readonly<{
  config: AuthProtocolRouteConfig;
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
}>): AuthProtocolRoutes {
  if (
    typeof input !== "object"
    || input === null
    || typeof input.config !== "object"
    || input.config === null
    || typeof input.config.handle !== "function"
    || typeof input.initializeDataSource !== "function"
    || typeof input.rateLimit?.key !== "function"
    || typeof input.rateLimit?.store?.consume !== "function"
    || typeof input.resolveRequestContext !== "function"
  ) {
    throw new TypeError("OAuth route configuration is invalid.");
  }
  const issuerPath = canonicalPath(input.config.issuerPath);
  const allowedOrigins = canonicalOrigins(input.config.allowedOrigins);

  return Object.freeze({
    async handle(request: Request) {
      const url = new URL(request.url);
      if (!isIssuerPath(url.pathname, issuerPath)) {
        return null;
      }
      const origin = request.headers.get("origin");
      const corsOrigin = origin === null || origin === url.origin
        ? origin ?? undefined
        : allowedOrigins.includes(origin)
          ? origin
          : null;
      if (corsOrigin === null) {
        return Response.json({
          error: "access_denied",
          error_description: "The request origin is not allowed.",
        }, {
          status: 403,
          headers: { "cache-control": "no-store", vary: "Origin" },
        });
      }
      if (request.method === "OPTIONS") {
        const headers = new Headers({
          allow: AUTH_METHODS.join(", "),
          "access-control-allow-headers":
            "authorization, content-type",
          "access-control-allow-methods": AUTH_METHODS.join(", "),
          "cache-control": "no-store",
        });
        if (corsOrigin !== undefined) {
          headers.set("access-control-allow-origin", corsOrigin);
          appendVary(headers, "Origin");
        }
        return new Response(null, { status: 204, headers });
      }
      if (!AUTH_METHODS.includes(request.method)) {
        return Response.json({
          error: "invalid_request",
          error_description: "The HTTP method is not supported.",
        }, {
          status: 405,
          headers: {
            allow: AUTH_METHODS.join(", "),
            "cache-control": "no-store",
          },
        });
      }

      await input.initializeDataSource();
      const context = await input.resolveRequestContext(request);
      const rateLimit = await input.rateLimit.store.consume({
        bucketKey: hashRateLimitKey(
          `oauth:${url.pathname}:`
            + await input.rateLimit.key(request, context),
        ),
        limit: input.rateLimit.limit,
        windowSeconds: input.rateLimit.windowSeconds,
      });
      if (!rateLimit.allowed) {
        return Response.json({
          error: "slow_down",
          error_description: "The protocol request rate limit was exceeded.",
        }, {
          status: 429,
          headers: {
            "cache-control": "no-store",
            "retry-after": String(Math.max(
              1,
              Math.ceil(
                (new Date(rateLimit.resetAt).getTime() - Date.now()) / 1_000,
              ),
            )),
            "x-ratelimit-limit": String(rateLimit.limit),
            "x-ratelimit-remaining": String(rateLimit.remaining),
            "x-ratelimit-reset": rateLimit.resetAt,
          },
        });
      }
      const response = await input.config.handle(request);
      response.headers.set("x-ratelimit-limit", String(rateLimit.limit));
      response.headers.set(
        "x-ratelimit-remaining",
        String(rateLimit.remaining),
      );
      response.headers.set("x-ratelimit-reset", rateLimit.resetAt);
      if (corsOrigin !== undefined) {
        response.headers.set("access-control-allow-origin", corsOrigin);
        appendVary(response.headers, "Origin");
      }
      return response;
    },
  });
}
import type {
  ReserbaseRequestContext,
} from "@reserbase/core";

import {
  hashRateLimitKey,
  type RateLimitStore,
} from "../http/rate-limit.js";
