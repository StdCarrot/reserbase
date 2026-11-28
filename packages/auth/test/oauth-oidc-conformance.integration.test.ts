import {
  createHash,
  createPublicKey,
  randomBytes,
  verify,
} from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

import { DataSource } from "typeorm";
import { createPublicCursorQuery } from "@reserbase/core";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "../../typeorm/src/index.js";
import {
  createExternalIdentityService,
  verifyBearerAccessToken,
} from "../src/index.js";
import { createOAuthClientRegistry } from "../src/oauth/client-registry.js";
import { createOAuthOidcProvider } from "../src/oauth/protocol-handler.js";
import { createOAuthSigningKeyService } from "../src/oauth/signing-keys.js";

function base64UrlSha256(value: string) {
  return createHash("sha256").update(value, "ascii").digest("base64url");
}

function decodeJwt(value: string) {
  const [header, payload, signature, extra] = value.split(".");
  if (
    header === undefined
    || payload === undefined
    || signature === undefined
    || extra !== undefined
  ) {
    throw new TypeError("Expected a compact JWT.");
  }
  return {
    header: JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as
      Record<string, unknown>,
    payload: JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as
      Record<string, unknown>,
  };
}

function verifiesEs256Jwt(value: string, jwk: JsonWebKey) {
  const [header, payload, signature] = value.split(".");
  if (header === undefined || payload === undefined || signature === undefined) {
    return false;
  }
  return verify(
    "sha256",
    Buffer.from(`${header}.${payload}`, "ascii"),
    {
      key: createPublicKey({ format: "jwk", key: jwk }),
      dsaEncoding: "ieee-p1363",
    },
    Buffer.from(signature, "base64url"),
  );
}

function updateCookies(cookies: Map<string, string>, response: Response) {
  const values = "getSetCookie" in response.headers
    ? response.headers.getSetCookie()
    : [];
  for (const value of values) {
    const [pair] = value.split(";", 1);
    const separator = pair?.indexOf("=") ?? -1;
    if (pair === undefined || separator < 1) {
      continue;
    }
    cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
}

function cookieHeader(cookies: Map<string, string>) {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function followAuthorization(
  initialUrl: string,
  clientOrigin: string,
) {
  const cookies = new Map<string, string>();
  const trace: string[] = [];
  let url = initialUrl;
  for (let redirect = 0; redirect < 8; redirect += 1) {
    const response = await fetch(url, {
      headers: cookies.size === 0 ? {} : { cookie: cookieHeader(cookies) },
      redirect: "manual",
    });
    updateCookies(cookies, response);
    const location = response.headers.get("location");
    trace.push(
      `${response.status} ${url} -> ${String(location)} `
      + `prompt=${String(response.headers.get("x-reserbase-test-prompt"))}`,
    );
    if (location === null) {
      throw new Error(
        `Authorization stopped with ${response.status}: `
        + await response.text(),
      );
    }
    const resolved = new URL(location, url).href;
    if (resolved.startsWith(clientOrigin)) {
      return new URL(resolved);
    }
    url = resolved;
  }
  throw new Error(
    `Authorization exceeded the redirect limit.\n${trace.join("\n")}`,
  );
}

function form(values: Readonly<Record<string, string>>) {
  return new URLSearchParams(values);
}

async function webRequest(
  incoming: IncomingMessage,
  issuer: string,
) {
  const method = incoming.method ?? "GET";
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks);
  return new Request(new URL(incoming.url ?? "/", issuer), {
    method,
    headers: incoming.headers as HeadersInit,
    ...(body.length === 0 ? {} : { body }),
  });
}

async function sendWebResponse(
  response: Response,
  outgoing: ServerResponse,
) {
  outgoing.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") outgoing.setHeader(name, value);
  });
  if ("getSetCookie" in response.headers) {
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) outgoing.setHeader("set-cookie", cookies);
  }
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}

