import {
  BROWSER_SESSION_COOKIE_NAMES,
  hasExplicitBearer,
  isPublicPermissionId,
  readRequestCookies,
  type AuthAdapter,
  type RevokeSessionInput,
} from "@reserbase/core";
import type { DataSource } from "typeorm";

import {
  createDefaultIdentityService,
  type CreateDefaultIdentityServiceOptions,
  type DefaultIdentityService,
} from "./default-identity-service.js";
import {
  createOAuthClientRegistry,
} from "./oauth/client-registry.js";
import {
  createOAuthOidcProvider,
} from "./oauth/protocol-handler.js";
import type { OAuthInteractionController } from "./oauth/interaction-contract.js";
import { createTypeormOidcAdapter } from "./typeorm-oidc-adapter.js";
import { verifyBearerAccessToken } from "./credentials/token-exchange.js";

export interface PublicAuthClient {
  readonly clientId: string;
  readonly redirectUris: readonly string[];
}

export interface CreateAuthAdapterOptions extends Pick<
  CreateDefaultIdentityServiceOptions, "interactiveAudit" | "requiresTotp"
> {
  readonly dataSource: DataSource;
  readonly credentialProtectionKey: Uint8Array;
  readonly issuer: string;
  readonly publicOrigin?: string;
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
  const values = readRequestCookies(request);
  const name = BROWSER_SESSION_COOKIE_NAMES.find((candidate) => values.has(candidate));
  const value = name === undefined ? undefined : values.get(name);
  return value === undefined || value.length === 0 ? undefined : value;
}

