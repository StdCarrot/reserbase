import {
  createAuthInteractionViewData,
  requireAuthInteractionRenderer,
  safeRelativeReturnTo,
  type AuthInteractionRenderer,
  type AuthInteractionService,
  type AuthInteractionViewData,
  type OAuthInteractionDescription,
} from "@reserbase/auth";
import {
  BROWSER_SESSION_COOKIE_NAMES,
  readBoundedRequestBody,
  REST_CSRF_COOKIE_NAME,
  RequestBodyError,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import {
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

import {
  hashRateLimitKey,
  type RateLimitStore,
} from "../http/rate-limit.js";

const csrfCookieName = "__Host-reserbase_csrf";
const totpFactorProofCookieName = "__Host-reserbase_totp_proof";
const [sessionCookieName] = BROWSER_SESSION_COOKIE_NAMES;
const maximumBodyBytes = 16_384;

type InteractionKind = AuthInteractionViewData["kind"];

export interface OAuthInteractionCommands {
  describe(input: Readonly<{
    interactionId: string;
    request: Request;
  }>): Promise<OAuthInteractionDescription>;
  finish(input: Readonly<{
    approved: boolean;
    interactionId: string;
    principalId: string;
    request: Request;
  }>): Promise<Response>;
}

export interface AuthInteractionRouteConfig {
  readonly basePath: string;
  readonly publicOrigin: string;
  readonly renderer: AuthInteractionRenderer;
  readonly service: Omit<AuthInteractionService, "resolveInteractiveSession">
    & Partial<Pick<AuthInteractionService, "resolveInteractiveSession">>;
  readonly oauth?: OAuthInteractionCommands;
}

export interface AuthInteractionRoutes {
  handle(request: Request): Promise<Response | null>;
}

const paths = Object.freeze({
  "sign-in": "SIGN_IN",
  "password-reset": "PASSWORD_RESET",
  totp: "TOTP_ENROLLMENT",
  recovery: "RECOVERY",
  consent: "OAUTH_CONSENT",
} as const satisfies Readonly<Record<string, InteractionKind>>);

function canonicalBasePath(value: string) {
  if (
    typeof value !== "string"
    || !value.startsWith("/")
    || value === "/"
    || value.endsWith("/")
    || value.includes("//")
    || value.includes("\\")
  ) {
    throw new TypeError("Authentication interaction path is invalid.");
  }
  return value;
}

function canonicalOrigin(value: string) {
  const origin = new URL(value);
  if (
    origin.origin !== value
    || (
      origin.protocol !== "https:"
      && origin.hostname !== "localhost"
      && origin.hostname !== "127.0.0.1"
    )
  ) {
    throw new TypeError("Authentication interaction origin is invalid.");
  }
  return value;
}

function cookie(request: Request, name: string) {
  for (const entry of (request.headers.get("cookie") ?? "").split(";")) {
    const [candidate, ...parts] = entry.trim().split("=");
    if (candidate === name) return parts.join("=");
  }
  return undefined;
}

function secureHeaders(headers = new Headers()) {
  headers.set("cache-control", "no-store, max-age=0");
  headers.set("pragma", "no-cache");
  headers.set(
    "content-security-policy",
    "default-src 'self'; base-uri 'none'; form-action 'self'; "
      + "frame-ancestors 'none'; object-src 'none'",
  );
  headers.set("referrer-policy", "same-origin");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  return headers;
}

function withSecurity(response: Response) {
  secureHeaders(response.headers);
  return response;
}

function csrfCookie(token: string) {
  return `${csrfCookieName}=${token}; Path=/; Max-Age=600; `
    + "Secure; HttpOnly; SameSite=Lax";
}

function clearSessionCookies() {
  return [
    `${sessionCookieName}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`,
    restCsrfCookie("", 0),
    totpFactorProofCookie("", 0),
  ];
}

function restCsrfCookie(token: string, maximumAge: number) {
  return `${REST_CSRF_COOKIE_NAME}=${token}; Path=/; Max-Age=${maximumAge}; Secure; SameSite=Lax`;
}

function totpFactorProofCookie(token: string, maximumAge: number) {
  return `${totpFactorProofCookieName}=${token}; Path=/; Max-Age=${maximumAge}; Secure; HttpOnly; SameSite=Lax`;
}

function sessionCookies(token: string, expiresAt: string, factorProof?: string) {
  const expires = new Date(expiresAt);
  if (Number.isNaN(expires.getTime())) {
    throw new TypeError("Authentication session expiry is invalid.");
  }
  const maximumAge = Math.max(
    0,
    Math.floor((expires.getTime() - Date.now()) / 1_000),
  );
  return [
    `${sessionCookieName}=${token}; Path=/; Max-Age=${maximumAge}; Secure; HttpOnly; SameSite=Lax`,
    restCsrfCookie(freshCsrf(), maximumAge),
    ...(factorProof === undefined ? [] : [totpFactorProofCookie(factorProof, Math.min(maximumAge, 300))]),
  ];
}

function freshCsrf() {
  return randomBytes(32).toString("base64url");
}

function sameSecret(left: string | undefined, right: string | undefined) {
  if (left === undefined || right === undefined) return false;
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length
    && timingSafeEqual(leftBytes, rightBytes);
}

async function form(request: Request) {
  const contentType = request.headers.get("content-type")?.toLowerCase();
  if (!contentType?.startsWith("application/x-www-form-urlencoded")) {
    throw new TypeError("Authentication form encoding is invalid.");
  }
  const body = new TextDecoder().decode(
    await readBoundedRequestBody(request, maximumBodyBytes),
  );
  return new URLSearchParams(body);
}

function value(
  values: URLSearchParams,
  name: string,
  maximum = 255,
) {
  const entries = values.getAll(name);
  if (
    entries.length !== 1
    || entries[0] === undefined
    || entries[0].length === 0
    || Array.from(entries[0]).length > maximum
  ) {
    throw new TypeError(`Authentication form field ${name} is invalid.`);
  }
  return entries[0];
}

function optionalValue(
  values: URLSearchParams,
  name: string,
  maximum = 255,
) {
  const entries = values.getAll(name);
  if (entries.length === 0) return undefined;
  if (entries.length === 1 && entries[0] === "") return undefined;
  return value(values, name, maximum);
}

function routeKind(pathname: string, basePath: string) {
  if (!pathname.startsWith(`${basePath}/`)) return undefined;
  const segment = pathname.slice(basePath.length + 1);
  return paths[segment as keyof typeof paths];
}

function authenticatedPrincipal(context: ReserbaseRequestContext) {
  return context.principal.kind === "principal"
    ? context.principal.principalId
    : undefined;
}

function redirect(location: string, cookies: readonly string[] = []) {
  const headers = secureHeaders(new Headers({ location }));
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(null, { status: 303, headers });
}

export function createAuthInteractionRoutes(input: Readonly<{
  config: AuthInteractionRouteConfig;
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
}>): AuthInteractionRoutes {
  if (
    typeof input !== "object"
    || input === null
    || typeof input.config?.service?.view !== "function"
    || typeof input.config?.service?.signIn !== "function"
    || typeof input.config?.service?.resetPassword !== "function"
    || typeof input.config?.service?.beginTotp !== "function"
    || typeof input.config?.service?.confirmTotp !== "function"
    || typeof input.config?.service?.recover !== "function"
    || typeof input.initializeDataSource !== "function"
    || typeof input.resolveRequestContext !== "function"
    || typeof input.rateLimit?.key !== "function"
    || typeof input.rateLimit?.store?.consume !== "function"
  ) {
    throw new TypeError("Authentication interaction routes are invalid.");
  }
  const basePath = canonicalBasePath(input.config.basePath);
  const publicOrigin = canonicalOrigin(input.config.publicOrigin);
  const renderer = requireAuthInteractionRenderer(input.config.renderer);

  async function render(
    kind: InteractionKind,
    request: Request,
    extra: Partial<Parameters<AuthInteractionService["view"]>[0]> = {},
  ) {
    const csrfToken = freshCsrf();
    const view = input.config.service.view({
      csrfToken,
      kind,
      returnTo: new URL(request.url).searchParams.get("returnTo") ?? undefined,
      ...extra,
    });
    const response = withSecurity(await renderer.render(view));
    response.headers.append("set-cookie", csrfCookie(csrfToken));
    return response;
  }

  return Object.freeze({
    async handle(request: Request) {
      const url = new URL(request.url);
      const kind = routeKind(url.pathname, basePath);
      if (kind === undefined) return null;
      if (request.method !== "GET" && request.method !== "POST") {
        return new Response(null, {
          status: 405,
          headers: secureHeaders(new Headers({ allow: "GET, POST" })),
        });
      }
      await input.initializeDataSource();
      const context = await input.resolveRequestContext(request);
      const limited = await input.rateLimit.store.consume({
        bucketKey: hashRateLimitKey(
          `auth-interaction:${url.pathname}:`
            + await input.rateLimit.key(request, context),
        ),
        limit: input.rateLimit.limit,
        windowSeconds: input.rateLimit.windowSeconds,
      });
      if (!limited.allowed) {
        const headers = secureHeaders();
        headers.set("retry-after", "60");
        return Response.json({
          code: "RATE_LIMITED",
          requestId: context.requestId,
        }, { status: 429, headers });
      }

      if (request.method === "GET") {
        if (kind === "OAUTH_CONSENT") {
          const interactionId = url.searchParams.get("interaction");
          if (interactionId === null || input.config.oauth === undefined) {
            return new Response(null, {
              status: 400,
              headers: secureHeaders(),
            });
          }
          let description: OAuthInteractionDescription;
          try {
            description = await input.config.oauth.describe({
              interactionId,
              request,
            });
          } catch {
            return new Response(null, {
              status: 400,
              headers: secureHeaders(),
            });
          }
          return render(description.kind, request, {
            interactionId: description.interactionId,
            ...("oauth" in description
              ? { oauth: description.oauth }
              : {}),
          });
        }
        return render(kind, request);
      }

      if (request.headers.get("origin") !== publicOrigin) {
        return new Response(null, {
          status: 403,
          headers: secureHeaders(),
        });
      }
      let values: URLSearchParams;
      try {
        values = await form(request);
      } catch (error) {
        return new Response(null, {
          status: error instanceof RequestBodyError ? error.status : 400,
          headers: secureHeaders(),
        });
      }
      let submittedCsrf: string | undefined;
      let returnTo: string;
      try {
        submittedCsrf = optionalValue(values, "csrfToken");
        returnTo = safeRelativeReturnTo(
          optionalValue(values, "returnTo", 2_048),
        );
      } catch {
        return new Response(null, {
          status: 400,
          headers: secureHeaders(),
        });
      }
      if (!sameSecret(cookie(request, csrfCookieName), submittedCsrf)) {
        return new Response(null, {
          status: 403,
          headers: secureHeaders(),
        });
      }
      const principalId = authenticatedPrincipal(context);
      const rateLimitKey = `interaction:${url.pathname}:`
        + await input.rateLimit.key(request, context);
      const requestId = randomUUID();
      let interactionId: string | undefined;

      try {
        interactionId = optionalValue(values, "interaction", 64);
        if (kind === "SIGN_IN") {
          const verificationCode = optionalValue(values, "verificationCode", 23);
          const session = await input.config.service.signIn({
            ...(verificationCode === undefined ? {} : { verificationCode }),
            organizationId: optionalValue(values, "organizationId", 64),
            password: value(values, "password", 1_024),
            principalId: value(values, "principalId", 64),
            rateLimitKey,
            requestId,
          });
          if (session === undefined) {
            return render(kind, request, {
              errorCode: "INVALID_CREDENTIALS",
              ...(interactionId === undefined ? {} : { interactionId }),
              returnTo,
            });
          }
          if (session.enrollmentRequired) {
            return redirect(`${basePath}/totp`, sessionCookies(session.token, session.expiresAt));
          }
          if (
            interactionId !== undefined
            && input.config.oauth !== undefined
          ) {
            const response = await input.config.oauth.finish({
              approved: true,
              interactionId,
              principalId: value(values, "principalId", 64),
              request,
            });
            for (const cookie of sessionCookies(session.token, session.expiresAt, session.factorProof)) {
              response.headers.append("set-cookie", cookie);
            }
            return withSecurity(response);
          }
          return redirect(returnTo, sessionCookies(session.token, session.expiresAt, session.factorProof));
        }

        if (kind === "RECOVERY") {
          const session = await input.config.service.recover({
            code: value(values, "code", 128),
            organizationId: optionalValue(values, "organizationId", 64),
            principalId: value(values, "principalId", 64),
            rateLimitKey,
            requestId,
          });
          return session === undefined
            ? render(kind, request, {
                errorCode: "INVALID_RECOVERY_CODE",
                returnTo,
              })
            : redirect(`${basePath}/password-reset`, sessionCookies(session.token, session.expiresAt));
        }

        const token = cookie(request, sessionCookieName);
        const session = token === undefined || request.headers.has("authorization")
          ? undefined
          : await input.config.service.resolveInteractiveSession?.({ kind, token });
        const enrollmentOnly = session !== undefined && "enrollmentOnly" in session && session.enrollmentOnly === true;
        if (
          session === undefined
          || (!enrollmentOnly && session.source !== "RECOVERY" && (
            session.principalId !== principalId
            || session.sessionId !== context.sessionId
            || session.organizationId !== context.organizationId
          ))
          || (enrollmentOnly && kind !== "TOTP_ENROLLMENT")
          || (session.source === "RECOVERY" && kind !== "PASSWORD_RESET")
          || (session.source === "EXTERNAL" && kind !== "OAUTH_CONSENT")
          || session.source === "SERVICE"
        ) {
          return redirect(
            `${basePath}/sign-in?returnTo=${encodeURIComponent(url.pathname)}`,
          );
        }
        if (kind === "PASSWORD_RESET"
          && (session.source === "PASSWORD" || session.source === "RECOVERY")) {
          await input.config.service.resetPassword({
            authenticatedPrincipalId: session.principalId,
            password: value(values, "password", 1_024),
            interactiveSession: { sessionId: session.sessionId, source: session.source },
            requestId,
          });
          return redirect(`${basePath}/sign-in`, clearSessionCookies());
        }
        if (kind === "TOTP_ENROLLMENT") {
          const intent = value(values, "intent", 16);
          if (intent !== "begin" && intent !== "confirm") {
            return new Response(null, {
              status: 400,
              headers: secureHeaders(),
            });
          }
          if (intent === "begin") {
            const accountProof = optionalValue(values, "accountProof", 23);
            const factorProof = cookie(request, totpFactorProofCookieName);
            const enrollment = await input.config.service.beginTotp({
              accountLabel: session.principalId,
              ...(accountProof === undefined ? {} : { accountProof }),
              ...(factorProof === undefined ? {} : { factorProof }),
              authenticatedPrincipalId: session.principalId,
              issuer: new URL(publicOrigin).hostname,
              sessionId: session.sessionId,
            });
            if (enrollment === undefined) {
              return render(kind, request, { errorCode: "AUTHENTICATOR_PROOF_REQUIRED", returnTo });
            }
            return render(kind, request, { enrollment, returnTo });
          }
          const challenge = optionalValue(values, "challenge", 2_048);
          const recoveryCodes = await input.config.service.confirmTotp({
            authenticatedPrincipalId: session.principalId,
            ...(challenge === undefined ? {} : { challenge }),
            code: value(values, "code", 16),
            enrollmentOnly,
            requestId,
            sessionId: session.sessionId,
          });
          return recoveryCodes === undefined
            ? render(kind, request, {
                errorCode: "INVALID_TOTP",
                returnTo,
              })
            : render(kind, request, { recoveryCodes, returnTo });
        }
        if (kind === "OAUTH_CONSENT" && input.config.oauth !== undefined) {
          const decision = value(values, "decision", 16);
          if (decision !== "approve" && decision !== "deny") {
            return new Response(null, {
              status: 400,
              headers: secureHeaders(),
            });
          }
          return withSecurity(await input.config.oauth.finish({
            approved: decision === "approve",
            interactionId: value(values, "interaction", 64),
            principalId: session.principalId,
            request,
          }));
        }
      } catch {
        if (
          kind === "OAUTH_CONSENT"
          || (
            kind === "SIGN_IN"
            && interactionId !== undefined
            && input.config.oauth !== undefined
          )
        ) {
          return new Response(null, {
            status: 400,
            headers: secureHeaders(),
          });
        }
        return render(kind, request, {
          errorCode: "INTERACTION_FAILED",
          ...(interactionId === undefined ? {} : { interactionId }),
          returnTo,
        });
      }
      return new Response(null, { status: 400, headers: secureHeaders() });
    },
  });
}
