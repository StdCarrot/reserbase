import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmRateLimitRepository,
} from "@reserbase/typeorm";
import type {
  AuthInteractionService,
  AuthInteractionViewData,
} from "@reserbase/auth";
import { createAuthAdapter } from "@reserbase/auth";
import { createHash, randomBytes } from "node:crypto";
import { DataSource } from "typeorm";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

import {
  createAuthInteractionRoutes,
  type OAuthInteractionCommands,
} from "../src/index.js";

const origin = "https://booking.example.test";
const basePath = "/api/reserbase/auth/interactions";

function interactionService() {
  return {
    view: vi.fn((
      input: Parameters<AuthInteractionService["view"]>[0],
    ): AuthInteractionViewData => ({
      action: `${basePath}/${input.kind === "SIGN_IN"
        ? "sign-in"
        : input.kind === "PASSWORD_RESET"
          ? "password-reset"
          : input.kind === "TOTP_ENROLLMENT"
            ? "totp"
            : input.kind === "RECOVERY"
              ? "recovery"
              : "consent"}`,
      csrfToken: input.csrfToken,
      externalProviders: [],
      kind: input.kind,
      returnTo: input.returnTo ?? "/",
      title: input.kind,
      ...(input.errorCode === undefined
        ? {}
        : { errorCode: input.errorCode }),
      ...(input.interactionId === undefined
        ? {}
        : { interactionId: input.interactionId }),
      ...(input.oauth === undefined ? {} : { oauth: input.oauth }),
    })),
    signIn: vi.fn(async () => ({
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      sessionId: "session-1",
      token: "session-token-marker",
    })),
    resolveInteractiveSession: vi.fn<AuthInteractionService["resolveInteractiveSession"]>(
      async () => ({
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        permissionVersion: 0,
        principalId: "principal-1",
        sessionId: "session-1",
        source: "PASSWORD",
      }),
    ),
    resetPassword: vi.fn(async () => {}),
    beginTotp: vi.fn(async () => ({
      secret: "totp-secret-marker",
      uri: "otpauth://totp/example",
    })),
    confirmTotp: vi.fn(async () => ["recovery-code-marker"]),
    recover: vi.fn<AuthInteractionService["recover"]>(async () => undefined),
  };
}

function renderer() {
  return {
    render: vi.fn((view: unknown) => Response.json(view)),
  };
}

function anonymousContext() {
  return Object.freeze({
    principal: Object.freeze({ kind: "anonymous" as const }),
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: "interaction-request",
  });
}

function principalContext() {
  return Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId: "principal-1",
    }),
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: "interaction-request",
    sessionId: "session-1",
  });
}

function csrfFrom(response: Response) {
  const header = response.headers.get("set-cookie");
  const match = /__Host-reserbase_csrf=([^;]+)/u.exec(header ?? "");
  if (match?.[1] === undefined) throw new Error("CSRF cookie was not set.");
  return match[1];
}

function formRequest(
  path: string,
  csrfToken: string,
  values: Readonly<Record<string, string>>,
  requestOrigin = origin,
  cookieToken = csrfToken,
  sessionToken?: string,
) {
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `__Host-reserbase_csrf=${cookieToken}`
        + (sessionToken === undefined ? "" : `; __Host-reserbase_session=${sessionToken}`),
      origin: requestOrigin,
    },
    body: new URLSearchParams({ csrfToken, ...values }),
  });
}

