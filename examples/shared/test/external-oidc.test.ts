import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

import { createExternalIdentityService } from "@reserbase/auth";
import { createRemoteJWKSet, jwtVerify } from "jose";
import Provider, { type JWK } from "oidc-provider";
import { expect, onTestFinished, test, vi } from "vitest";

import { createExampleProductionHost } from "../src/production-host.js";

const clientId = "fixture-oidc-client";
const providerId = "fixture-oidc";
const otherProviderId = "other-oidc";
const subject = "upstream-user";
const principalId = "linked-user";
const organizationId = "linked-organization";

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  onTestFinished(() => new Promise<void>((resolve, reject) => server.close(
    (error) => error === undefined ? resolve() : reject(error),
  )));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Loopback server has no TCP port.");
  return `http://127.0.0.1:${address.port}`;
}

function serveProvider(server: Server, issuer: string, redirectUri: string, signingKey: JWK) {
  const provider = new Provider(issuer, {
    clients: [{
      client_id: clientId,
      grant_types: ["authorization_code"],
      id_token_signed_response_alg: "ES256",
      redirect_uris: [redirectUri],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }],
    cookies: { keys: [randomBytes(32).toString("base64url")] },
    features: { devInteractions: { enabled: false } },
    async findAccount(_ctx, accountId) {
      if (accountId !== subject) return undefined;
      return { accountId, async claims() { return { sub: subject }; } };
    },
    jwks: { keys: [signingKey] },
    pkce: { required: () => true },
  });
  const protocol = provider.callback();
  server.on("request", (request, response) => {
    if (!request.url?.startsWith("/interaction/")) {
      protocol(request, response);
      return;
    }
    void (async () => {
      const { prompt } = await provider.interactionDetails(request, response);
      if (prompt.name === "login") {
        await provider.interactionFinished(request, response, { login: { accountId: subject } });
      } else if (prompt.name === "consent") {
        const grant = new provider.Grant({ accountId: subject, clientId });
        grant.addOIDCScope("openid");
        await provider.interactionFinished(request, response, { consent: { grantId: await grant.save() } });
      } else {
        throw new Error(`Unexpected fixture prompt ${prompt.name}`);
      }
    })().catch((error: unknown) => {
      response.statusCode = 500;
      response.end(String(error));
    });
  });
}

async function authorizationCode(issuer: string, redirectUri: string, state: string, nonce: string) {
  const verifier = randomBytes(32).toString("base64url");
  let url = new URL("/auth", issuer);
  url.search = new URLSearchParams({
    client_id: clientId,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    nonce,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid",
    state,
  }).toString();
  const cookies = new Map<string, string>();
  for (let step = 0; step < 8; step += 1) {
    const response = await fetch(url, {
      headers: { cookie: [...cookies.values()].join("; ") },
      redirect: "manual",
    });
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0]!;
      cookies.set(pair.split("=", 1)[0]!, pair);
    }
    expect(response.status, await response.text()).toBe(303);
    url = new URL(response.headers.get("location")!, url);
    if (`${url.origin}${url.pathname}` === redirectUri) {
      const code = url.searchParams.get("code");
      const callbackState = url.searchParams.get("state");
      expect(url.searchParams.get("error")).toBeNull();
      expect(callbackState).toBe(state);
      if (code === null || callbackState === null) throw new Error("OpenID callback is incomplete.");
      return { code, callbackState, verifier };
    }
    expect(url.origin).toBe(issuer);
  }
  throw new Error("OpenID provider did not reach the registered callback.");
}

