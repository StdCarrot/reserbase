export const BROWSER_SESSION_COOKIE_NAMES = Object.freeze([
  "__Host-reserbase_session",
  "__Host-reserbase.session",
  "reserbase_session",
] as const);

export const REST_CSRF_COOKIE_NAME = "__Host-reserbase.csrf";
export const REST_CSRF_HEADER_NAME = "x-csrf-token";

export interface BrowserMutationPolicy {
  readonly sessionCookieName?: string;
  readonly csrfCookieName: string;
  readonly csrfHeaderName: string;
}

const defaultMutationPolicy: BrowserMutationPolicy = Object.freeze({
  csrfCookieName: REST_CSRF_COOKIE_NAME,
  csrfHeaderName: REST_CSRF_HEADER_NAME,
});
const requestMutationPolicies = new WeakMap<Request, BrowserMutationPolicy>();
const mutationMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function readRequestCookies(request: Request): ReadonlyMap<string, string> {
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

export function hasBrowserSessionCookie(
  cookies: ReadonlyMap<string, string>,
  customName?: string,
): boolean {
  return BROWSER_SESSION_COOKIE_NAMES.some((name) => cookies.has(name))
    || (customName !== undefined && cookies.has(customName));
}

export function hasExplicitBearer(authorization: string | null): authorization is string {
  return authorization !== null && /^Bearer(?:[ \t,]|$)/iu.test(authorization);
}

export function acceptsBrowserMutation(
  request: Request,
  hostPolicy?: BrowserMutationPolicy,
): boolean {
  if (!mutationMethods.has(request.method)) return true;
  const policy = hostPolicy ?? requestMutationPolicies.get(request) ?? defaultMutationPolicy;
  const cookies = readRequestCookies(request);
  if (hasBrowserSessionCookie(cookies, policy.sessionCookieName)) {
    const origin = request.headers.get("origin");
    const fetchSite = request.headers.get("sec-fetch-site");
    const proof = cookies.get(policy.csrfCookieName);
    if (
      origin !== new URL(request.url).origin
      || (fetchSite !== null && fetchSite !== "same-origin")
      || proof === undefined
      || proof.length === 0
      || request.headers.get(policy.csrfHeaderName) !== proof
    ) return false;
  }
  // A host may customize proof names. Carry that policy in-process and
  // validate the current request again at the REST boundary.
  if (hostPolicy !== undefined) {
    requestMutationPolicies.set(request, Object.freeze({ ...hostPolicy }));
  }
  return true;
}
