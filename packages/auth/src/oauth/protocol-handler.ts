import Provider from "oidc-provider";
import { createHash, createHmac } from "node:crypto";
import type { DataSource, EntityManager } from "typeorm";

import { runDatabaseTransaction } from "../database-operation.js";
import { createTypeormOidcAdapter } from "../typeorm-oidc-adapter.js";
import {
  createOAuthClientRegistry,
  type OAuthClientRegistry,
} from "./client-registry.js";
import {
  type OAuthAccountClaimsResolver,
} from "./claims.js";
import {
  createOAuthProviderConfiguration,
  createOAuthProviderConfigurationSnapshot,
  type OAuthProviderConfigurationSnapshot,
} from "./provider-config.js";
import {
  createOAuthSigningKeyService,
  type OAuthSigningKeyService,
} from "./signing-keys.js";
import { createOAuthFetchHandler } from "./fetch-handler.js";
import {
  createOAuthInteractionController,
} from "./interaction-controller.js";
import type { OAuthInteractionController } from "./interaction-contract.js";
import {
  createOAuthGrantBindings,
  hasActiveOAuthMembership,
  type OAuthGrantLifecycle,
  type OAuthInteractiveIdentityResolver,
  type OAuthPermissionVersionResolver,
} from "./grant-binding.js";

