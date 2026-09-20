import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmRateLimitRepository,
} from "@reserbase/typeorm";
import type {
  AuthInteractionService,
  AuthInteractionViewData,
} from "@reserbase/auth";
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
    resetPassword: vi.fn(async () => {}),
    beginTotp: vi.fn(async () => ({
      secret: "totp-secret-marker",
      uri: "otpauth://totp/example",
    })),
    confirmTotp: vi.fn(async () => ["recovery-code-marker"]),
    recover: vi.fn(async () => undefined),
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
) {
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `__Host-reserbase_csrf=${cookieToken}`,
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

  test("sets only the host session cookie after sign-in and revokes it after an authenticated password reset", async () => {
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
    ));

    expect(resetService.resetPassword).toHaveBeenCalledWith({
      authenticatedPrincipalId: "principal-1",
      password: "replacement-password",
    });
    expect(reset?.status).toBe(303);
    expect(reset?.headers.get("set-cookie")).toContain(
      "__Host-reserbase_session=; Path=/; Max-Age=0",
    );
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
    ));

    expect(invalidDecision?.status).toBe(400);
    expect(finish).toHaveBeenCalledTimes(1);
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
