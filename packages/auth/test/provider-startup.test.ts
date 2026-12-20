import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

import Provider, { type AdapterPayload } from "oidc-provider";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "../../typeorm/src/index.js";
import {
  createAuthAdapter,
} from "../src/index.js";
import { createOAuthClientRegistry } from "../src/oauth/client-registry.js";
import { createOAuthFetchHandler } from "../src/oauth/fetch-handler.js";
import { createOAuthOidcProvider } from "../src/oauth/protocol-handler.js";
import { createOAuthSigningKeyService } from "../src/oauth/signing-keys.js";

function codeChallenge(verifier: string) {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

function authorizationRequest(
  issuer: string,
  clientId: string,
  redirectUri: string,
  resourceAudience: string,
) {
  const url = new URL(`${issuer.replace(/\/$/u, "")}/auth`);
  const verifier = randomBytes(48).toString("base64url");
  url.search = new URLSearchParams({
    client_id: clientId,
    code_challenge: codeChallenge(verifier),
    code_challenge_method: "S256",
    redirect_uri: redirectUri,
    resource: resourceAudience,
    response_type: "code",
    scope: "openid api:read",
  }).toString();
  return new Request(url, { redirect: "manual" });
}

function clientCredentialsRequest(
  issuer: string,
  clientId: string,
  clientSecret: string,
  resourceAudience = liveAudience,
) {
  return new Request(new URL(`${issuer.replace(/\/$/u, "")}/token`), {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`)
        .toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      resource: resourceAudience,
      scope: "api:read",
    }),
  });
}

const liveAudience = "https://api-live.reserbase.test";
const liveRedirectUri = "https://client-live.reserbase.test/callback";

function liveProviderOptions(
  dataSource: DataSource,
  credentialProtectionKey: Uint8Array,
  issuer = "https://auth-live.reserbase.test",
) {
  return {
    accountClaims: async (principalId: string) => ({ sub: principalId }),
    credentialProtectionKey,
    dataSource,
    issuer,
    resourceAudience: liveAudience,
    resourceScopes: ["api:read"],
  } as const;
}

async function startProtocolHost(
  createProtocol: (issuer: string) => Promise<Awaited<
    ReturnType<typeof createOAuthOidcProvider>
  >>,
) {
  let issuer: string | undefined;
  let handle: ((request: Request) => Promise<Response>) | undefined;
  const server = createServer((request, response) => {
    if (handle === undefined || issuer === undefined) {
      response.statusCode = 503;
      response.end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const webRequest = new Request(`${issuer}${request.url ?? "/"}`, {
        method: request.method,
        headers: request.headers as HeadersInit,
        ...(body.length === 0 ? {} : { body }),
      });
      void handle!(webRequest).then(async (webResponse) => {
        response.statusCode = webResponse.status;
        webResponse.headers.forEach((value, name) => {
          response.setHeader(name, value);
        });
        response.end(Buffer.from(await webResponse.arrayBuffer()));
      }).catch((error: unknown) => {
        response.statusCode = 500;
        response.end(error instanceof Error ? error.message : String(error));
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new TypeError("OAuth test server address is unavailable.");
  }
  issuer = `http://127.0.0.1:${address.port}`;
  const protocol = await createProtocol(issuer);
  handle = protocol.handle;
  return Object.freeze({
    issuer,
    protocol,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
    }),
  });
}

describe("oidc-provider startup with shared TypeORM persistence", () => {
  let dataSource: DataSource;
  const credentialProtectionKey = randomBytes(32);

  beforeEach(async () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "provider_" }),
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
  });

  afterEach(async () => {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  });

  test.each(["public-client", "signing-key"] as const)(
    "observes a competing bootstrap commit after serialization failure (%s)",
    async (kind) => {
      const bootstrap = (source: DataSource) => kind === "public-client"
        ? createOAuthClientRegistry({ credentialProtectionKey, dataSource: source })
          .ensurePublicClient({
            clientId: "concurrent-bootstrap-client",
            clientType: "PUBLIC",
            redirectUris: [liveRedirectUri],
            grantTypes: ["authorization_code"],
            scopes: ["openid"],
          })
        : createOAuthSigningKeyService({ credentialProtectionKey, dataSource: source })
          .ensureProviderSigningKey();
      const winner = Object.create(dataSource) as DataSource;
      winner.transaction = dataSource.transaction.bind(dataSource);
      const failure = Object.assign(new Error("Serialization conflict"), { code: "40001" });
      const attempts = vi.spyOn(dataSource, "transaction").mockRejectedValue(failure);
      const committed = new Promise<void>((resolve, reject) => {
        setImmediate(() => { void bootstrap(winner).then(() => resolve(), reject); });
      });
      try {
        await bootstrap(dataSource);
        await committed;
        expect(attempts.mock.calls.length).toBeLessThanOrEqual(3);
        expect(await dataSource.getRepository(kind === "public-client"
          ? "ReserbaseOAuthClient"
          : "ReserbaseOAuthSigningKey").count()).toBe(1);
      } finally {
        attempts.mockRestore();
        await committed;
      }
    },
  );

  test.each(["public-client", "signing-key"] as const)(
    "retains the three-attempt bootstrap bound when no competing commit appears (%s)",
    async (kind) => {
      const failure = Object.assign(new Error("Serialization conflict"), { code: "40001" });
      const attempts = vi.spyOn(dataSource, "transaction").mockRejectedValue(failure);
      try {
        const pending = kind === "public-client"
          ? createOAuthClientRegistry({ credentialProtectionKey, dataSource })
            .ensurePublicClient({
              clientId: "uncommitted-bootstrap-client",
              clientType: "PUBLIC",
              redirectUris: [liveRedirectUri],
              grantTypes: ["authorization_code"],
              scopes: ["openid"],
            })
          : createOAuthSigningKeyService({ credentialProtectionKey, dataSource })
            .ensureProviderSigningKey();
        await expect(pending).rejects.toBe(failure);
        expect(attempts).toHaveBeenCalledTimes(3);
      } finally {
        attempts.mockRestore();
      }
    },
  );

  test("starts real providers with a deterministic public client and reloads their records", async () => {
    const {
      createProtocolProvider,
      protocolAdapterDataSource,
    } = await import("../src/protocol-provider.js");
    const options = {
      credentialProtectionKey,
      dataSource,
      issuer: "https://auth.reserbase.test",
      publicClients: [{
        clientId: "reserbase-public-test-client",
        redirectUris: ["https://client.reserbase.test/callback"],
      }],
    } as const;

    const provider = createProtocolProvider(options);
    const reloadedProvider = createProtocolProvider(options);

    expect(provider).toBeInstanceOf(Provider);
    expect(reloadedProvider).toBeInstanceOf(Provider);
    await expect(provider.Client.find("reserbase-public-test-client"))
      .resolves.toMatchObject({
        clientId: "reserbase-public-test-client",
        grantTypes: ["authorization_code"],
        redirectUris: ["https://client.reserbase.test/callback"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "none",
      });
    expect(protocolAdapterDataSource(provider.AuthorizationCode.adapter))
      .toBe(dataSource);
    expect(protocolAdapterDataSource(reloadedProvider.AuthorizationCode.adapter))
      .toBe(dataSource);

    const codePayload: AdapterPayload = {
      accountId: "principal-1",
      grantId: "grant-1",
      jti: "authorization-code-1",
    };
    const refreshPayload: AdapterPayload = {
      accountId: "principal-1",
      grantId: "grant-1",
      jti: "refresh-token-1",
    };
    await provider.AuthorizationCode.adapter.upsert(
      "authorization-code-1",
      codePayload,
      300,
    );
    await provider.RefreshToken.adapter.upsert(
      "refresh-token-1",
      refreshPayload,
      300,
    );

    await expect(
      reloadedProvider.AuthorizationCode.adapter.find("authorization-code-1"),
    ).resolves.toEqual(codePayload);

    await reloadedProvider.AuthorizationCode.adapter.consume(
      "authorization-code-1",
    );
    await expect(provider.AuthorizationCode.adapter.find("authorization-code-1"))
      .resolves.toMatchObject({
        ...codePayload,
        consumed: expect.any(Number),
      });

    await reloadedProvider.AuthorizationCode.adapter.revokeByGrantId("grant-1");
    await expect(provider.AuthorizationCode.adapter.find("authorization-code-1"))
      .resolves.toBeUndefined();
    await expect(provider.RefreshToken.adapter.find("refresh-token-1"))
      .resolves.toBeUndefined();
  });

  test("keeps real v9 Interaction session credentials out of SQLite", async () => {
    const { createProtocolProvider } = await import(
      "../src/protocol-provider.js"
    );
    const options = {
      credentialProtectionKey,
      dataSource,
      issuer: "https://auth.reserbase.test",
      publicClients: [{
        clientId: "reserbase-public-test-client",
        redirectUris: ["https://client.reserbase.test/callback"],
      }],
    } as const;
    const provider = createProtocolProvider(options);
    const sessionCookie = "real-v9-session-cookie-marker";
    const sessionUid = "real-v9-session-uid-marker";
    const interactionId = "real-v9-interaction-id-marker";
    const session = new provider.Session({
      accountId: "principal-real-v9",
      jti: sessionCookie,
      uid: sessionUid,
    });
    await session.save(300);
    const interaction = new provider.Interaction(interactionId, {
      cid: "interaction-correlation-1",
      params: {
        client_id: "reserbase-public-test-client",
        redirect_uri: "https://client.reserbase.test/callback",
        response_type: "code",
        scope: "openid",
      },
      prompt: {
        details: {},
        name: "login",
        reasons: ["no_session"],
      },
      returnTo: "https://auth.reserbase.test/interaction/resume",
      session,
    });
    await interaction.save(300);

    const rows = await dataSource.query(
      'SELECT * FROM "provider_protocol_record" WHERE "model" = ?',
      ["Interaction"],
    ) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(sessionCookie);
    expect(JSON.stringify(rows)).not.toContain(sessionUid);
    expect(JSON.stringify(rows)).not.toContain(interactionId);

    const reloadedProvider = createProtocolProvider(options);
    await expect(reloadedProvider.Interaction.find(interactionId))
      .resolves.toMatchObject({
        cid: "interaction-correlation-1",
        jti: interactionId,
        params: {
          client_id: "reserbase-public-test-client",
          redirect_uri: "https://client.reserbase.test/callback",
          response_type: "code",
          scope: "openid",
        },
        prompt: {
          details: {},
          name: "login",
          reasons: ["no_session"],
        },
        returnTo: "https://auth.reserbase.test/interaction/resume",
        session: {
          accountId: "principal-real-v9",
          cookie: sessionCookie,
          uid: sessionUid,
        },
      });
  });

  test("applies a committed OAuth client creation to live authorization and token endpoints", async () => {
    const host = await startProtocolHost((issuer) => createOAuthOidcProvider(
      liveProviderOptions(dataSource, credentialProtectionKey, issuer),
    ));
    const management = createOAuthClientRegistry({
      credentialProtectionKey,
      dataSource,
    });
    const created = await management.register({
      clientId: "live-created-client",
      clientType: "CONFIDENTIAL",
      redirectUris: [liveRedirectUri],
      grantTypes: ["authorization_code", "client_credentials"],
      scopes: ["openid", "api:read"],
    });

    try {
      const authorization = await fetch(authorizationRequest(
        host.issuer,
        created.clientId,
        liveRedirectUri,
        liveAudience,
      ));
      const token = await fetch(clientCredentialsRequest(
        host.issuer,
        created.clientId,
        created.clientSecret!,
      ));

      const tokenBody = await token.text();
      expect.soft(authorization.status).toBe(303);
      const location = authorization.headers.get("location");
      expect.soft(location === null ? null : new URL(
        location,
        host.issuer,
      ).href).toEqual(
        expect.stringMatching(
          new RegExp(
            `^${host.issuer.replaceAll(".", "\\.")}\/interaction\/`,
            "u",
          ),
        ),
      );
      expect.soft(token.status, tokenBody).toBe(200);
    } finally {
      await host.close();
    }
  }, 20_000);

  test("serves protocol POST endpoints beneath an issuer mount path", async () => {
    const origin = "https://auth-live.reserbase.test";
    const issuer = `${origin}/oauth`;
    const management = createOAuthClientRegistry({
      credentialProtectionKey,
      dataSource,
    });
    const created = await management.register({
      clientId: "mounted-live-client",
      clientType: "CONFIDENTIAL",
      redirectUris: [],
      grantTypes: ["client_credentials"],
      scopes: ["api:read"],
    });
    const protocol = await createOAuthOidcProvider({
      ...liveProviderOptions(dataSource, credentialProtectionKey, issuer),
      publicOrigin: origin,
      resourceAudience: `${origin}/api/reserbase/v1`,
    });

    const response = await protocol.handle(clientCredentialsRequest(
      issuer,
      created.clientId,
      created.clientSecret!,
      `${origin}/api/reserbase/v1`,
    ));

    const responseBody = await response.text();
    expect(response.status, responseBody).toBe(200);
    expect(
      typeof (JSON.parse(responseBody) as Readonly<Record<string, unknown>>)
        .access_token,
    ).toBe("string");
  });

  test("applies a committed OAuth client revocation to live authorization and token endpoints", async () => {
    const management = createOAuthClientRegistry({
      credentialProtectionKey,
      dataSource,
    });
    const created = await management.register({
      clientId: "live-revoked-client",
      clientType: "CONFIDENTIAL",
      redirectUris: [liveRedirectUri],
      grantTypes: ["authorization_code", "client_credentials"],
      scopes: ["openid", "api:read"],
    });
    const host = await startProtocolHost((issuer) => createOAuthOidcProvider(
      liveProviderOptions(dataSource, credentialProtectionKey, issuer),
    ));

    await expect(management.revoke(created.clientId)).resolves.toBe(true);
    try {
      const [authorization, token] = await Promise.all([
        fetch(authorizationRequest(
          host.issuer,
          created.clientId,
          liveRedirectUri,
          liveAudience,
        )),
        fetch(clientCredentialsRequest(
          host.issuer,
          created.clientId,
          created.clientSecret!,
        )),
      ]);

      expect.soft(authorization.status).toBe(400);
      expect.soft(token.status, await token.text()).toBe(401);
    } finally {
      await host.close();
    }
  }, 20_000);

  test("publishes a committed signing-key rotation through the live JWKS endpoint", async () => {
    const management = createOAuthSigningKeyService({
      credentialProtectionKey,
      dataSource,
    });
    const first = await management.rotate({ overlapSeconds: 900 });
    const protocol = await createOAuthOidcProvider(
      liveProviderOptions(dataSource, credentialProtectionKey),
    );

    const second = await management.rotate({ overlapSeconds: 900 });
    const response = await protocol.handle(new Request(
      "https://auth-live.reserbase.test/jwks",
    ));
    const jwks = await response.json() as Readonly<{
      keys: readonly Readonly<{ kid?: string; d?: string }>[];
    }>;

    expect(response.status).toBe(200);
    expect(jwks.keys.map(({ kid }) => kid)).toEqual([
      second.keyId,
      first.keyId,
    ]);
    expect(jwks.keys.every((key) => key.d === undefined)).toBe(true);
  });

  test("shares a bounded post-refresh snapshot across concurrent protocol requests", async () => {
    const protocol = await createOAuthOidcProvider(
      liveProviderOptions(dataSource, credentialProtectionKey),
    );
    const transaction = vi.spyOn(dataSource, "transaction");

    const responses = await Promise.all(Array.from({ length: 12 }, () => (
      protocol.handle(new Request(
        "https://auth-live.reserbase.test/.well-known/openid-configuration",
      ))
    )));

    expect(responses.every(({ status }) => status === 200)).toBe(true);
    expect(transaction).toHaveBeenCalledTimes(2);

    const unavailable = new Error("expected provider configuration failure");
    transaction.mockRejectedValueOnce(unavailable);
    const failed = await Promise.allSettled(Array.from({ length: 8 }, () => (
      protocol.handle(new Request(
        "https://auth-live.reserbase.test/.well-known/openid-configuration",
      ))
    )));
    expect(failed).toEqual(Array.from({ length: 8 }, () => ({
      status: "rejected",
      reason: unavailable,
    })));
    expect(transaction).toHaveBeenCalledTimes(3);

    await expect(protocol.handle(new Request(
      "https://auth-live.reserbase.test/.well-known/openid-configuration",
    ))).resolves.toMatchObject({ status: 200 });
    expect(transaction).toHaveBeenCalledTimes(4);
  });

  test("accepts callback-only ServerResponse.end overloads", async () => {
    const handle = createOAuthFetchHandler({
      callback() {
        return (_request, response) => {
          response.statusCode = 204;
          response.end(() => undefined);
        };
      },
    } as Provider, "https://auth-live.reserbase.test");

    const response = await handle(new Request(
      "https://auth-live.reserbase.test/callback-only",
    ));

    expect(response.status).toBe(204);
    await expect(response.text()).resolves.toBe("");
  });

  test("publishes discovery URLs using the configured issuer behind an ingress", async () => {
    const publicOrigin = "https://auth.reserbase.test:8443";
    const issuer = `${publicOrigin}/oauth`;
    const adapter = createAuthAdapter({
      credentialProtectionKey,
      dataSource,
      issuer,
      publicClients: [],
      publicOrigin,
    });
    const response = await adapter.oauth.handle(new Request(
      `${issuer}/.well-known/openid-configuration`,
      { headers: {
        host: "auth-service.example.test:8080",
        forwarded: "host=ingress.example.test;proto=http",
        "x-forwarded-host": "ingress.example.test",
        "x-forwarded-proto": "http",
      } },
    ));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      issuer,
      authorization_endpoint: `${issuer}/auth`,
      token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/me`,
      jwks_uri: `${issuer}/jwks`,
      revocation_endpoint: `${issuer}/token/revocation`,
      end_session_endpoint: `${issuer}/session/end`,
    });
    await expect(adapter.oauth.handle(new Request(
      "https://ingress.example.test/oauth/.well-known/openid-configuration",
      { headers: { host: "auth.reserbase.test:8443" } },
    ))).rejects.toThrow("OAuth request origin does not match the issuer.");
  });

  test("rejects an issuer outside the configured public origin during startup", async () => {
    await expect(createOAuthOidcProvider({
      ...liveProviderOptions(dataSource, credentialProtectionKey),
      publicOrigin: "https://public.reserbase.test",
    })).rejects.toThrow(
      "OAUTH_ISSUER_PUBLIC_ORIGIN_MISMATCH",
    );
    await expect(createOAuthOidcProvider({
      ...liveProviderOptions(dataSource, credentialProtectionKey),
      publicOrigin: "https://auth-live.reserbase.test",
      resourceAudience: "https://auth-live.reserbase.test:443/api",
    })).rejects.toThrow("OAUTH_RESOURCE_AUDIENCE_INVALID");
  });

  test("rejects stale seeded public-client metadata before provider startup", async () => {
    const clients = createOAuthClientRegistry({
      credentialProtectionKey,
      dataSource,
    });
    await clients.register({
      clientId: "seeded-reference-public",
      clientType: "PUBLIC",
      redirectUris: ["http://localhost:3000/auth/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
      scopes: ["openid", "offline_access", "profile", "api:read"],
    });
    const adapter = createAuthAdapter({
      credentialProtectionKey,
      dataSource,
      issuer: "http://127.0.0.1:40123/api/reserbase/auth",
      publicClients: [{
        clientId: "seeded-reference-public",
        redirectUris: ["http://127.0.0.1:40123/auth/callback"],
      }],
      publicOrigin: "http://127.0.0.1:40123",
      resourceAudience: "http://127.0.0.1:40123/api/reserbase/v1",
      resourceScopes: ["api:read"],
    });

    await expect(adapter.oauth.handle(new Request(
      "http://127.0.0.1:40123/api/reserbase/auth/"
        + ".well-known/openid-configuration",
    ))).rejects.toThrow("OAUTH_PUBLIC_CLIENT_CONFIGURATION_MISMATCH");

    await dataSource.getRepository("ReserbaseOAuthClient").update({
      clientId: "seeded-reference-public",
    }, {
      redirectUris: JSON.stringify([
        "http://127.0.0.1:40123/auth/callback",
      ]),
      updatedAt: new Date(),
    });
    await expect(adapter.oauth.handle(new Request(
      "http://127.0.0.1:40123/api/reserbase/auth/"
        + ".well-known/openid-configuration",
    ))).resolves.toMatchObject({ status: 200 });
  });

  test("rejects client writes that exceed live provider limits", async () => {
    const clients = createOAuthClientRegistry({
      credentialProtectionKey,
      dataSource,
    });
    await expect(clients.register({
      clientId: "oversized-client",
      clientType: "PUBLIC",
      redirectUris: [`https://client.example.test/${"a".repeat(65_536)}`],
      grantTypes: ["authorization_code"],
      scopes: ["openid"],
    })).rejects.toThrow(
      "OAuth provider client configuration exceeds its limit.",
    );

    const now = new Date();
    await dataSource.getRepository("ReserbaseOAuthClient").insert(
      Array.from({ length: 1_024 }, (_, index) => ({
        clientId: `bounded-client-${String(index).padStart(4, "0")}`,
        clientType: "PUBLIC",
        redirectUris: "[]",
        grantTypes: JSON.stringify(["refresh_token"]),
        scopes: JSON.stringify(["openid"]),
        clientSecretHash: null,
        protectedClientSecret: null,
        protectionKeyId: null,
        createdAt: now,
        updatedAt: now,
        revokedAt: null,
      })),
    );
    await expect(clients.register({
      clientId: "bounded-client-overflow",
      clientType: "PUBLIC",
      redirectUris: [],
      grantTypes: ["refresh_token"],
      scopes: ["openid"],
    })).rejects.toThrow(
      "OAuth provider client configuration exceeds its limit.",
    );
  });
});
