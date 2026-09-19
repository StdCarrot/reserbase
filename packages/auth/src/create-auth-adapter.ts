import type {
  AuthAdapter,
  RevokeSessionInput,
} from "@reserbase/core";
import type { DataSource } from "typeorm";

import {
  createDefaultIdentityService,
  type DefaultIdentityService,
} from "./default-identity-service.js";
import {
  createOAuthClientRegistry,
} from "./oauth/client-registry.js";
import {
  createOAuthOidcProvider,
} from "./oauth/protocol-handler.js";
import { createTypeormOidcAdapter } from "./typeorm-oidc-adapter.js";

export interface PublicAuthClient {
  readonly clientId: string;
  readonly redirectUris: readonly string[];
}

export interface CreateAuthAdapterOptions {
  readonly dataSource: DataSource;
  readonly credentialProtectionKey: Uint8Array;
  readonly issuer: string;
  readonly publicClients: readonly PublicAuthClient[];
  readonly resourceAudience?: string;
  readonly resourceScopes?: readonly string[];
}

export interface DefaultAuthAdapter extends AuthAdapter {
  readonly identity: DefaultIdentityService;
  readonly oauth: Readonly<{
    handle(request: Request): Promise<Response>;
  }>;
}

function sessionCookie(request: Request) {
  const cookie = request.headers.get("cookie");
  if (cookie === null) {
    return undefined;
  }
  for (const entry of cookie.split(";")) {
    const [name, ...valueParts] = entry.trim().split("=");
    if (name === "reserbase_session") {
      const value = valueParts.join("=");
      return value.length === 0 ? undefined : value;
    }
  }
  return undefined;
}

export function createAuthAdapter(
  options: CreateAuthAdapterOptions,
): DefaultAuthAdapter {
  const identity = createDefaultIdentityService(options);
  let oauthProvider: ReturnType<typeof createOAuthOidcProvider> | undefined;
  const oauth = Object.freeze({
    async handle(request: Request) {
      if (!options.dataSource.isInitialized) {
        throw new TypeError(
          "The OAuth protocol DataSource must be initialized.",
        );
      }
      oauthProvider ??= (async () => {
        const clients = createOAuthClientRegistry(options);
        const registered = await clients.loadProviderClients();
        for (const client of options.publicClients) {
          if (!registered.some(({ client_id: clientId }) => (
            clientId === client.clientId
          ))) {
            await clients.register({
              clientId: client.clientId,
              clientType: "PUBLIC",
              redirectUris: client.redirectUris,
              grantTypes: ["authorization_code", "refresh_token"],
              scopes: [
                "openid",
                "offline_access",
                "profile",
                ...(options.resourceScopes ?? ["api:read"]),
              ],
            });
          }
        }
        return createOAuthOidcProvider({
          accountClaims: async (principalId) => {
            const principal = await options.dataSource
              .getRepository("ReserbasePrincipal")
              .findOneBy({ principalId });
            if (principal === null) {
              throw new TypeError("OAuth principal is not available.");
            }
            return {
              sub: principalId,
              credential_id: `oauth-login:${principalId}`,
              permission_version: 0,
            };
          },
          credentialProtectionKey: options.credentialProtectionKey,
          dataSource: options.dataSource,
          issuer: options.issuer,
          resourceAudience: options.resourceAudience
            ?? new URL("/api/reserbase/v1", options.issuer).href,
          resourceScopes: options.resourceScopes ?? ["api:read"],
        });
      })();
      return (await oauthProvider).handle(request);
    },
  });
  const authAdapter = Object.freeze({
    identity,
    oauth,
    managementCapabilities: Object.freeze([
      "manage-users",
      "manage-sessions",
      "manage-credentials",
    ] as const),
    async resolve(request: Request) {
      const token = sessionCookie(request);
      if (token !== undefined) {
        const session = await identity.resolveSession({ token });
        if (session !== undefined) {
          return {
            principal: {
              kind: "principal" as const,
              principalId: session.principalId,
            },
            ...(session.organizationId === undefined
              ? {}
              : { organizationId: session.organizationId }),
            sessionId: session.sessionId,
            permissions: [],
          };
        }
      }
      return {
        principal: { kind: "anonymous" as const },
        permissions: [],
      };
    },
    async revokeSession({ sessionId }: RevokeSessionInput) {
      await identity.revokeSession({ sessionId });
      await createTypeormOidcAdapter(
        options.dataSource,
        options.credentialProtectionKey,
      )("Session").destroy(sessionId);
    },
  } satisfies DefaultAuthAdapter);

  return authAdapter;
}
