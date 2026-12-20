import {
  createHash,
  randomBytes,
} from "node:crypto";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createOAuthClientRegistry } from "../src/oauth/client-registry.js";
import { createOAuthOidcProvider } from "../src/oauth/protocol-handler.js";

function updateCookies(cookies: Map<string, string>, response: Response) {
  const values = "getSetCookie" in response.headers
    ? response.headers.getSetCookie()
    : [];
  for (const header of values) {
    const pair = header.split(";", 1)[0];
    const separator = pair?.indexOf("=") ?? -1;
    if (pair !== undefined && separator > 0) {
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
  }
}

function cookieHeader(cookies: Map<string, string>) {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

function request(url: string, cookies: Map<string, string>) {
  return new Request(url, {
    headers: cookies.size === 0 ? {} : { cookie: cookieHeader(cookies) },
  });
}

function interaction(response: Response, base: string) {
  const location = response.headers.get("location");
  if (location === null) throw new Error("OAuth response did not redirect.");
  const url = new URL(location, base);
  const interactionId = url.searchParams.get("interaction");
  if (interactionId === null) {
    throw new Error(`OAuth redirect is not an interaction: ${url.href}`);
  }
  return { interactionId, url };
}

describe("OAuth interaction controller", () => {
  let dataSource: DataSource;
  const credentialProtectionKey = randomBytes(32);

  beforeEach(async () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({
        dialect: "sqlite",
        tablePrefix: "oauth_interaction_",
      }),
    );
    dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      ...configuration,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.getRepository("ReserbasePrincipal").insert({
      principalId: "principal-1",
      kind: "principal",
    });
    await dataSource.getRepository("ReserbaseOrganization").insert({
      organizationId: "organization-1",
      displayName: "Organization One",
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbaseMembership").insert({
      membershipId: "membership-1",
      organizationId: "organization-1",
      permissionIds: ["reserbase.booking.read"],
      principalId: "principal-1",
      roles: ["CUSTOMER"],
      state: "ACTIVE",
    });
  });

  afterEach(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  test.each([
    ["http://localhost", false],
    ["https://auth.example.test:8443", true],
  ])("completes login and explicit consent at %s", async (origin, secure) => {
    const issuer = `${origin}/api/reserbase/auth`;
    const clientOrigin = "https://client.example.test";
    const resourceAudience = "https://booking.example.test/api/reserbase/v1";
    const clients = createOAuthClientRegistry({
      credentialProtectionKey,
      dataSource,
    });
    await clients.register({
      clientId: "public-client",
      clientType: "PUBLIC",
      redirectUris: [`${clientOrigin}/callback`],
      grantTypes: ["authorization_code", "refresh_token"],
      scopes: ["openid", "api:read"],
    });
    const protocol = await createOAuthOidcProvider({
      accountClaims: async (principalId) => ({
        sub: principalId,
        credential_id: `login:${principalId}`,
        permission_version: 0,
      }),
      credentialProtectionKey,
      dataSource,
      interactionPath: "/api/reserbase/auth/interactions/consent",
      issuer,
      resourceAudience,
      resolveInteractiveSession: async () => ({
        principalId: "principal-1",
        organizationId: "organization-1",
      }),
      resourceScopes: ["api:read"],
    });
    const verifier = randomBytes(48).toString("base64url");
    const authorize = new URL(`${issuer}/auth`);
    authorize.search = new URLSearchParams({
      client_id: "public-client",
      code_challenge: createHash("sha256")
        .update(verifier, "ascii")
        .digest("base64url"),
      code_challenge_method: "S256",
      nonce: randomBytes(16).toString("base64url"),
      redirect_uri: `${clientOrigin}/callback`,
      resource: resourceAudience,
      response_type: "code",
      scope: "openid api:read",
    }).toString();
    const cookies = new Map<string, string>();

    const authorization = await protocol.handle(request(authorize.href, cookies));
    const interactionCookies = "getSetCookie" in authorization.headers
      ? authorization.headers.getSetCookie()
      : [];
    const promptCookies = interactionCookies.filter((header) => (
      header.startsWith("_interaction=")
      || header.startsWith("_interaction.sig=")
    ));
    expect(promptCookies).toHaveLength(2);
    expect(promptCookies).toEqual([
      expect.stringMatching(/path=\/api\/reserbase\/auth;/iu),
      expect.stringMatching(/path=\/api\/reserbase\/auth;/iu),
    ]);
    for (const cookie of promptCookies) {
      expect(/; secure(?:;|$)/iu.test(cookie)).toBe(secure);
    }
    updateCookies(cookies, authorization);
    const login = interaction(authorization, issuer);
    expect(login.url.pathname)
      .toBe("/api/reserbase/auth/interactions/consent");
    await clients.register({
      clientId: "unrelated-live-client",
      clientType: "PUBLIC",
      redirectUris: ["https://unrelated.example.test/callback"],
      grantTypes: ["authorization_code"],
      scopes: ["openid"],
    });
    await expect(protocol.interactions.describe({
      interactionId: login.interactionId,
      request: request(login.url.href, cookies),
    })).resolves.toEqual({
      interactionId: login.interactionId,
      kind: "SIGN_IN",
    });

    let response = await protocol.interactions.finish({
      approved: true,
      interactionId: login.interactionId,
      principalId: "principal-1",
      request: request(login.url.href, cookies),
    });
    expect(response.headers.get("location")).toBe(
      `${issuer}/auth/${login.interactionId}`,
    );
    updateCookies(cookies, response);
    response = await protocol.handle(request(
      new URL(response.headers.get("location")!, issuer).href,
      cookies,
    ));
    updateCookies(cookies, response);
    const consent = interaction(response, issuer);
    await protocol.signingKeys.rotate({ overlapSeconds: 900 });
    const description = await protocol.interactions.describe({
      interactionId: consent.interactionId,
      request: request(consent.url.href, cookies),
    });
    expect(description).toMatchObject({
      interactionId: consent.interactionId,
      kind: "OAUTH_CONSENT",
      oauth: {
        clientId: "public-client",
        clientName: "public-client",
        scopes: expect.arrayContaining(["openid", "api:read"]),
      },
    });
    expect(JSON.stringify(description)).not.toContain(verifier);

    response = await protocol.interactions.finish({
      approved: true,
      interactionId: consent.interactionId,
      principalId: "principal-1",
      request: request(consent.url.href, cookies),
    });
    updateCookies(cookies, response);
    let approvedRedirect: URL | undefined;
    for (let redirect = 0; redirect < 3; redirect += 1) {
      const location = response.headers.get("location");
      if (location === null) throw new Error("OAuth flow stopped.");
      const next = new URL(location, issuer);
      if (next.origin === clientOrigin) {
        approvedRedirect = next;
        break;
      }
      response = await protocol.handle(request(next.href, cookies));
      updateCookies(cookies, response);
    }
    expect(approvedRedirect?.searchParams.get("code"))
      .toEqual(expect.any(String));

    const token = await protocol.handle(new Request(`${issuer}/token`, {
      method: "POST",
      body: new URLSearchParams({
        client_id: "public-client",
        code: approvedRedirect!.searchParams.get("code")!,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: `${clientOrigin}/callback`,
      }),
    }));
    expect(token.status).toBe(200);
    const issued = await token.json() as { access_token: string };
    expect(JSON.parse(Buffer.from(
      issued.access_token.split(".")[1]!, "base64url",
    ).toString("utf8"))).toMatchObject({
      sub: "principal-1",
      active_organization: "organization-1",
    });

    const deniedState = "denied-state";
    const deniedAuthorization = new URL(authorize);
    deniedAuthorization.searchParams.set("nonce", "denied-nonce");
    deniedAuthorization.searchParams.set("prompt", "consent");
    deniedAuthorization.searchParams.set("state", deniedState);
    response = await protocol.handle(request(deniedAuthorization.href, cookies));
    updateCookies(cookies, response);
    const deniedConsent = interaction(response, issuer);
    await expect(protocol.interactions.describe({
      interactionId: deniedConsent.interactionId,
      request: request(deniedConsent.url.href, cookies),
    })).resolves.toMatchObject({ kind: "OAUTH_CONSENT" });
    response = await protocol.interactions.finish({
      approved: false,
      interactionId: deniedConsent.interactionId,
      principalId: "principal-1",
      request: request(deniedConsent.url.href, cookies),
    });
    updateCookies(cookies, response);

    let deniedRedirect: URL | undefined;
    for (let redirect = 0; redirect < 3; redirect += 1) {
      const location = response.headers.get("location");
      if (location === null) throw new Error("OAuth denial flow stopped.");
      const next = new URL(location, issuer);
      if (next.origin === clientOrigin) {
        deniedRedirect = next;
        break;
      }
      response = await protocol.handle(request(next.href, cookies));
      updateCookies(cookies, response);
    }
    expect(deniedRedirect?.searchParams.get("error")).toBe("access_denied");
    expect(deniedRedirect?.searchParams.get("state")).toBe(deniedState);
    expect(deniedRedirect?.searchParams.has("code")).toBe(false);
    await expect(protocol.interactions.finish({
      approved: false,
      interactionId: deniedConsent.interactionId,
      principalId: "principal-1",
      request: request(deniedConsent.url.href, cookies),
    })).rejects.toThrow();
  });
});
