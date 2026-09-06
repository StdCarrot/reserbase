import { randomUUID } from "node:crypto";

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,254}$/;
const COOKIE_NAME = /^(?:__Host-|__Secure-)?[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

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
      "__Host-reserbase.session",
    ),
    csrfCookieName: cookieName(input?.csrfCookieName, "__Host-reserbase.csrf"),
    csrfHeaderName: cookieName(input?.csrfHeaderName, "x-csrf-token"),
    organizationCookieName: cookieName(
      input?.organizationCookieName,
      "reserbase.organization",
    ),
  });
}

function cookies(request: Request) {
  const result = new Map<string, string>();
  for (const entry of (request.headers.get("cookie") ?? "").split(";")) {
    const separator = entry.indexOf("=");
    if (separator < 1) continue;
    const name = entry.slice(0, separator).trim();
    const value = entry.slice(separator + 1).trim();
    if (!result.has(name)) result.set(name, value);
  }
  return result;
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

function authentication(request: Request, values: ReadonlyMap<string, string>, config: ResolvedNextRequestContextConfig) {
  const authorization = request.headers.get("authorization");
  if (authorization?.startsWith("Bearer ")) return "bearer" as const;
  if (values.has(config.sessionCookieName)) return "cookie" as const;
  return "anonymous" as const;
}

function requireCookieMutationProof(
  request: Request,
  values: ReadonlyMap<string, string>,
  config: ResolvedNextRequestContextConfig,
  identifier: string,
) {
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  const csrfCookie = values.get(config.csrfCookieName);
  const csrfHeader = request.headers.get(config.csrfHeaderName);
  if (
    origin !== new URL(request.url).origin
    || (fetchSite !== null && fetchSite !== "same-origin")
    || csrfCookie === undefined
    || csrfCookie.length === 0
    || csrfHeader !== csrfCookie
  ) {
    throw new NextRequestBoundaryError(
      "CSRF_VALIDATION_FAILED",
      "The cookie-authenticated mutation failed origin or CSRF validation.",
      identifier,
      403,
    );
  }
}

function cloneRouteRequest(request: Request, headers: Headers) {
  const hasBody = request.method !== "GET"
    && request.method !== "HEAD"
    && request.body !== null;
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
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
  const values = cookies(request);
  const authenticationKind = authentication(request, values, config);
  if (
    authenticationKind === "cookie"
    && MUTATION_METHODS.has(request.method)
  ) {
    requireCookieMutationProof(request, values, config, identifier);
  }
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
  return Object.freeze({
    request: prepared,
    requestId: identifier,
    ...(selectedOrganization === undefined
      ? {}
      : { organizationId: selectedOrganization }),
    authentication: authenticationKind,
  });
}
