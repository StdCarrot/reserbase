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
import type { OAuthInteractionController } from "./oauth/interaction-controller.js";
import {
  createOAuthSigningKeyService,
} from "./oauth/signing-keys.js";
import { createTypeormOidcAdapter } from "./typeorm-oidc-adapter.js";
import { verifyBearerAccessToken } from "./credentials/token-exchange.js";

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
  readonly permissionVersion?: (input: Readonly<{
    organizationId?: string;
    principalId: string;
  }>) => Promise<number>;
}

export interface DefaultAuthAdapter extends AuthAdapter {
  readonly identity: DefaultIdentityService;
  readonly oauth: Readonly<{
    handle(request: Request): Promise<Response>;
    interactions: OAuthInteractionController;
  }>;
}

function sessionCookie(request: Request) {
  const cookie = request.headers.get("cookie");
  if (cookie === null) {
    return undefined;
  }
  const values = new Map<string, string>();
  for (const entry of cookie.split(";")) {
    const [name, ...valueParts] = entry.trim().split("=");
    if (name !== undefined && !values.has(name)) {
      values.set(name, valueParts.join("="));
    }
  }
  const value = values.has("__Host-reserbase_session")
    ? values.get("__Host-reserbase_session")
    : values.get("reserbase_session");
  return value === undefined || value.length === 0 ? undefined : value;
}

function bearerToken(request: Request) {
  const authorization = request.headers.get("authorization");
  if (authorization === null) return undefined;
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/u
    .exec(authorization);
  return match?.[1];
}

function scopeAllows(permissionId: string, scopes: readonly string[]) {
  if (scopes.includes(permissionId)) return true;
  const segments = permissionId.split(".");
  const family = segments[1];
  const action = segments[2];
  return (
    scopes.includes("api:read") && action === "read"
  ) || (
    scopes.includes("api:write") && action !== "read"
  ) || (
    family !== undefined
    && action !== undefined
    && scopes.includes(`${family}:${action}`)
  ) || (
    family !== undefined
    && action !== undefined
    && scopes.includes(`${family}:write`)
    && action !== "read"
  );
}

export function createAuthAdapter(
  options: CreateAuthAdapterOptions,
): DefaultAuthAdapter {
  const identity = createDefaultIdentityService(options);
  const signingKeys = createOAuthSigningKeyService(options);
  const resourceAudience = options.resourceAudience
    ?? new URL("/api/reserbase/v1", options.issuer).href;
  const resolvePermissions = async (
    principalId: string,
    organizationId: string | undefined,
    scopes?: readonly string[],
  ) => {
    if (organizationId === undefined) return Object.freeze([]);
    const membership = await options.dataSource
      .getRepository("ReserbaseMembership")
      .findOneBy({
        organizationId,
        principalId,
        state: "ACTIVE",
      });
    if (membership === null) return Object.freeze([]);
    const permissionIds = (
      membership as { permissionIds?: unknown }
    ).permissionIds;
    if (
      !Array.isArray(permissionIds)
      || permissionIds.some((value) => typeof value !== "string")
    ) {
      return Object.freeze([]);
    }
    return Object.freeze((permissionIds as string[])
      .filter((permissionId) => (
        scopes === undefined || scopeAllows(permissionId, scopes)
      ))
      .map((permissionId) => Object.freeze({ permissionId })));
  };
  let oauthProvider: ReturnType<typeof createOAuthOidcProvider> | undefined;
  const resolveOAuthProvider = () => (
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
      const issuerPath = new URL(options.issuer).pathname.replace(/\/$/u, "");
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
        interactionPath: `${issuerPath}/interactions/consent`,
        resourceAudience: options.resourceAudience
          ?? resourceAudience,
        resourceScopes: options.resourceScopes ?? ["api:read"],
      });
    })()
  );
  const oauth = Object.freeze({
    async handle(request: Request) {
      if (!options.dataSource.isInitialized) {
        throw new TypeError(
          "The OAuth protocol DataSource must be initialized.",
        );
      }
      return (await resolveOAuthProvider()).handle(request);
    },
    interactions: Object.freeze({
      async describe(
        input: Parameters<OAuthInteractionController["describe"]>[0],
      ) {
        return (await resolveOAuthProvider()).interactions.describe(input);
      },
      async finish(
        input: Parameters<OAuthInteractionController["finish"]>[0],
      ) {
        return (await resolveOAuthProvider()).interactions.finish(input);
      },
    }),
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
          if (options.permissionVersion !== undefined) {
            const currentPermissionVersion = await options.permissionVersion({
              ...(session.organizationId === undefined
                ? {}
                : { organizationId: session.organizationId }),
              principalId: session.principalId,
            });
            if (currentPermissionVersion !== session.permissionVersion) {
              return {
                principal: { kind: "anonymous" as const },
                permissions: [],
              };
            }
          }
          return {
            principal: {
              kind: "principal" as const,
              principalId: session.principalId,
            },
            ...(session.organizationId === undefined
              ? {}
              : { organizationId: session.organizationId }),
            sessionId: session.sessionId,
            permissions: await resolvePermissions(
              session.principalId,
              session.organizationId,
            ),
          };
        }
      }
      const bearer = bearerToken(request);
      if (bearer !== undefined) {
        try {
          const resolved = await verifyBearerAccessToken(bearer, {
            audience: resourceAudience,
            issuer: options.issuer,
            ...(options.permissionVersion === undefined
              ? {}
              : { permissionVersion: options.permissionVersion }),
            signingKeys,
          });
          return {
            principal: {
              kind: "principal" as const,
              principalId: resolved.principalId,
            },
            ...(resolved.organizationId === undefined
              ? {}
              : { organizationId: resolved.organizationId }),
            ...(resolved.sessionOrCredentialId === undefined
              ? {}
              : { sessionId: resolved.sessionOrCredentialId }),
            permissions: await resolvePermissions(
              resolved.principalId,
              resolved.organizationId,
              resolved.scope.split(" ").filter(Boolean),
            ),
          };
        } catch {
          return {
            principal: { kind: "anonymous" as const },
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