describe("OAuth and OpenID Connect conformance", () => {
  let dataSource: DataSource;
  let closeServer: (() => Promise<void>) | undefined;
  const credentialProtectionKey = randomBytes(32);

  beforeEach(async () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({
        dialect: "sqlite",
        tablePrefix: "oauth_",
      }),
    );
    dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...configuration.migrations],
      synchronize: configuration.synchronize,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.getRepository("ReserbasePrincipal").insert({
      principalId: "principal-1",
      kind: "principal",
    });
  });

  afterEach(async () => {
    await closeServer?.();
    closeServer = undefined;
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  });

  test("persists clients and signing keys without database-readable secrets and retains overlap", async () => {
    const clients = createOAuthClientRegistry({
      credentialProtectionKey,
      dataSource,
    });
    const publicClient = await clients.register({
      clientId: "public-client",
      clientType: "PUBLIC",
      redirectUris: ["https://client.example.test/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
      scopes: ["openid", "offline_access", "api:read"],
    });
    expect(publicClient).toEqual({ clientId: "public-client" });
    const confidential = await clients.register({
      clientId: "service-client",
      clientType: "CONFIDENTIAL",
      redirectUris: [],
      grantTypes: ["client_credentials"],
      scopes: ["api:read"],
    });
    expect(confidential.clientSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    await expect(clients.resolveRedirectUri(
      "public-client",
      "https://client.example.test/callback",
    )).resolves.toBe("https://client.example.test/callback");
    await expect(clients.resolveRedirectUri(
      "public-client",
      "https://client.example.test/callback/",
    )).rejects.toThrow("Redirect URI is not registered");
    await expect(clients.verifyClientSecret(
      "service-client",
      confidential.clientSecret!,
    )).resolves.toBe(true);
    const clientList = await clients.list(createPublicCursorQuery({}));
    expect(clientList.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ clientId: "service-client" }),
    ]));
    expect(JSON.stringify(clientList)).not.toContain(confidential.clientSecret);

    const signingKeys = createOAuthSigningKeyService({
      credentialProtectionKey,
      dataSource,
    });
    const first = await signingKeys.rotate({ overlapSeconds: 600 });
    const second = await signingKeys.rotate({ overlapSeconds: 600 });
    expect(first.keyId).not.toBe(second.keyId);
    await expect(signingKeys.loadProviderJwks()).resolves.toMatchObject({
      keys: [
        expect.objectContaining({ kid: second.keyId, d: expect.any(String) }),
        expect.objectContaining({ kid: first.keyId, d: expect.any(String) }),
      ],
    });
    const publicJwks = await signingKeys.loadPublicJwks();
    const signingKeyList = await signingKeys.list(createPublicCursorQuery({}));
    expect(publicJwks.keys).toHaveLength(2);
    expect(publicJwks.keys.every((key) => !("d" in key))).toBe(true);
    expect(signingKeyList.items.every((key) => !("d" in key.publicJwk)))
      .toBe(true);

    const databaseRows = await dataSource.query(
      'SELECT * FROM "oauth_oauth_client"',
    ) as unknown[];
    const signingRows = await dataSource.query(
      'SELECT * FROM "oauth_oauth_signing_key"',
    ) as unknown[];
    expect(JSON.stringify(databaseRows)).not.toContain(
      confidential.clientSecret,
    );
    expect(JSON.stringify(signingRows)).not.toContain(
      String((await signingKeys.loadProviderJwks()).keys[0]?.d),
    );

    for (let index = 2; index < 64; index += 1) {
      await signingKeys.rotate({ overlapSeconds: 600 });
    }
    await expect(signingKeys.rotate({ overlapSeconds: 600 })).rejects.toThrow(
      "OAuth provider signing-key configuration exceeds its limit.",
    );
    expect((await signingKeys.loadProviderJwks()).keys).toHaveLength(64);
  });

  test("maps an external identity only after state, nonce, issuer, and explicit linking checks", async () => {
    const external = createExternalIdentityService({
      credentialProtectionKey,
      dataSource,
    });
    const transaction = await external.begin({
      providerId: "example",
      redirectUri: "https://app.example.test/auth/callback",
    });
    const verifier = async () => ({
      issuer: "https://issuer.example.test",
      nonce: transaction.nonce,
      subject: "external-subject-1",
    });
    await expect(external.complete({
      state: transaction.state,
      verifier,
    })).rejects.toThrow("External identity is not linked");
    const unauthorizedLinkTransaction = await external.begin({
      providerId: "example",
      redirectUri: "https://app.example.test/auth/callback",
    });
    await expect(external.complete({
      linkPrincipalId: "principal-1",
      linkAuthorized: false,
      state: unauthorizedLinkTransaction.state,
      verifier: async () => ({
        issuer: "https://issuer.example.test",
        nonce: unauthorizedLinkTransaction.nonce,
        subject: "external-subject-1",
      }),
    })).rejects.toThrow("Account linking is not authorized");

    const linkingTransaction = await external.begin({
      providerId: "example",
      redirectUri: "https://app.example.test/auth/callback",
    });
    await expect(external.complete({
      linkPrincipalId: "principal-1",
      linkAuthorized: true,
      state: linkingTransaction.state,
      verifier: async () => ({
        issuer: "https://issuer.example.test",
        nonce: linkingTransaction.nonce,
        subject: "external-subject-1",
      }),
    })).resolves.toEqual({ principalId: "principal-1" });
    await expect(external.complete({
      state: linkingTransaction.state,
      verifier: async () => ({
        issuer: "https://issuer.example.test",
        nonce: linkingTransaction.nonce,
        subject: "external-subject-1",
      }),
    })).rejects.toThrow("External identity transaction is invalid");

    const signInTransaction = await external.begin({
      providerId: "example",
      redirectUri: "https://app.example.test/auth/callback",
    });
    await expect(external.complete({
      state: signInTransaction.state,
      verifier: async () => ({
        issuer: "https://issuer.example.test",
        nonce: signInTransaction.nonce,
        subject: "external-subject-1",
      }),
    })).resolves.toEqual({ principalId: "principal-1" });
    const linkedIdentities = await external.list(createPublicCursorQuery({}));
    expect(linkedIdentities.items).toEqual([
      expect.objectContaining({
        issuer: "https://issuer.example.test",
        principalId: "principal-1",
        revokedAt: null,
      }),
    ]);

    const stored = await dataSource.query(
      'SELECT * FROM "oauth_external_identity"',
    ) as unknown[];
    expect(JSON.stringify(stored)).not.toContain("external-subject-1");
    await external.revoke(linkedIdentities.items[0]!.externalIdentityId);
    await expect(external.list(createPublicCursorQuery({}))).resolves
      .toMatchObject({
        items: [expect.objectContaining({ revokedAt: expect.any(String) })],
      });
  });

  test("serves code with PKCE, client credentials, JWTs, discovery, UserInfo, rotation, and reuse revocation", async () => {
    const clientOrigin = "https://client.example.test";
    const resourceAudience = "https://api.reserbase.test";
    const clients = createOAuthClientRegistry({
      credentialProtectionKey,
      dataSource,
    });
    await clients.register({
      clientId: "public-client",
      clientType: "PUBLIC",
      redirectUris: [`${clientOrigin}/callback`],
      grantTypes: ["authorization_code", "refresh_token"],
      scopes: ["openid", "offline_access", "profile", "api:read"],
    });
    const serviceClient = await clients.register({
      clientId: "service-client",
      clientType: "CONFIDENTIAL",
      redirectUris: [],
      grantTypes: ["client_credentials"],
      scopes: ["api:read"],
    });
    const signingKeys = createOAuthSigningKeyService({
      credentialProtectionKey,
      dataSource,
    });
    await signingKeys.rotate({ overlapSeconds: 900 });

    let handler: (
      request: IncomingMessage,
      response: ServerResponse,
    ) => void = (_request, response) => {
      response.statusCode = 503;
      response.end();
    };
    const server = createServer((request, response) => {
      Promise.resolve(handler(request, response)).catch((error: unknown) => {
        response.statusCode = 500;
        response.end(error instanceof Error
          ? `${error.stack}\nCause: ${String(error.cause)}\n`
          + `Nested cause: ${String(
            error.cause instanceof Error ? error.cause.cause : undefined,
          )}`
          : String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("OAuth test server did not bind a TCP port.");
    }
    closeServer = () => new Promise((resolve, reject) => server.close(
      (error) => error === undefined ? resolve() : reject(error),
    ));
    const issuer = `http://127.0.0.1:${address.port}`;
    const protocol = await createOAuthOidcProvider({
      accountClaims: async (principalId) => ({
        sub: principalId,
        credential_id: "oauth-login-credential-1",
        name: "Principal One",
        permission_version: 0,
      }),
      credentialProtectionKey,
      dataSource,
      issuer,
      resourceAudience,
      resourceScopes: ["api:read"],
    });
    const fetchDiscoveryResponse = await protocol.handle(new Request(
      `${issuer}/.well-known/openid-configuration`,
    ));
    expect(fetchDiscoveryResponse.status).toBe(200);
    await expect(fetchDiscoveryResponse.json()).resolves.toMatchObject({
      issuer,
    });
    handler = async (incoming, outgoing) => {
      const request = await webRequest(incoming, issuer);
      const interactionMatch = /^\/interaction\/([^/?]+)$/u.exec(
        new URL(request.url).pathname,
      );
      if (interactionMatch !== null) {
        const interactionId = interactionMatch[1]!;
        const description = await protocol.interactions.describe({
          interactionId,
          request,
        });
        outgoing.setHeader(
          "x-reserbase-test-prompt",
          description.kind === "SIGN_IN" ? "login" : "consent",
        );
        await sendWebResponse(await protocol.interactions.finish({
          approved: true,
          interactionId,
          principalId: "principal-1",
          request,
        }), outgoing);
        return;
      }
      await sendWebResponse(await protocol.handle(request), outgoing);
    };

    const discoveryResponse = await fetch(
      `${issuer}/.well-known/openid-configuration`,
    );
    expect(discoveryResponse.status).toBe(200);
    const discovery = await discoveryResponse.json() as Record<string, unknown>;
    expect(discovery.issuer).toBe(issuer);
    expect(discovery.grant_types_supported).toEqual(expect.arrayContaining([
      "authorization_code",
      "refresh_token",
      "client_credentials",
    ]));
    expect(discovery.grant_types_supported).not.toEqual(expect.arrayContaining([
      "implicit",
      "password",
    ]));
    expect(discovery).not.toHaveProperty("registration_endpoint");

    const verifier = randomBytes(48).toString("base64url");
    const authorize = new URL("/auth", issuer);
    authorize.search = form({
      client_id: "public-client",
      code_challenge: base64UrlSha256(verifier),
      code_challenge_method: "S256",
      nonce: randomBytes(16).toString("base64url"),
      redirect_uri: `${clientOrigin}/callback`,
      resource: resourceAudience,
      response_type: "code",
      scope: "openid offline_access api:read",
    }).toString();
    const callback = await followAuthorization(authorize.href, clientOrigin);
    expect(callback.searchParams.get("error")).toBeNull();
    const code = callback.searchParams.get("code");
    expect(code).toEqual(expect.any(String));

    const tokenResponse = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        client_id: "public-client",
        code: code!,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: `${clientOrigin}/callback`,
        resource: resourceAudience,
      }),
    });
    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.headers.get("cache-control")).toContain("no-store");
    const tokens = await tokenResponse.json() as Record<string, string>;
    const access = decodeJwt(tokens.access_token!);
    const id = decodeJwt(tokens.id_token!);
    expect(access.payload).toMatchObject({
      aud: resourceAudience,
      credential_id: expect.any(String),
      iss: issuer,
      permission_version: 0,
      sub: "principal-1",
    });
    expect(access.payload.exp).toEqual(expect.any(Number));
    expect(access.payload.credential_id).toBe(access.payload.jti);
    await expect(verifyBearerAccessToken(tokens.access_token!, {
      audience: resourceAudience,
      credentialProtectionKey,
      dataSource,
      issuer,
    })).resolves.toMatchObject({
      principalId: "principal-1",
      scope: "api:read",
      sessionOrCredentialId: access.payload.jti,
    });
    expect(id.payload).toMatchObject({
      aud: "public-client",
      credential_id: "oauth-login-credential-1",
      iss: issuer,
      permission_version: 0,
      sub: "principal-1",
    });
    expect(tokens.refresh_token).toEqual(expect.any(String));

    const rotateResponse = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        client_id: "public-client",
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token!,
        resource: resourceAudience,
      }),
    });
    expect(rotateResponse.status).toBe(200);
    const rotated = await rotateResponse.json() as Record<string, string>;
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

    const reuseResponse = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        client_id: "public-client",
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token!,
        resource: resourceAudience,
      }),
    });
    expect(reuseResponse.status).toBe(400);
    await expect(reuseResponse.json()).resolves.toMatchObject({
      error: "invalid_grant",
    });
    const familyResponse = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        client_id: "public-client",
        grant_type: "refresh_token",
        refresh_token: rotated.refresh_token!,
        resource: resourceAudience,
      }),
    });
    expect(familyResponse.status).toBe(400);

    const userInfoVerifier = randomBytes(48).toString("base64url");
    const userInfoAuthorize = new URL("/auth", issuer);
    userInfoAuthorize.search = form({
      client_id: "public-client",
      code_challenge: base64UrlSha256(userInfoVerifier),
      code_challenge_method: "S256",
      nonce: randomBytes(16).toString("base64url"),
      redirect_uri: `${clientOrigin}/callback`,
      response_type: "code",
      scope: "openid profile",
    }).toString();
    const userInfoCallback = await followAuthorization(
      userInfoAuthorize.href,
      clientOrigin,
    );
    const userInfoCode = userInfoCallback.searchParams.get("code");
    expect(userInfoCode).toEqual(expect.any(String));
    const userInfoTokenResponse = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        client_id: "public-client",
        code: userInfoCode!,
        code_verifier: userInfoVerifier,
        grant_type: "authorization_code",
        redirect_uri: `${clientOrigin}/callback`,
      }),
    });
    const userInfoTokenBody = await userInfoTokenResponse.text();
    expect(
      userInfoTokenResponse.status,
      userInfoTokenBody,
    ).toBe(200);
    const userInfoTokens = JSON.parse(userInfoTokenBody) as Record<
      string,
      string
    >;
    expect(userInfoTokens.access_token.split(".")).toHaveLength(1);
    const userInfoResponse = await fetch(`${issuer}/me`, {
      headers: { authorization: `Bearer ${userInfoTokens.access_token}` },
    });
    const userInfoBody = await userInfoResponse.text();
    expect(
      userInfoResponse.status,
      userInfoBody,
    ).toBe(200);
    expect(JSON.parse(userInfoBody)).toMatchObject({
      name: "Principal One",
      sub: "principal-1",
    });

    const basic = Buffer.from(
      `service-client:${serviceClient.clientSecret}`,
      "utf8",
    ).toString("base64");
    const serviceResponse = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form({
        grant_type: "client_credentials",
        resource: resourceAudience,
        scope: "api:read",
      }),
    });
    expect(serviceResponse.status).toBe(200);
    const serviceTokens = await serviceResponse.json() as Record<string, string>;
    expect(decodeJwt(serviceTokens.access_token!).payload).toMatchObject({
      aud: resourceAudience,
      iss: issuer,
      sub: "service-client",
    });

    const jwksResponse = await fetch(`${issuer}/jwks`);
    const jwks = await jwksResponse.json() as {
      keys: Array<Record<string, unknown>>;
    };
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).not.toHaveProperty("d");
    expect(verifiesEs256Jwt(
      tokens.access_token!,
      jwks.keys[0] as JsonWebKey,
    )).toBe(true);
    expect(verifiesEs256Jwt(
      tokens.id_token!,
      jwks.keys[0] as JsonWebKey,
    )).toBe(true);

    const invalidRedirect = new URL("/auth", issuer);
    invalidRedirect.search = form({
      client_id: "public-client",
      code_challenge: base64UrlSha256(verifier),
      code_challenge_method: "S256",
      redirect_uri: `${clientOrigin}/callback/`,
      response_type: "code",
      scope: "openid",
    }).toString();
    const invalidResponse = await fetch(invalidRedirect, { redirect: "manual" });
    expect(invalidResponse.status).toBe(400);
    expect(invalidResponse.headers.get("location")).toBeNull();

    const registrationResponse = await fetch(`${issuer}/reg`, {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json" },
    });
    expect(registrationResponse.status).toBe(404);

    const passwordGrantResponse = await fetch(`${issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        client_id: "public-client",
        grant_type: "password",
        password: "must-not-be-accepted",
        username: "principal-1",
      }),
    });
    expect(passwordGrantResponse.status).toBe(400);
    await expect(passwordGrantResponse.json()).resolves.toMatchObject({
      error: "unsupported_grant_type",
    });
  }, 30_000);
});