test("binds a verified loopback OpenID Connect callback to an eligible linked principal", async () => {
  const relyingParty = createServer();
  const trustedProvider = createServer();
  const foreignProvider = createServer();
  const origin = await listen(relyingParty);
  const issuer = await listen(trustedProvider);
  const foreignIssuer = await listen(foreignProvider);
  const redirectUri = `${origin}/external/callback`;
  const credentialProtectionKey = randomBytes(32);
  const host = createExampleProductionHost({
    scenario: "meeting-room",
    env: {
      RESERBASE_PUBLIC_ORIGIN: origin,
      RESERBASE_CREDENTIAL_PROTECTION_KEY: credentialProtectionKey.toString("base64url"),
    },
    externalProviders: [providerId, otherProviderId].map((id) => ({ id, label: id, href: `/external/${id}` })),
  });
  onTestFinished(async () => {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
  });
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  // A shared fixture key isolates the issuer check from the signature check.
  const signingKey = { ...privateKey.export({ format: "jwk" }), alg: "ES256", kid: "fixture-key", use: "sig" };
  serveProvider(trustedProvider, issuer, redirectUri, signingKey);
  serveProvider(foreignProvider, foreignIssuer, redirectUri, signingKey);
  const keySet = createRemoteJWKSet(new URL("/jwks", issuer));
  const organizationPath = `${host.publicMountPaths.apiPath}/organization`;
  relyingParty.on("request", (incoming, outgoing) => {
    void host.next.GET(new Request(new URL(incoming.url!, origin), {
      headers: { cookie: incoming.headers.cookie ?? "" },
    })).then(async (response) => {
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    }).catch((error: unknown) => {
      outgoing.statusCode = 500;
      outgoing.end(String(error));
    });
  });

  await host.migrateDataSource();
  await host.authAdapter.identity.createUser({ principalId });
  await host.dataSource.getRepository("ReserbaseOrganization").insert({
    displayName: "Linked organization", organizationId, state: "ACTIVE",
  });
  await host.dataSource.getRepository("ReserbaseMembership").insert({
    membershipId: "linked-membership", organizationId, principalId,
    permissionIds: ["reserbase.organization.read"], roles: ["CUSTOMER"], state: "ACTIVE",
  });
  await createExternalIdentityService({ credentialProtectionKey, dataSource: host.dataSource })
    .link({ issuer, principalId, subject });

  const start = () => host.externalSignIn.begin({ providerId, redirectUri });
  let eligible = false;
  const authorize = vi.fn(async (linked: { principalId: string }) =>
    linked.principalId === principalId && eligible ? { organizationId } : undefined);
  async function complete(
    { state, nonce }: Awaited<ReturnType<typeof start>>,
    options: { providerId?: string; tokenIssuer?: string; wrongNonce?: boolean; wrongState?: boolean } = {},
  ) {
    const tokenIssuer = options.tokenIssuer ?? issuer;
    const { callbackState, code, verifier } = await authorizationCode(
      tokenIssuer, redirectUri, state, options.wrongNonce ? "unrelated-nonce" : nonce,
    );
    return host.externalSignIn.complete({
      authorize,
      providerId: options.providerId ?? providerId,
      redirectUri,
      state: options.wrongState ? randomBytes(32).toString("base64url") : callbackState,
      async verifier() {
        const response = await fetch(new URL("/token", tokenIssuer), {
          method: "POST",
          body: new URLSearchParams({
            client_id: clientId, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirectUri,
          }),
          redirect: "error",
        });
        if (!response.ok) throw new Error(`Fixture token exchange failed (${response.status}).`);
        const { id_token: token } = await response.json() as { id_token: string };
        const { payload } = await jwtVerify(token, keySet, {
          algorithms: ["ES256"],
          audience: clientId,
          issuer,
          requiredClaims: ["exp", "iat", "nonce", "sub"],
        });
        if (typeof payload.nonce !== "string" || !payload.iss || !payload.sub) {
          throw new Error("ID token has invalid identity claims.");
        }
        return { issuer: payload.iss, nonce: payload.nonce, subject: payload.sub };
      },
    });
  }

  const organization = new URL(organizationPath, origin);
  const anonymous = await fetch(organization);
  expect(anonymous.ok, await anonymous.text()).toBe(false);
  const transaction = await start();
  for (const options of [{ wrongState: true }, { providerId: otherProviderId }, { wrongNonce: true }]) {
    await expect(complete(transaction, options)).rejects.toThrow("External identity transaction is invalid.");
  }
  await expect(complete(transaction, { tokenIssuer: foreignIssuer })).rejects.toMatchObject({
    claim: "iss", code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
  });
  expect(authorize).not.toHaveBeenCalled();
  await expect(complete(await start())).rejects.toThrow("The external identity cannot sign in.");
  expect(authorize).toHaveBeenCalledExactlyOnceWith({ principalId });
  const sessions = host.dataSource.getRepository("ReserbaseAuthSession");
  expect(await sessions.countBy({ principalId })).toBe(0);

  eligible = true;
  const session = await complete(transaction);
  await expect(complete(transaction)).rejects.toThrow("External identity transaction is invalid.");
  const response = await fetch(organization, {
    headers: { cookie: `__Host-reserbase_session=${session.token}` },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ organizationId });
  expect(await sessions.countBy({ principalId, source: "EXTERNAL" })).toBe(1);
}, 30_000);