export interface CreateOAuthOidcProviderOptions {
  readonly accountClaims: OAuthAccountClaimsResolver;
  readonly cookieKeys?: readonly string[];
  readonly credentialProtectionKey: Uint8Array;
  readonly dataSource: DataSource;
  readonly issuer: string;
  readonly interactionPath?: string;
  readonly publicOrigin?: string;
  readonly resourceAudience: string;
  readonly resourceScopes: readonly string[];
  readonly resolveInteractiveSession?: OAuthInteractiveIdentityResolver;
  readonly permissionVersion?: OAuthPermissionVersionResolver;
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
      || issuer.username !== ""
      || issuer.password !== ""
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

function requirePublicOrigin(value: string) {
  try {
    const origin = new URL(value);
    if (
      origin.origin !== value
      || origin.username !== ""
      || origin.password !== ""
      || origin.pathname !== "/"
      || origin.hash !== ""
      || origin.search !== ""
      || (
        origin.protocol !== "https:"
        && !(
          origin.protocol === "http:"
          && (
            origin.hostname === "127.0.0.1"
            || origin.hostname === "localhost"
          )
        )
      )
    ) {
      throw new TypeError();
    }
    return origin.origin;
  } catch {
    throw new TypeError(
      "OAUTH_PUBLIC_ORIGIN_INVALID: OAuth public origin is invalid.",
    );
  }
}

function requireResourceAudience(value: string, publicOrigin?: string) {
  try {
    const audience = new URL(value);
    if (
      (
        audience.href !== value
        && !(audience.pathname === "/" && audience.href === `${value}/`)
      )
      || audience.hash !== ""
      || audience.search !== ""
      || audience.username !== ""
      || audience.password !== ""
      || (
        audience.protocol !== "https:"
        && !(
          audience.protocol === "http:"
          && (
            audience.hostname === "127.0.0.1"
            || audience.hostname === "localhost"
          )
        )
      )
    ) {
      throw new TypeError();
    }
    if (publicOrigin !== undefined && audience.origin !== publicOrigin) {
      throw new TypeError(
        "OAUTH_AUDIENCE_PUBLIC_ORIGIN_MISMATCH: OAuth resource audience origin must match the configured public origin.",
      );
    }
    return value;
  } catch (error) {
    if (
      error instanceof TypeError
      && error.message.startsWith("OAUTH_AUDIENCE_PUBLIC_ORIGIN_MISMATCH:")
    ) {
      throw error;
    }
    throw new TypeError(
      "OAUTH_RESOURCE_AUDIENCE_INVALID: OAuth resource audience is invalid.",
    );
  }
}

async function providerSnapshotTransaction<T>(
  dataSource: DataSource,
  run: (manager: EntityManager) => Promise<T>,
) {
  const type = dataSource.options.type;
  return runDatabaseTransaction(dataSource, run, type === "postgres" || type === "mysql"
    ? "REPEATABLE READ"
    : undefined);
}

export async function createOAuthOidcProvider(
  options: CreateOAuthOidcProviderOptions,
): Promise<Readonly<{
  clients: OAuthClientRegistry;
  handle(request: Request): Promise<Response>;
  interactions: OAuthInteractionController;
  signingKeys: OAuthSigningKeyService;
}>> {
  if (!options.dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const accountClaims = options.accountClaims;
  const credentialProtectionKey = Uint8Array.from(
    options.credentialProtectionKey,
  );
  const dataSource = options.dataSource;
  const interactionPath = options.interactionPath;
  const resourceScopes = Object.freeze([...options.resourceScopes]);
  const issuer = requireIssuer(options.issuer);
  const issuerOrigin = new URL(issuer).origin;
  const publicOrigin = options.publicOrigin === undefined
    ? undefined
    : requirePublicOrigin(options.publicOrigin);
  if (publicOrigin !== undefined && issuerOrigin !== publicOrigin) {
    throw new TypeError(
      "OAUTH_ISSUER_PUBLIC_ORIGIN_MISMATCH: OAuth issuer origin must match the configured public origin.",
    );
  }
  const resourceAudience = requireResourceAudience(
    options.resourceAudience,
    publicOrigin,
  );
  const serviceOptions = Object.freeze({
    credentialProtectionKey,
    dataSource,
  });
  const clients = createOAuthClientRegistry(serviceOptions);
  const signingKeys = createOAuthSigningKeyService(serviceOptions);
  await signingKeys.ensureProviderSigningKey();
  const cookieKeys = Object.freeze([...(options.cookieKeys ?? [
      createHmac("sha256", credentialProtectionKey)
        .update("reserbase/oauth-cookie-key/v1", "utf8")
        .digest("base64url"),
  ])]);
  const adapter = createTypeormOidcAdapter(
    dataSource,
    credentialProtectionKey,
  );
  const grantLifecycle: OAuthGrantLifecycle | undefined =
    options.resolveInteractiveSession === undefined ? undefined : {
      bindings: createOAuthGrantBindings(dataSource, credentialProtectionKey),
      resolveInteractiveIdentity: options.resolveInteractiveSession,
      permissionVersion: options.permissionVersion ?? (async () => 0),
      hasActiveMembership: (principalId, organizationId) => (
        hasActiveOAuthMembership(dataSource, principalId, organizationId)
      ),
    };
  const loadSnapshot = () => providerSnapshotTransaction(
    dataSource,
    async (manager) => {
      const clientSnapshot = await clients.loadProviderSnapshot(manager);
      const signingKeySnapshot = await signingKeys.loadProviderSnapshot(manager);
      const version = createHash("sha256")
        .update("reserbase/oauth-provider-configuration/v1\0", "utf8")
        .update(clientSnapshot.version, "ascii")
        .update("\0", "utf8")
        .update(signingKeySnapshot.version, "ascii")
        .digest("hex");
      return createOAuthProviderConfigurationSnapshot({
        clients: clientSnapshot.clients,
        jwks: signingKeySnapshot.jwks,
        version,
      });
    },
  );
  const createRuntime = (snapshot: OAuthProviderConfigurationSnapshot) => {
    const configuration = createOAuthProviderConfiguration({
      accountClaims,
      clients: snapshot.clients,
      permissionVersion: options.permissionVersion,
      cookiePath: new URL(issuer).pathname.replace(/\/$/u, "") || "/",
      cookieKeys,
      jwks: {
        keys: snapshot.jwks.keys.map((key) => ({ ...key })),
      },
      ...(interactionPath === undefined
        ? {}
        : { interactionPath }),
      resourceAudience,
      resourceScopes,
      ...(grantLifecycle === undefined ? {} : { grantLifecycle }),
    });
    const provider = new Provider(issuer, { ...configuration, adapter });
    return Object.freeze({
      handle: createOAuthFetchHandler(provider, issuer),
      interactions: createOAuthInteractionController(provider, issuer, grantLifecycle),
      provider,
      version: snapshot.version,
    });
  };
  let current = createRuntime(await loadSnapshot());
  let refresh: Promise<typeof current> | undefined;
  const refreshCurrent = (): Promise<typeof current> => {
    if (refresh !== undefined) return refresh;
    const pending = (async () => {
      const snapshot = await loadSnapshot();
      if (snapshot.version === current.version) return current;
      const replacement = createRuntime(snapshot);
      current = replacement;
      return replacement;
    })();
    refresh = pending;
    void pending.then(() => {
      if (refresh === pending) refresh = undefined;
    }, () => {
      if (refresh === pending) refresh = undefined;
    });
    return pending;
  };
  const resolveCurrent = async (): Promise<typeof current> => {
    const activeRefresh = refresh;
    if (activeRefresh !== undefined) {
      await activeRefresh;
      return refreshCurrent();
    }
    return refreshCurrent();
  };
  return Object.freeze({
    clients,
    async handle(request: Request) {
      return (await resolveCurrent()).handle(request);
    },
    interactions: Object.freeze({
      async describe(
        input: Parameters<OAuthInteractionController["describe"]>[0],
      ) {
        return (await resolveCurrent()).interactions.describe(input);
      },
      async finish(
        input: Parameters<OAuthInteractionController["finish"]>[0],
      ) {
        return (await resolveCurrent()).interactions.finish(input);
      },
    }),
    signingKeys,
  });
}
