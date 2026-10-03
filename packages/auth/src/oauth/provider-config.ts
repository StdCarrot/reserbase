import { randomBytes } from "node:crypto";

import type {
  ClientMetadata,
  Configuration,
  JWKS,
} from "oidc-provider";

import {
  createAccountFinder,
  type OAuthAccountClaimsResolver,
} from "./claims.js";
import { requirePkceForPublicClient } from "./grant-policy.js";

export interface OAuthProviderConfigurationInput {
  readonly accountClaims: OAuthAccountClaimsResolver;
  readonly clients: readonly ClientMetadata[];
  readonly cookiePath?: string;
  readonly cookieKeys?: readonly string[];
  readonly jwks: JWKS;
  readonly interactionPath?: string;
  readonly resourceAudience: string;
  readonly resourceScopes: readonly string[];
}

export interface OAuthProviderConfigurationSnapshot {
  readonly clients: readonly ClientMetadata[];
  readonly jwks: Readonly<{
    keys: readonly Readonly<Record<string, unknown>>[];
  }>;
  readonly version: string;
}

function immutableJsonRecord<T extends object>(
  value: T,
  label: string,
): Readonly<Record<string, unknown>> {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || Buffer.byteLength(serialized) > 65_536) {
      throw new TypeError();
    }
    const parsed = JSON.parse(serialized) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new TypeError();
    }
    for (const entry of Object.values(parsed)) {
      if (Array.isArray(entry)) Object.freeze(entry);
    }
    return Object.freeze(parsed) as Readonly<Record<string, unknown>>;
  } catch (error) {
    throw new TypeError(`${label} is invalid.`, { cause: error });
  }
}

export function createOAuthProviderConfigurationSnapshot(input: Readonly<{
  clients: readonly ClientMetadata[];
  jwks: Readonly<{ keys: readonly object[] }>;
  version: string;
}>): OAuthProviderConfigurationSnapshot {
  if (
    !Array.isArray(input.clients)
    || input.clients.length > 1_024
    || !Array.isArray(input.jwks?.keys)
    || input.jwks.keys.length === 0
    || input.jwks.keys.length > 64
    || !/^[a-f0-9]{64}$/u.test(input.version)
  ) {
    throw new TypeError("OAuth provider configuration snapshot is invalid.");
  }
  const clients = Object.freeze(input.clients.map((client) => (
    immutableJsonRecord(
      client,
      "OAuth provider client configuration",
    ) as ClientMetadata
  )));
  const keys = Object.freeze(input.jwks.keys.map((key) => {
    const snapshot = immutableJsonRecord(
      key,
      "OAuth provider signing-key configuration",
    );
    if (
      snapshot.alg !== "ES256"
      || snapshot.crv !== "P-256"
      || snapshot.kty !== "EC"
      || snapshot.use !== "sig"
      || typeof snapshot.kid !== "string"
      || snapshot.kid.length === 0
      || typeof snapshot.d !== "string"
      || snapshot.d.length === 0
      || typeof snapshot.x !== "string"
      || snapshot.x.length === 0
      || typeof snapshot.y !== "string"
      || snapshot.y.length === 0
    ) {
      throw new TypeError(
        "OAuth provider signing-key configuration is invalid.",
      );
    }
    return snapshot;
  }));
  return Object.freeze({
    clients,
    jwks: Object.freeze({ keys }),
    version: input.version,
  });
}

export function createOAuthProviderConfiguration(
  input: OAuthProviderConfigurationInput,
): Configuration {
  const resourceScopes = Object.freeze([...input.resourceScopes]);
  if (
    resourceScopes.length === 0
    || resourceScopes.some((scope) => typeof scope !== "string")
  ) {
    throw new TypeError("OAuth resource scopes are invalid.");
  }
  const allScopes = Object.freeze([
    "openid",
    "offline_access",
    "profile",
    ...resourceScopes,
  ]);
  const interactionPath = input.interactionPath ?? "/interaction";
  const cookiePath = input.cookiePath ?? "/";
  if (
    !interactionPath.startsWith("/")
    || interactionPath.startsWith("//")
    || interactionPath.endsWith("/")
    || interactionPath.includes("\\")
  ) {
    throw new TypeError("OAuth interaction path is invalid.");
  }
  if (
    !cookiePath.startsWith("/")
    || cookiePath.startsWith("//")
    || (cookiePath !== "/" && cookiePath.endsWith("/"))
    || cookiePath.includes("\\")
  ) {
    throw new TypeError("OAuth cookie path is invalid.");
  }
  return {
    clients: [...input.clients],
    claims: {
      openid: [
        "sub",
        "credential_id",
        "permission_version",
        "active_organization",
      ],
      profile: ["name"],
    },
    cookies: {
      keys: input.cookieKeys === undefined
        ? [randomBytes(32).toString("base64url")]
        : [...input.cookieKeys],
      long: {
        httpOnly: true,
        path: cookiePath,
        sameSite: "lax",
        signed: true,
      },
      short: {
        httpOnly: true,
        path: cookiePath,
        sameSite: "lax",
        signed: true,
      },
    },
    features: {
      clientCredentials: { enabled: true },
      devInteractions: { enabled: false },
      registration: { enabled: false },
      registrationManagement: { enabled: false },
      resourceIndicators: {
        enabled: true,
        getResourceServerInfo: (
          _context,
          resourceIndicator,
        ) => {
          if (resourceIndicator !== input.resourceAudience) {
            throw new TypeError("OAuth resource indicator is not registered.");
          }
          return {
            accessTokenFormat: "jwt",
            accessTokenTTL: 15 * 60,
            audience: input.resourceAudience,
            jwt: { sign: { alg: "ES256" } },
            scope: resourceScopes.join(" "),
          };
        },
        useGrantedResource: () => true,
      },
      revocation: { enabled: true },
      userinfo: { enabled: true },
    },
    extraTokenClaims: () => ({}),
    findAccount: createAccountFinder(input.accountClaims),
    formats: {
      customizers: {
        jwt(_context, token, jwt) {
          const candidate = token as unknown as {
            accountId?: string;
            clientId?: string;
            jti?: string;
          };
          jwt.payload.permission_version = 0;
          jwt.payload.credential_id = candidate.jti ?? jwt.payload.jti;
          jwt.payload.sub ??= candidate.accountId ?? candidate.clientId;
          return jwt;
        },
      },
    },
    interactions: {
      url: (_context, interaction) => input.interactionPath === undefined
        ? `/interaction/${encodeURIComponent(interaction.uid)}`
        : `${interactionPath}?interaction=${
            encodeURIComponent(interaction.uid)
          }`,
    },
    issueRefreshToken: (_context, client) => (
      client.grantTypeAllowed("refresh_token")
    ),
    jwks: input.jwks,
    pkce: { required: requirePkceForPublicClient },
    responseTypes: ["code"],
    rotateRefreshToken: true,
    scopes: [...allScopes],
    ttl: {
      AccessToken: 15 * 60,
      ClientCredentials: 15 * 60,
      Grant: 30 * 24 * 60 * 60,
      IdToken: 15 * 60,
      Interaction: 10 * 60,
      RefreshToken: 30 * 24 * 60 * 60,
      Session: 12 * 60 * 60,
    },
  };
}
