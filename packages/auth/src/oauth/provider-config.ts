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
  readonly cookieKeys?: readonly string[];
  readonly jwks: JWKS;
  readonly resourceAudience: string;
  readonly resourceScopes: readonly string[];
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
        sameSite: "lax",
        signed: true,
      },
      short: {
        httpOnly: true,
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
      url: (_context, interaction) => `/interaction/${interaction.uid}`,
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