function bearerToken(request: Request) {
  const authorization = request.headers.get("authorization");
  if (!hasExplicitBearer(authorization)) return undefined;
  const match = /^Bearer[ \t]+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/iu
    .exec(authorization);
  return match?.[1] ?? null;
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

function sameStringSet(
  left: readonly string[] | undefined,
  right: readonly string[],
) {
  if (left === undefined) return false;
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  return leftSet.size === left.length
    && rightSet.size === right.length
    && leftSet.size === rightSet.size
    && [...rightSet].every((value) => leftSet.has(value));
}

function requireSeededPublicClient(
  registered: Awaited<ReturnType<
    ReturnType<typeof createOAuthClientRegistry>["loadProviderClients"]
  >>[number],
  expected: PublicAuthClient,
  resourceScopes: readonly string[],
) {
  const expectedScopes = [
    "openid",
    "offline_access",
    "profile",
    ...resourceScopes,
  ];
  if (
    registered.token_endpoint_auth_method !== "none"
    || registered.client_secret !== undefined
    || !sameStringSet(registered.redirect_uris, expected.redirectUris)
    || !sameStringSet(
      registered.grant_types,
      ["authorization_code", "refresh_token"],
    )
    || !sameStringSet(registered.response_types, ["code"])
    || !sameStringSet(registered.scope?.split(" ").filter(Boolean), expectedScopes)
  ) {
    throw new TypeError(
      "OAUTH_PUBLIC_CLIENT_CONFIGURATION_MISMATCH: Seeded OAuth public client configuration does not match the configured public client.",
    );
  }
}

export function createAuthAdapter(
  options: CreateAuthAdapterOptions,
): DefaultAuthAdapter {
  const credentialProtectionKey = Uint8Array.from(
    options.credentialProtectionKey,
  );
  const dataSource = options.dataSource;
  const issuer = options.issuer;
  const permissionVersion = options.permissionVersion;
  const publicClients = Object.freeze(options.publicClients.map((client) => (
    Object.freeze({
      clientId: client.clientId,
      redirectUris: Object.freeze([...client.redirectUris]),
    })
  )));
  const publicOrigin = options.publicOrigin;
  const resourceAudience = options.resourceAudience
    ?? new URL("/api/reserbase/v1", issuer).href;
  const resourceScopes = Object.freeze([
    ...(options.resourceScopes ?? ["api:read"]),
  ]);
  const stableOptions = Object.freeze({
    credentialProtectionKey,
    dataSource,
    issuer,
    ...(permissionVersion === undefined ? {} : { permissionVersion }),
    publicClients,
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
    resourceAudience,
    resourceScopes,
  });
  const identity = createDefaultIdentityService({
    ...stableOptions,
    interactiveAudit: options.interactiveAudit,
    requiresTotp: options.requiresTotp,
  });
  const resolvePermissions = async (
    principalId: string,
    organizationId: string | undefined,
    scopes?: readonly string[],
  ) => {
    if (organizationId === undefined) return Object.freeze([]);
    const runner = dataSource.createQueryRunner("master");
    try {
      const membership = await runner.manager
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
          isPublicPermissionId(permissionId)
          && (scopes === undefined || scopeAllows(permissionId, scopes))
        ))
        .map((permissionId) => Object.freeze({ permissionId })));
    } finally {
      await runner.release();
    }
  };
  let oauthProvider: ReturnType<typeof createOAuthOidcProvider> | undefined;
  const initializeOAuthProvider = async () => {
      const clients = createOAuthClientRegistry(stableOptions);
      for (const client of publicClients) {
        await clients.ensurePublicClient({
          clientId: client.clientId,
          clientType: "PUBLIC",
          redirectUris: client.redirectUris,
          grantTypes: ["authorization_code", "refresh_token"],
          scopes: [
            "openid",
            "offline_access",
            "profile",
            ...resourceScopes,
          ],
        });
      }
      const registered = await clients.loadProviderClients();
      for (const client of publicClients) {
        const existing = registered.find(({ client_id: clientId }) => (
          clientId === client.clientId
        ));
        if (existing === undefined) {
          throw new TypeError(
            "OAUTH_PUBLIC_CLIENT_CONFIGURATION_MISMATCH: Seeded OAuth public client is unavailable.",
          );
        }
        requireSeededPublicClient(existing, client, resourceScopes);
      }
      const issuerPath = new URL(issuer).pathname.replace(/\/$/u, "");
      return createOAuthOidcProvider({
        accountClaims: async (principalId) => {
          const principal = await dataSource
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
        credentialProtectionKey,
        dataSource,
        issuer,
        interactionPath: `${issuerPath}/interactions/consent`,
        ...(publicOrigin === undefined
          ? {}
          : { publicOrigin }),
        resourceAudience,
        resourceScopes,
        ...(permissionVersion === undefined ? {} : { permissionVersion }),
        async resolveInteractiveSession(cookie) {
          const token = sessionCookie(new Request(issuer, { headers: { cookie } }));
          if (token === undefined) return undefined;
          const session = await identity.resolveSession({ token });
          if (session === undefined
            || (session.source !== "PASSWORD" && session.source !== "EXTERNAL")
            || (permissionVersion !== undefined
              && await permissionVersion(session) !== session.permissionVersion)) {
            return undefined;
          }
          return session;
        },
      });
  };
  const resolveOAuthProvider = () => {
    if (oauthProvider !== undefined) return oauthProvider;
    const pending = initializeOAuthProvider();
    oauthProvider = pending;
    void pending.catch(() => {
      if (oauthProvider === pending) oauthProvider = undefined;
    });
    return pending;
  };
  const oauth = Object.freeze({
    async handle(request: Request) {
      if (!dataSource.isInitialized) {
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
      // An explicit bearer credential must succeed on its own.
      const bearer = bearerToken(request);
      const token = bearer === undefined ? sessionCookie(request) : undefined;
      if (token !== undefined) {
        const session = await identity.resolveSession({ token });
        if (session !== undefined && session.source !== "RECOVERY") {
          if (permissionVersion !== undefined) {
            const currentPermissionVersion = await permissionVersion({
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
            authenticationMethod: session.source === "PASSWORD" || session.source === "EXTERNAL"
              ? "interactive" as const : "delegated" as const,
            permissions: await resolvePermissions(
              session.principalId,
              session.organizationId,
            ),
          };
        }
      }
      if (typeof bearer === "string") {
        try {
          const resolved = await verifyBearerAccessToken(bearer, {
            audience: resourceAudience,
            credentialProtectionKey,
            dataSource,
            issuer,
            ...(permissionVersion === undefined
              ? {}
              : { permissionVersion }),
          });
          return {
            authenticationMethod: "delegated" as const,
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
        dataSource,
        credentialProtectionKey,
      )("Session").destroy(sessionId);
    },
  } satisfies DefaultAuthAdapter);

  return authAdapter;
}
