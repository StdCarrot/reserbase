import { afterEach, describe, expect, test } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import {
  createDefaultIdentityService,
  createExchangeCredentialService,
  createOAuthManagementStore,
} from "@reserbase/auth";
import { createTypeOrmExchangeCredentialRepository } from "@reserbase/typeorm";
import { createReferenceReserbase } from "@reserbase/example-shared/reference";

import {
  destroyReferenceDataSource,
  initializeReferenceDataSource,
} from "../src/data-source.js";
import {
  resolveReferenceIdentityConfiguration,
} from "../src/public-origin.js";
import {
  referenceNextReserbase,
  referenceServerReserbase,
} from "../src/reserbase.js";
import {
  resolveStage41BrowserFixture,
  seedStage41BrowserFixture,
  type Stage41BrowserFixture,
} from "../src/stage-4-1-browser-fixture.js";

describe("reference OAuth endpoints", () => {
  afterEach(async () => {
    await destroyReferenceDataSource();
  });

  test("derives every identity URL from one canonical public origin", () => {
    expect(resolveReferenceIdentityConfiguration({
      RESERBASE_AUTH_ISSUER:
        "http://127.0.0.1:43117/api/reserbase/auth",
      RESERBASE_PUBLIC_ORIGIN: "http://127.0.0.1:43117",
    })).toEqual({
      interactionBasePath: "/api/reserbase/auth/interactions",
      issuer: "http://127.0.0.1:43117/api/reserbase/auth",
      publicClientRedirectUri: "http://127.0.0.1:43117/auth/callback",
      publicOrigin: "http://127.0.0.1:43117",
      resourceAudience: "http://127.0.0.1:43117/api/reserbase/v1",
    });
  });

  test("rejects invalid public origins and explicit issuer mismatches", () => {
    expect(() => resolveReferenceIdentityConfiguration({
      RESERBASE_PUBLIC_ORIGIN: "http://example.test",
    })).toThrow(
      "REFERENCE_PUBLIC_ORIGIN_INVALID: The reference public origin is invalid.",
    );
    expect(() => resolveReferenceIdentityConfiguration({
      RESERBASE_AUTH_ISSUER: "http://127.0.0.1:43118/api/reserbase/auth",
      RESERBASE_PUBLIC_ORIGIN: "http://127.0.0.1:43117",
    })).toThrow(
      "REFERENCE_AUTH_ISSUER_MISMATCH: The reference auth issuer must match the configured public origin.",
    );
  });

  test("serves discovery through the shared standard Request handler", async () => {
    const handlers = referenceNextReserbase.authRouteHandlers;
    expect(handlers).toBeDefined();

    const response = await handlers!.GET(new Request(
      "http://localhost:3000/api/reserbase/auth/"
        + ".well-known/openid-configuration",
    ));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      authorization_endpoint:
        "http://localhost:3000/api/reserbase/auth/auth",
      issuer: "http://localhost:3000/api/reserbase/auth",
      jwks_uri: "http://localhost:3000/api/reserbase/auth/jwks",
      token_endpoint: "http://localhost:3000/api/reserbase/auth/token",
      userinfo_endpoint: "http://localhost:3000/api/reserbase/auth/me",
    });
  });

  test("uses the approved OAuth organization for REST, CalDAV, and refresh", async () => {
    const origin = "http://localhost:3000";
    const issuer = `${origin}/api/reserbase/auth`;
    const callback = `${origin}/auth/callback`;
    const dataSource = await initializeReferenceDataSource();
    const credentialProtectionKey = randomBytes(32);
    const organizationVersions = new Map([["oauth-organization-a", 4], ["oauth-organization-b", 7]]);
    const clientVersions = new Map([["oauth-resource-service", 9]]);
    let unavailableOrganization: string | undefined;
    let organizationAVersionReads = 0;
    const permissionVersion = async ({ organizationId, principalId }: { organizationId?: string; principalId: string }) => {
      if (organizationId === "oauth-organization-a") organizationAVersionReads += 1;
      if (organizationId !== undefined && organizationId === unavailableOrganization) {
        throw new Error("The permission version source is unavailable.");
      }
      return organizationId === undefined
        ? clientVersions.get(principalId) ?? 0
        : organizationVersions.get(organizationId) ?? 0;
    };
    const { authAdapter, authInteractionService, server } = createReferenceReserbase({
      checkReadiness: async () => ({ components: [] }),
      credentialProtectionKey,
      dataSource,
      identityConfiguration: resolveReferenceIdentityConfiguration({}),
      initializeDataSource: initializeReferenceDataSource,
      permissionVersion,
      requestContext: { sessionCookieName: "__Host-reserbase_session" },
    });
    const { identity } = authAdapter;
    const principalId = "oauth-resource-principal";
    const password = "OAuth-resource-test-password-01";
    await identity.createUser({ principalId });
    await identity.setPassword({ principalId, password });
    for (const suffix of ["a", "b"]) {
      const organizationId = `oauth-organization-${suffix}`;
      await dataSource.getRepository("ReserbaseOrganization").insert({
        displayName: organizationId,
        organizationId,
        state: "ACTIVE",
      });
      await dataSource.getRepository("ReserbaseMembership").insert({
        membershipId: `oauth-membership-${suffix}`,
        organizationId,
        permissionIds: ["reserbase.organization.read"],
        principalId,
        roles: ["CUSTOMER"],
        state: "ACTIVE",
      });
    }

    const cookies = new Map<string, string>();
    async function browserRequest(url: string, fields?: Record<string, string>) {
      const headers = new Headers({
        cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      });
      if (fields !== undefined) headers.set("origin", origin);
      const response = await server.handle(new Request(url, {
        headers,
        ...(fields === undefined ? {} : {
          body: new URLSearchParams(fields),
          method: "POST",
        }),
      }));
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(";", 1);
        const separator = pair!.indexOf("=");
        const name = pair!.slice(0, separator);
        const value = pair!.slice(separator + 1);
        if (value === "") cookies.delete(name);
        else cookies.set(name, value);
      }
      return response;
    }

    function redirect(response: Response) {
      expect(response.status).toBe(303);
      return new URL(response.headers.get("location")!, origin);
    }

    async function signIn(organizationId: string, interaction?: string) {
      const path = `${issuer}/interactions/sign-in`;
      if (interaction === undefined) {
        expect((await browserRequest(path)).status).toBe(200);
      }
      return browserRequest(path, {
        csrfToken: cookies.get("__Host-reserbase_csrf")!,
        ...(interaction === undefined ? {} : { interaction }),
        organizationId,
        password,
        principalId,
      });
    }

    function requestTokens(fields: Record<string, string>) {
      return server.handle(new Request(`${issuer}/token`, {
        body: new URLSearchParams({
          client_id: "reserbase-reference-public",
          ...fields,
        }),
        method: "POST",
      }));
    }

    async function authorize(scope: string, options: Readonly<{
      loginOrganizationId?: string;
      resourceAudience?: boolean;
      silent?: boolean;
    }> = {}) {
      const { loginOrganizationId, resourceAudience = true, silent = false } = options;
      const verifier = randomBytes(48).toString("base64url");
      const authorizeUrl = new URL(`${issuer}/auth`);
      authorizeUrl.search = new URLSearchParams({
        client_id: "reserbase-reference-public",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        ...(silent ? { prompt: "none" }
          : loginOrganizationId !== undefined || !resourceAudience ? { prompt: "consent" } : {}),
        redirect_uri: callback,
        ...(resourceAudience ? { resource: `${origin}/api/reserbase/v1` } : {}),
        response_type: "code",
        scope,
      }).toString();
      let returned = redirect(await browserRequest(authorizeUrl.href));
      if (!silent) {
        let prompt = returned;
        expect((await browserRequest(prompt.href)).status).toBe(200);
        if (loginOrganizationId !== undefined) {
          const signedIn = await signIn(
            loginOrganizationId, prompt.searchParams.get("interaction")!,
          );
          prompt = redirect(await browserRequest(redirect(signedIn).href));
          expect((await browserRequest(prompt.href)).status).toBe(200);
        }
        const approved = await browserRequest(`${issuer}/interactions/consent`, {
          csrfToken: cookies.get("__Host-reserbase_csrf")!,
          decision: "approve",
          interaction: prompt.searchParams.get("interaction")!,
        });
        returned = redirect(await browserRequest(redirect(approved).href));
      }
      expect(returned.pathname).toBe("/auth/callback");
      const tokenResponse = await requestTokens({
        code: returned.searchParams.get("code")!,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: callback,
      });
      expect(tokenResponse.status).toBe(200);
      return await tokenResponse.json() as { access_token: string; refresh_token: string };
    }

    function resource(path: string, token: string, method = "GET") {
      return server.handle(new Request(`${origin}${path}`, {
        headers: { authorization: `Bearer ${token}` },
        method,
      }));
    }

    const restPath = "/api/reserbase/v1/organization";
    const davPath = "/reserbase/dav";
    const anonymous = await server.handle(new Request(`${origin}${restPath}`));
    const a = await authorize("openid offline_access api:read calendar:read", {
      loginOrganizationId: "oauth-organization-a",
    });
    expect(a.refresh_token).toEqual(expect.any(String));
    const organizationA = await resource(restPath, a.access_token);
    expect(organizationA.status).toBe(200);
    expect(await organizationA.text()).toContain("oauth-organization-a");
    const davA = await resource(davPath, a.access_token, "PROPFIND");
    expect(davA.status).toBe(207);
    expect(await davA.text()).toContain(principalId);
    const credentials = createExchangeCredentialService({
      audience: `${origin}/api/reserbase/v1`,
      credentialProtectionKey,
      dataSource,
      issuer,
      permissionVersion,
      repository: createTypeOrmExchangeCredentialRepository(dataSource),
    });
    const applicationPassword = await credentials.createApplicationPassword({
      label: "Calendar device",
      organizationId: "oauth-organization-a",
      principalId,
    });
    const basicDav = () => server.handle(new Request(`${origin}${davPath}`, {
      method: "PROPFIND",
      headers: {
        authorization: `Basic ${Buffer.from(
          `oauth-organization-a/${principalId}:${applicationPassword.secret}`,
        ).toString("base64")}`,
      },
    }));
    expect((await basicDav()).status).toBe(207);

    const { credential, secret } = await credentials.createApiCredential({
      label: "Versioned REST and calendar access",
      organizationId: "oauth-organization-a",
      principalId,
      scopes: ["api:read", "calendar:read"],
      subjectKind: "USER",
    });
    function requestExchange() {
      return server.handle(new Request(`${issuer}/exchange`, {
        body: JSON.stringify({ apiCredential: secret, organizationId: "oauth-organization-a" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }));
    }
    async function exchange() {
      const response = await requestExchange();
      expect(response.status).toBe(200);
      return (await response.json() as { access_token: string }).access_token;
    }
    const refresh = (refreshToken: string) => requestTokens({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    const exchanged = await exchange();
    expect((await resource(restPath, exchanged)).status).toBe(200);
    expect((await resource(davPath, exchanged, "PROPFIND")).status).toBe(207);

    const sessionCookie = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const sessionRequest = () => server.handle(new Request(`${origin}${restPath}`, {
      headers: { cookie: sessionCookie },
    }));
    const apiCredentialRows = dataSource.getRepository("ReserbaseApiCredential");
    const findApiCredential = () => apiCredentialRows.findOneByOrFail({ credentialId: credential.credentialId });
    const beforeFailure = await findApiCredential();
    expect((await sessionRequest()).status).toBe(200);
    unavailableOrganization = "oauth-organization-a";
    expect((await sessionRequest()).status).toBe(anonymous.status);
    await expect(authInteractionService.resolveInteractiveSession({
      kind: "OAUTH_CONSENT", token: cookies.get("__Host-reserbase_session")!,
    })).resolves.toBeUndefined();
    for (const token of [a.access_token, exchanged]) {
      expect((await resource(restPath, token)).status).toBe(anonymous.status);
      expect((await resource(davPath, token, "PROPFIND")).status).toBe(401);
    }
    expect((await requestExchange()).status).toBe(401);
    expect((await findApiCredential()).lastUsedAt).toEqual(beforeFailure.lastUsedAt);
    expect((await basicDav()).status).toBe(207);
    const failedRefresh = await refresh(a.refresh_token);
    expect(failedRefresh.ok).toBe(false);
    expect(await failedRefresh.json()).not.toHaveProperty("access_token");
    unavailableOrganization = undefined;

    for (const invalidVersion of [-1, 2_147_483_648]) {
      organizationVersions.set("oauth-organization-a", invalidVersion);
      const invalidVersionRefresh = await refresh(a.refresh_token);
      expect(invalidVersionRefresh.ok).toBe(false);
      expect(await invalidVersionRefresh.json()).not.toHaveProperty("access_token");
    }

    organizationVersions.set("oauth-organization-a", 5);
    expect((await sessionRequest()).ok).toBe(false);
    for (const staleToken of [a.access_token, exchanged]) {
      expect((await resource(restPath, staleToken)).ok).toBe(false);
      expect((await resource(davPath, staleToken, "PROPFIND")).status).toBe(401);
    }
    expect((await basicDav()).status).toBe(207);
    const exchangedAgain = await exchange();
    expect((await resource(restPath, exchangedAgain)).status).toBe(200);
    expect((await resource(davPath, exchangedAgain, "PROPFIND")).status).toBe(207);

    expect((await signIn("oauth-organization-b")).status).toBe(303);
    const b = await authorize("openid api:read");
    const organizationB = await resource(restPath, b.access_token);
    expect(organizationB.status).toBe(200);
    expect(await organizationB.text()).toContain("oauth-organization-b");
    expect((await resource(davPath, b.access_token, "PROPFIND")).status).toBe(401);

    const readsBeforeRefresh = organizationAVersionReads;
    const firstRefresh = await refresh(a.refresh_token);
    expect(firstRefresh.status).toBe(200);
    expect(organizationAVersionReads).toBe(readsBeforeRefresh + 1);
    const rotated = await firstRefresh.json() as typeof a;
    expect(rotated.refresh_token).toEqual(expect.any(String));
    expect(rotated.refresh_token).not.toBe(a.refresh_token);
    const secondRefresh = await refresh(rotated.refresh_token);
    expect(secondRefresh.status).toBe(200);
    const next = await secondRefresh.json() as typeof a;
    expect(await (await resource(restPath, next.access_token)).text())
      .toContain("oauth-organization-a");
    const refreshedDav = await resource(davPath, next.access_token, "PROPFIND");
    expect(refreshedDav.status).toBe(207);
    expect(await refreshedDav.text()).toContain(principalId);

    await dataSource.getRepository("ReserbaseMembership").update(
      { membershipId: "oauth-membership-a" },
      { state: "INACTIVE" },
    );
    const inactive = await resource(restPath, next.access_token);
    expect(inactive.status).toBe(anonymous.status);
    expect(inactive.ok).toBe(false);
    expect((await resource(davPath, next.access_token, "PROPFIND")).status).toBe(401);
    expect((await basicDav()).status).toBe(401);
    expect((await requestExchange()).status).toBe(401);
    expect((await resource(restPath, exchangedAgain)).status).toBe(anonymous.status);
    expect((await resource(davPath, exchangedAgain, "PROPFIND")).status).toBe(401);
    const removed = await refresh(next.refresh_token);
    expect(removed.status).toBe(400);
    expect(await removed.json()).toMatchObject({ error: "invalid_grant" });
    expect((await resource(restPath, b.access_token)).status).toBe(200);

    await dataSource.getRepository("ReserbaseMembership").update(
      { membershipId: "oauth-membership-a" },
      { state: "ACTIVE" },
    );
    expect((await resource(restPath, next.access_token)).status).toBe(200);
    const replay = await refresh(a.refresh_token);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });
    expect((await resource(restPath, next.access_token)).status).toBe(anonymous.status);
    expect((await resource(restPath, b.access_token)).status).toBe(200);

    const reused = await authorize("openid api:read", { silent: true });
    expect(await (await resource(restPath, reused.access_token)).text())
      .toContain("oauth-organization-b");

    const proof = cookies.get("__Host-reserbase_session")!;
    cookies.delete("__Host-reserbase_session");
    cookies.set("reserbase_session", proof);
    const silentLegacyAuthorization = new URL(`${issuer}/auth`);
    silentLegacyAuthorization.search = new URLSearchParams({
      client_id: "reserbase-reference-public",
      code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "none",
      redirect_uri: callback,
      resource: `${origin}/api/reserbase/v1`,
      response_type: "code",
      scope: "openid api:read",
    }).toString();
    expect(redirect(await browserRequest(silentLegacyAuthorization.href)).searchParams.get("error"))
      .toBe("login_required");
    cookies.delete("reserbase_session");
    cookies.set("__Host-reserbase_session", proof);

    const userinfo = await authorize("openid", { resourceAudience: false });
    expect(userinfo.access_token.split(".")).toHaveLength(1);
    const me = await resource("/api/reserbase/auth/me", userinfo.access_token);
    expect(me.status).toBe(200);
    const account = await me.json();
    expect(account).toMatchObject({ sub: principalId });
    expect(account).not.toHaveProperty("active_organization");
    expect((await resource(restPath, userinfo.access_token)).ok).toBe(false);
    expect((await resource(davPath, userinfo.access_token, "PROPFIND")).status).toBe(401);

    const { oauthClients } = createOAuthManagementStore({
      credentialProtectionKey,
      dataSource,
    });
    const { clientId, clientSecret } = await oauthClients.register({
      clientId: "oauth-resource-service",
      clientType: "CONFIDENTIAL",
      grantTypes: ["client_credentials"],
      redirectUris: [],
      scopes: ["api:read"],
    });
    const clientCredentials = await server.handle(new Request(`${issuer}/token`, {
      body: new URLSearchParams({
        grant_type: "client_credentials",
        resource: `${origin}/api/reserbase/v1`,
        scope: "api:read",
      }),
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      },
      method: "POST",
    }));
    expect(clientCredentials.status).toBe(200);
    const serviceTokens = await clientCredentials.json() as { access_token: string };
    const serviceClaims = JSON.parse(Buffer.from(
      serviceTokens.access_token.split(".")[1]!, "base64url",
    ).toString("utf8"));
    expect(serviceClaims).toMatchObject({ sub: clientId, permission_version: 9 });
    expect(serviceClaims).not.toHaveProperty("active_organization");
    const serviceRequest = () => new Request(`${origin}${restPath}`, {
      headers: { authorization: `Bearer ${serviceTokens.access_token}` },
    });
    expect((await authAdapter.resolve(serviceRequest())).principal).toEqual({ kind: "principal", principalId: clientId });
    clientVersions.set(clientId, 10);
    expect((await authAdapter.resolve(serviceRequest())).principal).toEqual({ kind: "anonymous" });

    const grantClaims = JSON.parse(Buffer.from(
      reused.access_token.split(".")[1]!, "base64url",
    ).toString("utf8")) as { oauth_grant_id: string };
    // Keep the grant and refresh token in the format persisted before grant binding.
    const bindingRemoval = await dataSource.getRepository("ReserbaseProtocolRecord").delete({
      grantId: grantClaims.oauth_grant_id,
      model: "ReserbaseOAuthGrantBinding",
    });
    expect(bindingRemoval.affected).toBe(1);
    const legacy = await refresh(reused.refresh_token);
    expect(legacy.status).toBe(400);
    expect(await legacy.json()).toMatchObject({ error: "invalid_grant" });

    const renewed = await authorize("openid api:read");
    expect((await resource(restPath, renewed.access_token)).status).toBe(200);
    const revoke = await server.handle(new Request(`${issuer}/token/revocation`, {
      body: new URLSearchParams({
        client_id: "reserbase-reference-public",
        token: renewed.refresh_token,
        token_type_hint: "refresh_token",
      }),
      method: "POST",
    }));
    expect(revoke.status).toBe(200);
    expect((await resource(restPath, renewed.access_token)).ok).toBe(false);
    const activeBeforeClientRevocation = await authorize("openid api:read");
    expect((await resource(restPath, activeBeforeClientRevocation.access_token)).status).toBe(200);
    await expect(oauthClients.revoke("reserbase-reference-public")).resolves.toBe(true);
    expect((await resource(restPath, activeBeforeClientRevocation.access_token)).ok).toBe(false);
  });

  test("rejects unconfigured cross-origin protocol requests", async () => {
    const response = await referenceNextReserbase.authRouteHandlers!.POST(
      new Request("http://localhost:3000/api/reserbase/auth/token", {
        method: "POST",
        headers: { origin: "https://untrusted.example.test" },
      }),
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    await expect(response.json()).resolves.toMatchObject({
      error: "access_denied",
    });
  });

  test("keeps forged browser negatives at the reference HTTP boundary", async () => {
    const origin = "http://localhost:3000";
    const path = "/api/reserbase/auth/interactions/sign-in";
    const view = await referenceServerReserbase.handle(new Request(
      `${origin}${path}`,
    ));
    const csrf = /__Host-reserbase_csrf=([^;]+)/u.exec(
      view?.headers.get("set-cookie") ?? "",
    )?.[1];
    expect(csrf).toEqual(expect.any(String));

    const submit = (requestOrigin: string, cookieToken: string, body: URLSearchParams) => (
      referenceServerReserbase.handle(new Request(`${origin}${path}`, {
        body,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `__Host-reserbase_csrf=${cookieToken}`,
          origin: requestOrigin,
        },
        method: "POST",
      }))
    );
    const secretMarker = "reference-password-secret-marker";
    const foreign = await submit(
      "https://foreign.example.test",
      csrf!,
      new URLSearchParams({
        csrfToken: csrf!,
        password: secretMarker,
        principalId: "missing-principal",
      }),
    );
    expect(foreign?.status).toBe(403);

    const forged = await submit(
      origin,
      csrf!,
      new URLSearchParams({
        csrfToken: "forged-csrf",
        password: secretMarker,
        principalId: "missing-principal",
      }),
    );
    expect(forged?.status).toBe(403);

    const redirectMismatch = await submit(
      origin,
      csrf!,
      new URLSearchParams({
        csrfToken: csrf!,
        password: secretMarker,
        principalId: "missing-principal",
        returnTo: "https://foreign.example.test/callback",
      }),
    );
    expect(redirectMismatch?.status).toBe(400);
    expect(await redirectMismatch?.text()).not.toContain(secretMarker);

  });

  test("retries browser fixture seeding after a failed initialization", async () => {
    const dataSource = await initializeReferenceDataSource();
    const actualIdentity = createDefaultIdentityService({
      credentialProtectionKey: randomBytes(32),
      dataSource,
    });
    let recoveryAttempts = 0;
    const identity = Object.freeze({
      ...actualIdentity,
      async issueRecoveryCodes(
        input: Parameters<typeof actualIdentity.issueRecoveryCodes>[0],
      ) {
        recoveryAttempts += 1;
        if (recoveryAttempts === 1) {
          throw new Error("transient fixture failure");
        }
        return actualIdentity.issueRecoveryCodes(input);
      },
    });
    const fixture: Stage41BrowserFixture = Object.freeze({
      organizationId: "retry-browser-organization",
      password: "Retry-browser-password-1234",
      principalId: "retry-browser-principal",
      renderer: "default",
    });

    await expect(seedStage41BrowserFixture({
      dataSource,
      fixture,
      identity,
    })).rejects.toThrow("transient fixture failure");
    await expect(seedStage41BrowserFixture({
      dataSource,
      fixture,
      identity,
    })).resolves.toBeUndefined();
    expect(recoveryAttempts).toBe(2);
    await expect(actualIdentity.listUsers()).resolves.toHaveLength(1);
    await expect(actualIdentity.listSessions()).resolves.toHaveLength(2);
  });

  test("accepts only the server-owned fixture values", () => {
    expect(resolveStage41BrowserFixture({
      RESERBASE_STAGE_4_1_BROWSER_FIXTURE: "1",
      RESERBASE_STAGE_4_1_ORGANIZATION_ID: "prepared-organization",
      RESERBASE_STAGE_4_1_PASSWORD: "Prepared-password-1234",
      RESERBASE_STAGE_4_1_PRINCIPAL_ID: "prepared-principal",
      RESERBASE_STAGE_4_1_RENDERER: "default",
    })).toEqual({
      organizationId: "prepared-organization",
      password: "Prepared-password-1234",
      principalId: "prepared-principal",
      renderer: "default",
    });
  });
});
