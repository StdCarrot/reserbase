import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";

import Provider, {
  type ClientMetadata,
  type JWK,
} from "oidc-provider";

import type {
  CreateAuthAdapterOptions,
  PublicAuthClient,
} from "./create-auth-adapter.js";
import {
  createTypeormOidcAdapter,
  protocolAdapterDataSource,
} from "./typeorm-oidc-adapter.js";

function signingKey(): JWK {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });

  return {
    ...privateKey.export({ format: "jwk" }),
    alg: "ES256",
    kid: randomUUID(),
    use: "sig",
  };
}

function clientMetadata(client: PublicAuthClient): ClientMetadata {
  return {
    client_id: client.clientId,
    redirect_uris: [...client.redirectUris],
    grant_types: ["authorization_code"],
    id_token_signed_response_alg: "ES256",
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export function createProtocolProvider(
  options: CreateAuthAdapterOptions,
): Provider {
  return new Provider(options.issuer, {
    adapter: createTypeormOidcAdapter(
      options.dataSource,
      options.credentialProtectionKey,
    ),
    clients: options.publicClients.map(clientMetadata),
    claims: { openid: ["sub"] },
    cookies: {
      keys: [randomBytes(32).toString("base64url")],
    },
    features: {
      clientCredentials: { enabled: true },
      devInteractions: { enabled: false },
      revocation: { enabled: true },
    },
    jwks: { keys: [signingKey()] },
    pkce: { required: () => true },
    responseTypes: ["code"],
    scopes: ["openid"],
  });
}

export { protocolAdapterDataSource };