describe("authentication interaction routes", () => {
  let dataSource: DataSource;

  beforeEach(async () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({
        dialect: "sqlite",
        tablePrefix: "interaction_route_",
      }),
    );
    dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      ...configuration,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
  });

  afterEach(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  function routes(options: Readonly<{
    limit?: number;
    oauth?: OAuthInteractionCommands;
    resolvePrincipal?: boolean;
    service?: ReturnType<typeof interactionService>;
    viewRenderer?: ReturnType<typeof renderer>;
  }> = {}) {
    const service = options.service ?? interactionService();
    const viewRenderer = options.viewRenderer ?? renderer();
    return {
      routes: createAuthInteractionRoutes({
        config: {
          basePath,
          publicOrigin: origin,
          renderer: viewRenderer,
          service,
          ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
        },
        initializeDataSource: async () => {},
        rateLimit: {
          key: () => "shared-browser-client",
          limit: options.limit ?? 20,
          store: createTypeOrmRateLimitRepository(dataSource),
          windowSeconds: 60,
        },
        resolveRequestContext: async () => (
          options.resolvePrincipal === true
            ? principalContext()
            : anonymousContext()
        ),
      }),
      service,
      viewRenderer,
    };
  }

  test("renders bounded host-owned views with defensive headers and a same-site CSRF cookie", async () => {
    const customRenderer = renderer();
    const { routes: interactionRoutes } = routes({
      viewRenderer: customRenderer,
    });
    const response = await interactionRoutes.handle(new Request(
      `${origin}${basePath}/sign-in?returnTo=%2Fadmin%2Freserbase`,
    ));

    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toContain("no-store");
    expect(response?.headers.get("content-security-policy"))
      .toContain("frame-ancestors 'none'");
    expect(response?.headers.get("x-frame-options")).toBe("DENY");
    expect(response?.headers.get("referrer-policy")).toBe("same-origin");
    expect(response?.headers.get("set-cookie")).toMatch(
      /__Host-reserbase_csrf=[^;]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax/u,
    );
    expect(customRenderer.render).toHaveBeenCalledOnce();
    await expect(response?.json()).resolves.toMatchObject({
      action: `${basePath}/sign-in`,
      kind: "SIGN_IN",
      returnTo: "/admin/reserbase",
    });
  });

  test("rejects cross-site, forged, duplicated, and open-redirect form submissions", async () => {
    const service = interactionService();
    const { routes: interactionRoutes } = routes({ service });
    const getResponse = await interactionRoutes.handle(new Request(
      `${origin}${basePath}/sign-in`,
    ));
    const csrf = csrfFrom(getResponse!);
    const password = "password-value-that-must-not-be-reflected";

    const crossSite = await interactionRoutes.handle(formRequest(
      `${basePath}/sign-in`,
      csrf,
      { password, principalId: "principal-1" },
      "https://evil.example.test",
    ));
    expect(crossSite?.status).toBe(403);

    const forged = await interactionRoutes.handle(formRequest(
      `${basePath}/sign-in`,
      "forged-csrf",
      { password, principalId: "principal-1" },
      origin,
      csrf,
    ));
    expect(forged?.status).toBe(403);

    const duplicated = await interactionRoutes.handle(new Request(
      `${origin}${basePath}/sign-in`,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `__Host-reserbase_csrf=${csrf}`,
          origin,
        },
        body: `csrfToken=${csrf}&csrfToken=${csrf}`
          + `&principalId=principal-1&password=${password}`,
      },
    ));
    expect(duplicated?.status).toBe(400);

    const redirectAttack = await interactionRoutes.handle(formRequest(
      `${basePath}/sign-in`,
      csrf,
      {
        password,
        principalId: "principal-1",
        returnTo: "https://evil.example.test/callback",
      },
    ));
    expect(redirectAttack?.status).toBe(400);
    expect(service.signIn).not.toHaveBeenCalled();
    expect(await redirectAttack?.text()).not.toContain(password);
  });

  test("issues REST mutation proof with the session and clears both on password reset", async () => {
    const signInService = interactionService();
    const { routes: signInRoutes } = routes({ service: signInService });
    const signInView = await signInRoutes.handle(new Request(
      `${origin}${basePath}/sign-in`,
    ));
    const signInCsrf = csrfFrom(signInView!);
    const signIn = await signInRoutes.handle(formRequest(
      `${basePath}/sign-in`,
      signInCsrf,
      {
        organizationId: "",
        password: "correct-password",
        principalId: "principal-1",
        returnTo: "/admin/reserbase",
      },
    ));

    expect(signIn?.status).toBe(303);
    expect(signIn?.headers.get("location")).toBe("/admin/reserbase");
    expect(signIn?.headers.get("set-cookie")).toMatch(
      /__Host-reserbase_session=session-token-marker; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax/u,
    );
    const proofHeader = signIn?.headers.getSetCookie()
      .find((value) => value.startsWith("__Host-reserbase.csrf="));
    expect(proofHeader).toMatch(
      /^__Host-reserbase\.csrf=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; Secure; SameSite=Lax$/u,
    );
    expect(proofHeader).not.toContain(signInCsrf);
    const renewed = await signInRoutes.handle(formRequest(`${basePath}/sign-in`, signInCsrf, {
      password: "correct-password",
      principalId: "principal-1",
    }));
    const renewedProof = renewed?.headers.getSetCookie()
      .find((value) => value.startsWith("__Host-reserbase.csrf="));
    expect(renewedProof?.split(";", 1)[0]).not.toBe(proofHeader?.split(";", 1)[0]);

    const resetService = interactionService();
    const { routes: resetRoutes } = routes({
      resolvePrincipal: true,
      service: resetService,
    });
    const resetView = await resetRoutes.handle(new Request(
      `${origin}${basePath}/password-reset`,
    ));
    const resetCsrf = csrfFrom(resetView!);
    const reset = await resetRoutes.handle(formRequest(
      `${basePath}/password-reset`,
      resetCsrf,
      { password: "replacement-password" },
      origin,
      resetCsrf,
      "session-token-marker",
    ));

    expect(resetService.resetPassword).toHaveBeenCalledWith({
      authenticatedPrincipalId: "principal-1",
      interactiveSession: { sessionId: "session-1", source: "PASSWORD" },
      password: "replacement-password",
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
    });
    expect(reset?.status).toBe(303);
    expect(reset?.headers.get("set-cookie")).toContain(
      "__Host-reserbase_session=; Path=/; Max-Age=0",
    );
    expect(reset?.headers.getSetCookie()).toContain(
      "__Host-reserbase.csrf=; Path=/; Max-Age=0; Secure; SameSite=Lax",
    );
  });

  test("opens password recovery with a restricted interactive session", async () => {
    const service = interactionService();
    service.recover.mockResolvedValueOnce({
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      sessionId: "recovery-session-1",
      token: "recovery-token-marker",
    });
    service.resolveInteractiveSession.mockResolvedValueOnce({
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      permissionVersion: 0,
      principalId: "principal-1",
      sessionId: "recovery-session-1",
      source: "RECOVERY",
    });
    const { routes: interactionRoutes } = routes({ service });
    const recoveryPath = `${basePath}/recovery`;
    const resetPath = `${basePath}/password-reset`;
    const recoveryView = await interactionRoutes.handle(new Request(`${origin}${recoveryPath}`));
    const recovery = await interactionRoutes.handle(formRequest(
      recoveryPath,
      csrfFrom(recoveryView!),
      { code: "recovery-code-marker", principalId: "principal-1" },
    ));
    expect(recovery?.status).toBe(303);
    expect(recovery?.headers.get("location")).toBe(resetPath);
    expect(recovery?.headers.get("set-cookie")).toContain("__Host-reserbase_session=recovery-token-marker;");

    const resetView = await interactionRoutes.handle(new Request(`${origin}${resetPath}`));
    const resetCsrf = csrfFrom(resetView!);
    const reset = await interactionRoutes.handle(formRequest(
      resetPath,
      resetCsrf,
      { password: "replacement-password" },
      origin,
      resetCsrf,
      "recovery-token-marker",
    ));
    expect(reset?.status).toBe(303);
    expect(service.resetPassword).toHaveBeenCalledWith({
      authenticatedPrincipalId: "principal-1",
      interactiveSession: { sessionId: "recovery-session-1", source: "RECOVERY" },
      password: "replacement-password",
      requestId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
    });
  });

  test("preserves OAuth login state and accepts only explicit consent decisions", async () => {
    const describe = vi.fn<OAuthInteractionCommands["describe"]>(
      async () => ({
        interactionId: "oauth-login-1",
        kind: "SIGN_IN" as const,
      }),
    );
    const finish = vi.fn<OAuthInteractionCommands["finish"]>(
      async () => new Response(null, {
        status: 303,
        headers: { location: "/api/reserbase/auth/resume/oauth-login-1" },
      }),
    );
    const oauth: OAuthInteractionCommands = { describe, finish };
    const { routes: anonymousRoutes } = routes({ oauth });
    const loginView = await anonymousRoutes.handle(new Request(
      `${origin}${basePath}/consent?interaction=oauth-login-1`,
    ));
    const csrf = csrfFrom(loginView!);
    await expect(loginView?.json()).resolves.toMatchObject({
      interactionId: "oauth-login-1",
      kind: "SIGN_IN",
    });

    const login = await anonymousRoutes.handle(formRequest(
      `${basePath}/sign-in`,
      csrf,
      {
        interaction: "oauth-login-1",
        password: "correct-password",
        principalId: "principal-1",
      },
    ));
    expect(login?.status).toBe(303);
    expect(login?.headers.get("location"))
      .toBe("/api/reserbase/auth/resume/oauth-login-1");
    expect(login?.headers.get("set-cookie"))
      .toContain("__Host-reserbase_session=session-token-marker");
    expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({
      approved: true,
      interactionId: "oauth-login-1",
      principalId: "principal-1",
    }));

    describe.mockResolvedValueOnce({
      interactionId: "oauth-consent-1",
      kind: "OAUTH_CONSENT",
      oauth: {
        clientId: "public-client",
        clientName: "Public client",
        interactionId: "oauth-consent-1",
        scopes: ["openid"],
      },
    });
    const { routes: principalRoutes } = routes({
      oauth,
      resolvePrincipal: true,
    });
    const consentView = await principalRoutes.handle(new Request(
      `${origin}${basePath}/consent?interaction=oauth-consent-1`,
    ));
    const consentCsrf = csrfFrom(consentView!);
    const invalidDecision = await principalRoutes.handle(formRequest(
      `${basePath}/consent`,
      consentCsrf,
      {
        decision: "unexpected",
        interaction: "oauth-consent-1",
      },
      origin,
      consentCsrf,
      "session-token-marker",
    ));

    expect(invalidDecision?.status).toBe(400);
    expect(finish).toHaveBeenCalledTimes(1);
  });

  test("rejects expired and replayed OAuth interactions through the HTTP boundary", async () => {
    const expired = routes({
      oauth: {
        describe: vi.fn(async () => {
          throw new Error("expired interaction credential marker");
        }),
        finish: vi.fn(async () => new Response(null, { status: 303 })),
      },
    });
    const expiredResponse = await expired.routes.handle(new Request(
      `${origin}${basePath}/consent?interaction=expired-interaction`,
    ));
    expect(expiredResponse?.status).toBe(400);
    expect(await expiredResponse?.text()).toBe("");

    const expiredResumeFinish = vi.fn(async () => {
      throw new Error("expired sign-in interaction credential marker");
    });
    const expiredResume = routes({
      oauth: {
        describe: vi.fn(async () => ({
          interactionId: "expired-sign-in-interaction",
          kind: "SIGN_IN" as const,
        })),
        finish: expiredResumeFinish,
      },
    });
    const signInView = await expiredResume.routes.handle(new Request(
      `${origin}${basePath}/consent?interaction=expired-sign-in-interaction`,
    ));
    const signInCsrf = csrfFrom(signInView!);
    const expiredSignInResponse = await expiredResume.routes.handle(formRequest(
      `${basePath}/sign-in`,
      signInCsrf,
      {
        interaction: "expired-sign-in-interaction",
        password: "correct-password",
        principalId: "principal-1",
      },
    ));
    expect(expiredSignInResponse?.status).toBe(400);
    expect(await expiredSignInResponse?.text()).toBe("");
    expect(expiredResumeFinish).toHaveBeenCalledOnce();

    const finish = vi.fn(async () => {
      throw new Error("replayed interaction credential marker");
    });
    const replay = routes({
      oauth: {
        describe: vi.fn(async () => ({
          interactionId: "replayed-interaction",
          kind: "OAUTH_CONSENT" as const,
          oauth: {
            clientId: "public-client",
            clientName: "Public client",
            interactionId: "replayed-interaction",
            scopes: ["openid"],
          },
        })),
        finish,
      },
      resolvePrincipal: true,
    });
    const view = await replay.routes.handle(new Request(
      `${origin}${basePath}/consent?interaction=replayed-interaction`,
    ));
    const csrf = csrfFrom(view!);
    const replayedResponse = await replay.routes.handle(formRequest(
      `${basePath}/consent`,
      csrf,
      {
        decision: "approve",
        interaction: "replayed-interaction",
      },
      origin,
      csrf,
      "session-token-marker",
    ));
    expect(replayedResponse?.status).toBe(400);
    expect(await replayedResponse?.text()).toBe("");
    expect(finish).toHaveBeenCalledOnce();
  });

  test("rejects an actual expired provider interaction through the HTTP boundary", async () => {
    const issuer = `${origin}/api/reserbase/auth`;
    const redirectUri = `${origin}/oauth/callback`;
    const adapter = createAuthAdapter({
      credentialProtectionKey: randomBytes(32),
      dataSource,
      issuer,
      publicOrigin: origin,
      publicClients: [{
        clientId: "expired-interaction-client",
        redirectUris: [redirectUri],
      }],
      resourceAudience: `${origin}/api/reserbase/v1`,
      resourceScopes: ["api:read"],
    });
    const verifier = "v".repeat(48);
    const authorizationUrl = new URL(`${issuer}/auth`);
    authorizationUrl.search = new URLSearchParams({
      client_id: "expired-interaction-client",
      code_challenge: createHash("sha256")
        .update(verifier, "ascii")
        .digest("base64url"),
      code_challenge_method: "S256",
      nonce: "expired-interaction-nonce",
      redirect_uri: redirectUri,
      resource: `${origin}/api/reserbase/v1`,
      response_type: "code",
      scope: "openid api:read",
      state: "expired-interaction-state",
    }).toString();
    const authorization = await adapter.oauth.handle(
      new Request(authorizationUrl),
    );
    const location = authorization.headers.get("location");
    const cookies = authorization.headers.getSetCookie()
      .map((header) => header.split(";", 1)[0])
      .join("; ");
    expect(authorization.status).toBe(303);
    expect(location).toMatch(/\/interactions\/consent\?interaction=/u);
    expect(cookies).toContain("_interaction=");
    const records = dataSource.getRepository("ReserbaseProtocolRecord");
    expect(await records.countBy({ model: "Interaction" })).toBe(1);
    await records.update(
      { model: "Interaction" },
      { expiresAt: new Date(0) },
    );

    const expired = routes({ oauth: adapter.oauth.interactions }).routes;
    const response = await expired.handle(new Request(
      new URL(location!, origin),
      { headers: { cookie: cookies } },
    ));

    expect(response?.status).toBe(400);
    expect(await response?.text()).toBe("");
  });

  test("shares the browser rate-limit bucket across route instances", async () => {
    const first = routes({ limit: 1 }).routes;
    const second = routes({ limit: 1 }).routes;

    const allowed = await first.handle(new Request(
      `${origin}${basePath}/sign-in`,
    ));
    const denied = await second.handle(new Request(
      `${origin}${basePath}/sign-in`,
    ));

    expect(allowed?.status).toBe(200);
    expect(denied?.status).toBe(429);
    expect(denied?.headers.get("retry-after")).toMatch(/^[0-9]+$/u);
  });
});
