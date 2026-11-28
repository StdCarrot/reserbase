import { randomUUID } from "node:crypto";
import {
  acceptsBrowserMutation,
  BROWSER_SESSION_COOKIE_NAMES,
  hasBrowserSessionCookie,
  hasExplicitBearer,
  readRequestCookies,
  REST_CSRF_COOKIE_NAME,
  REST_CSRF_HEADER_NAME,
} from "@reserbase/core";

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/;
const COOKIE_NAME = /^(?:__Host-|__Secure-)?[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

export interface NextRequestContextConfig {
  readonly sessionCookieName?: string;
  readonly csrfCookieName?: string;
  readonly csrfHeaderName?: string;
  readonly organizationCookieName?: string;
}

export interface ResolvedNextRequestContextConfig {
  readonly sessionCookieName: string;
  readonly csrfCookieName: string;
  readonly csrfHeaderName: string;
  readonly organizationCookieName: string;
}

export interface PreparedNextRequest {
  readonly request: Request;
  readonly requestId: string;
  readonly organizationId?: string;
  readonly authentication: "anonymous" | "bearer" | "cookie";
}

export class NextRequestBoundaryError extends Error {
  readonly code: string;
  readonly requestId: string;
  readonly status: number;

  constructor(code: string, message: string, requestId: string, status: number) {
    super(message);
    this.name = "NextRequestBoundaryError";
    this.code = code;
    this.requestId = requestId;
    this.status = status;
  }
}

function cookieName(value: unknown, fallback: string) {
  const resolved = value ?? fallback;
  if (typeof resolved !== "string" || !COOKIE_NAME.test(resolved)) {
    throw new TypeError("Next.js request-context configuration is invalid.");
  }
  return resolved;
}

export function resolveNextRequestContextConfig(
  input: NextRequestContextConfig | undefined,
): ResolvedNextRequestContextConfig {
  if (input !== undefined && (typeof input !== "object" || input === null)) {
    throw new TypeError("Next.js request-context configuration is invalid.");
  }
  return Object.freeze({
    sessionCookieName: cookieName(
      input?.sessionCookieName,
      BROWSER_SESSION_COOKIE_NAMES[1],
    ),
    csrfCookieName: cookieName(input?.csrfCookieName, REST_CSRF_COOKIE_NAME),
    csrfHeaderName: cookieName(input?.csrfHeaderName, REST_CSRF_HEADER_NAME),
    organizationCookieName: cookieName(
      input?.organizationCookieName,
      "reserbase.organization",
    ),
  });
}

function requestId(request: Request) {
  const supplied = request.headers.get("x-request-id");
  return supplied !== null && REQUEST_ID.test(supplied)
    ? supplied
    : randomUUID();
}

function organizationId(value: string | undefined) {
  if (
    value === undefined
    || value.length === 0
    || value.length > 255
    || /[\u0000-\u0020,;]/.test(value)
  ) {
    return undefined;
  }
  return value;
}

function cloneRouteRequest(request: Request, headers: Headers) {
  const hasBody = request.method !== "GET"
    && request.method !== "HEAD"
    && request.body !== null;
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    signal: request.signal,
    ...(hasBody ? { body: request.body, duplex: "half" as const } : {}),
  };

  // Next.js can bundle its Request implementation into a different private
  // field realm. Passing that object back to the host Request constructor
  // breaks its private-field brand check, so copy only standard request data.
  return new Request(request.url, init);
}

export function prepareNextRequest(
  request: Request,
  config: ResolvedNextRequestContextConfig,
): PreparedNextRequest {
  if (!(request instanceof Request)) {
    throw new TypeError("Next.js route handler requires a standard Request.");
  }
  const identifier = requestId(request);
  const values = readRequestCookies(request);
  const authenticationKind = hasExplicitBearer(request.headers.get("authorization"))
    ? "bearer"
    : hasBrowserSessionCookie(values, config.sessionCookieName) ? "cookie" : "anonymous";
  const headers = new Headers(request.headers);
  headers.set("x-request-id", identifier);
  const selectedOrganization = organizationId(
    headers.get("x-organization-id")
      ?? values.get(config.organizationCookieName),
  );
  if (selectedOrganization !== undefined) {
    headers.set("x-organization-id", selectedOrganization);
  }
  const prepared = cloneRouteRequest(request, headers);
  if (!acceptsBrowserMutation(prepared, config)) {
    throw new NextRequestBoundaryError(
      "CSRF_VALIDATION_FAILED",
      "The cookie-authenticated mutation failed origin or CSRF validation.",
      identifier,
      403,
    );
  }
  return Object.freeze({
    request: prepared,
    requestId: identifier,
    ...(selectedOrganization === undefined
      ? {}
      : { organizationId: selectedOrganization }),
    authentication: authenticationKind,
  });
}
