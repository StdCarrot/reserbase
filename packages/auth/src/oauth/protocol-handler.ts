import Provider from "oidc-provider";
import { createHmac } from "node:crypto";
import type { DataSource } from "typeorm";

import { createTypeormOidcAdapter } from "../typeorm-oidc-adapter.js";
import {
  createOAuthClientRegistry,
  type OAuthClientRegistry,
} from "./client-registry.js";
import {
  type OAuthAccountClaimsResolver,
} from "./claims.js";
import { createOAuthProviderConfiguration } from "./provider-config.js";
import {
  createOAuthSigningKeyService,
  type OAuthSigningKeyService,
} from "./signing-keys.js";
import { createOAuthFetchHandler } from "./fetch-handler.js";

export interface CreateOAuthOidcProviderOptions {
  readonly accountClaims: OAuthAccountClaimsResolver;
  readonly cookieKeys?: readonly string[];
  readonly credentialProtectionKey: Uint8Array;
  readonly dataSource: DataSource;
  readonly issuer: string;
  readonly resourceAudience: string;
  readonly resourceScopes: readonly string[];
}

function requireIssuer(value: string) {
  try {
    const issuer = new URL(value);
    if (
      (
        issuer.href !== value
        && !(issuer.pathname === "/" && issuer.href === `${value}/`)
      )
      || issuer.hash !== ""
      || issuer.search !== ""
      || (
        issuer.protocol !== "https:"
        && !(
          issuer.protocol === "http:"
          && (issuer.hostname === "127.0.0.1" || issuer.hostname === "localhost")
        )
      )
    ) {
      throw new TypeError();
    }
    return value;
  } catch {
    throw new TypeError("OAuth issuer is invalid.");
  }
}

export async function createOAuthOidcProvider(
  options: CreateOAuthOidcProviderOptions,
): Promise<Readonly<{
  clients: OAuthClientRegistry;
  handle(request: Request): Promise<Response>;
  provider: Provider;
  signingKeys: OAuthSigningKeyService;
}>> {
  if (!options.dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const issuer = requireIssuer(options.issuer);
  const clients = createOAuthClientRegistry(options);
  const signingKeys = createOAuthSigningKeyService(options);
  const providerClients = await clients.loadProviderClients();
  let jwks = await signingKeys.loadProviderJwks();
  if (jwks.keys.length === 0) {
    await signingKeys.rotate({ overlapSeconds: 15 * 60 });
    jwks = await signingKeys.loadProviderJwks();
  }
  const configuration = createOAuthProviderConfiguration({
    accountClaims: options.accountClaims,
    clients: providerClients,
    cookieKeys: options.cookieKeys ?? [
      createHmac("sha256", options.credentialProtectionKey)
        .update("reserbase/oauth-cookie-key/v1", "utf8")
        .digest("base64url"),
    ],
    jwks,
    resourceAudience: options.resourceAudience,
    resourceScopes: options.resourceScopes,
  });
  const provider = new Provider(issuer, {
    ...configuration,
    adapter: createTypeormOidcAdapter(
      options.dataSource,
      options.credentialProtectionKey,
    ),
  });
  const handle = createOAuthFetchHandler(provider, issuer);
  return Object.freeze({ clients, handle, provider, signingKeys });
}
