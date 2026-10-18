import {
  createAuthAdapter,
  createAuthInteractionService,
  createExchangeCredentialService,
  createOAuthManagementStore,
  verifyBearerAccessToken,
} from "@reserbase/auth";
import {
  createDavHeaderAuthenticator,
} from "@reserbase/caldav";
import {
  createReserbase,
  type ProbeResult,
  type ReserbaseConfig,
} from "@reserbase/core";
import {
  composeReserbaseProxy,
  createNextAuthInteractionRenderer,
  createNextReserbase,
} from "@reserbase/next";
import {
  createPublicMountPaths,
  createReserbaseServer,
} from "@reserbase/server";

import {
  getReferenceDataSource,
  initializeReferenceDataSource,
} from "./data-source.js";
import {
  resolveReferenceCredentialProtectionKey,
} from "./credential-protection-key.js";
import {
  createReferenceOperationServices,
} from "./reserbase-operations.js";
import { createReferenceWebhookSecretStore } from "./webhook-secret-store.js";
import {
  resolveReferenceIdentityConfiguration,
} from "./public-origin.js";
import {
  resolveStage41BrowserFixture,
  seedStage41BrowserFixture,
  stage41BrowserRenderer,
} from "./stage-4-1-browser-fixture.js";
import {
  createTypeOrmCalendarRepository,
  createTypeOrmExchangeCredentialRepository,
  createTypeOrmOutboxRepository,
} from "@reserbase/typeorm";
import { createReferenceDeliveryComposition } from "./delivery-runtime.js";

function available(componentName: string): ProbeResult {
  return Object.freeze({
    components: Object.freeze([
      Object.freeze({ name: componentName, status: "available" as const }),
    ]),
  });
}

function retryableSingleFlight<T>(initialize: () => Promise<T>) {
  let current: Promise<T> | undefined;
  return () => {
    if (current !== undefined) return current;
    const pending = Promise.resolve().then(initialize);
    current = pending;
    void pending.catch(() => {
      if (current === pending) current = undefined;
    });
    return pending;
  };
}

function withReferencePublicOrigin(request: Request, publicOrigin: string) {
  const source = new URL(request.url);
  return new Request(
    `${publicOrigin}${source.pathname}${source.search}`,
    request,
  );
}

function createReferenceReserbase() {
  const dataSource = getReferenceDataSource();
  const compositionId = crypto.randomUUID();
  const publicMountPaths = createPublicMountPaths();
  const identityConfiguration = resolveReferenceIdentityConfiguration();
  const authIssuer = identityConfiguration.issuer;
  const authInteractionBasePath = identityConfiguration.interactionBasePath;
  const credentialProtectionKey = getCredentialProtectionKey();
  const webhookSecrets = createReferenceWebhookSecretStore(
    credentialProtectionKey,
  );
  const browserFixture = resolveStage41BrowserFixture();
  const createdAuthAdapter = createAuthAdapter({
    credentialProtectionKey,
    dataSource,
    issuer: authIssuer,
    publicOrigin: identityConfiguration.publicOrigin,
    publicClients: [{
      clientId: "reserbase-reference-public",
      redirectUris: [identityConfiguration.publicClientRedirectUri],
    }],
    resourceAudience: identityConfiguration.resourceAudience,
    resourceScopes: ["api:read", "api:write", "calendar:read", "calendar:write"],
  });
  const authAdapter = Object.freeze({
    ...createdAuthAdapter,
    oauth: Object.freeze({
      ...createdAuthAdapter.oauth,
      async handle(request: Request) {
        await initializeReferenceCompositionDataSource();
        return createdAuthAdapter.oauth.handle(withReferencePublicOrigin(
          request,
          identityConfiguration.publicOrigin,
        ));
      },
    }),
    async resolve(request: Request) {
      await initializeReferenceCompositionDataSource();
      return createdAuthAdapter.resolve(request);
    },
  }) satisfies typeof createdAuthAdapter;
  const initializeReferenceCompositionDataSource = async () => {
    const initialized = await initializeReferenceDataSource();
    await seedStage41BrowserFixture({
      dataSource: initialized,
      fixture: browserFixture,
      identity: authAdapter.identity,
    });
    return initialized;
  };
  const resolveOAuthManagement = retryableSingleFlight(async () => {
    await initializeReferenceCompositionDataSource();
    return createOAuthManagementStore({
      credentialProtectionKey,
      dataSource,
    });
  });
  const resolveExchangeCredentials = retryableSingleFlight(async () => {
    await initializeReferenceCompositionDataSource();
    return createExchangeCredentialService({
      audience: identityConfiguration.resourceAudience,
      credentialProtectionKey,
      dataSource,
      issuer: authIssuer,
      permissionVersion: async () => 0,
      repository: createTypeOrmExchangeCredentialRepository(dataSource),
    });
  });
  const delivery = createReferenceDeliveryComposition({
    credentialProtectionKey,
    dataSource,
    initializeDataSource: initializeReferenceCompositionDataSource,
    webhookSecrets,
  });
  const operations = createReferenceOperationServices({
    credentialProtectionKey,
    dataSource,
    identity: authAdapter.identity,
    initializeDataSource: initializeReferenceCompositionDataSource,
    resolveExchangeCredentials,
    resolveOAuthManagement,
    async resolveProviderStates() {
      return (await delivery.resolveRuntime()).providerStates;
    },
    webhookSecrets,
  });
  const coreConfig = Object.freeze({
    authAdapter,
    requestEnvironment: {
      async resolve(request) {
        return {
          locale: request.headers.get("accept-language")?.split(",")[0] ?? "en",
          timeZone: "UTC",
          requestId: request.headers.get("x-request-id") ?? crypto.randomUUID(),
        };
      },
    },
    healthProbe: {
      async check() {
        return dataSource.isInitialized
          ? available("reference-database")
          : {
              components: [{
                name: "reference-database",
                status: "unavailable",
                errorCode: "DATABASE_NOT_INITIALIZED",
              }],
            };
      },
    },
    readinessProbe: {
      async check() {
        return dataSource.isInitialized
          ? available("reference-database")
          : {
              components: [{
                name: "reference-database",
                status: "unavailable",
                errorCode: "DATABASE_NOT_INITIALIZED",
              }],
            };
      },
    },
  } satisfies ReserbaseConfig);
  const core = createReserbase(coreConfig);
  const authInteractionService = createAuthInteractionService({
    identity: authAdapter.identity,
    interactionBasePath: authInteractionBasePath,
    permissionVersion: async () => 0,
  });
  const caldavAuthenticate = createDavHeaderAuthenticator({
    async verifyApplicationPassword(input) {
      const verified = await (
        await resolveExchangeCredentials()
      ).verifyCalDavBasic(input);
      return verified === undefined
        ? undefined
        : Object.freeze({
            credentialId: verified.applicationPasswordId,
            organizationId: verified.organizationId,
            principalId: verified.principalId,
            scopes: verified.scopes.filter((scope): scope is
              "calendar:read" | "calendar:write" => (
              scope === "calendar:read" || scope === "calendar:write"
            )),
          });
    },
    async verifyBearer(bearerToken) {
      try {
        const verified = await verifyBearerAccessToken(bearerToken, {
          audience: identityConfiguration.resourceAudience,
          credentialProtectionKey,
          dataSource,
          issuer: authIssuer,
          permissionVersion: async () => 0,
        });
        const scopes = verified.scope.split(" ").filter((scope): scope is
          "calendar:read" | "calendar:write" => (
          scope === "calendar:read" || scope === "calendar:write"
        ));
        if (
          verified.organizationId === undefined
          || verified.sessionOrCredentialId === undefined
          || scopes.length === 0
        ) {
          return undefined;
        }
        return Object.freeze({
          credentialId: verified.sessionOrCredentialId,
          organizationId: verified.organizationId,
          principalId: verified.principalId,
          scopes: Object.freeze(scopes),
        });
      } catch {
        return undefined;
      }
    },
  });
  const server = createReserbaseServer({
    core,
    dataSource,
    operations,
    auth: {
      allowedOrigins: [identityConfiguration.publicOrigin],
      issuerPath: new URL(authIssuer).pathname.replace(/\/$/u, ""),
      handle: authAdapter.oauth.handle,
    },
    credentialExchange: {
      path: `${new URL(authIssuer).pathname.replace(/\/$/u, "")}/exchange`,
      async exchange(input) {
        return (await resolveExchangeCredentials())
          .exchangeApiCredential(input);
      },
    },
    authInteractions: {
      basePath: authInteractionBasePath,
      oauth: authAdapter.oauth.interactions,
      publicOrigin: identityConfiguration.publicOrigin,
      renderer: stage41BrowserRenderer(
        createNextAuthInteractionRenderer(),
        browserFixture,
      ),
      service: authInteractionService,
    },
    caldav: {
      authenticate: caldavAuthenticate,
      async requestContext(auth, request) {
        await initializeReferenceCompositionDataSource();
        const membership = await dataSource
          .getRepository("ReserbaseMembership")
          .findOneBy({
            organizationId: auth.organizationId,
            principalId: auth.principalId,
            state: "ACTIVE",
          }) as Readonly<{ permissionIds?: unknown }> | null;
        const permissionIds = membership?.permissionIds;
        return Object.freeze({
          locale: request.headers.get("accept-language")?.split(",")[0] ?? "en",
          organizationId: auth.organizationId,
          permissions: Object.freeze(
            Array.isArray(permissionIds)
              ? permissionIds
                  .filter((value): value is string => typeof value === "string")
                  .map((permissionId) => Object.freeze({ permissionId }))
              : [],
          ),
          principal: Object.freeze({
            kind: "principal" as const,
            principalId: auth.principalId,
          }),
          requestId: request.headers.get("x-request-id")
            ?? crypto.randomUUID(),
          sessionId: auth.credentialId,
          timeZone: "UTC",
        });
      },
      store: createTypeOrmCalendarRepository(dataSource),
    },
    cors: {
      allowedOrigins: [identityConfiguration.publicOrigin],
    },
    publicMountPaths,
    decorateResponse(response) {
      response.headers.set(
        "x-reserbase-reference-composition",
        compositionId,
      );
      return response;
    },
    initializeDataSource: initializeReferenceCompositionDataSource,
    jobExecution: {
      delivery: {
        outboxStore: (initializedDataSource) => (
          createTypeOrmOutboxRepository(initializedDataSource)
        ),
        registry: delivery.registry,
      },
    },
  });
  const next = createNextReserbase({ server });
  const proxy = composeReserbaseProxy(next);

  return Object.freeze({
    authAdapter,
    authInteractionService,
    core,
    coreConfig,
    dataSource,
    resolveDeliveryRuntime: delivery.resolveRuntime,
    operations,
    publicMountPaths,
    server,
    next,
    proxy,
  });
}

const referenceReserbaseKey = Symbol.for(
  "@reserbase/reference-next/composition/0.0.0",
);
const credentialProtectionKey = Symbol.for(
  "@reserbase/reference-next/credential-protection-key/0.0.0",
);
const globalCompositions = globalThis as typeof globalThis & {
  [key: symbol]: unknown;
};

function getCredentialProtectionKey() {
  const existing = globalCompositions[credentialProtectionKey];
  if (existing !== undefined) {
    return existing as Uint8Array;
  }
  const key = resolveReferenceCredentialProtectionKey(
    process.env.RESERBASE_CREDENTIAL_PROTECTION_KEY,
  );
  globalCompositions[credentialProtectionKey] = key;
  return key;
}

export const referenceReserbase = (
  globalCompositions[referenceReserbaseKey] ??= createReferenceReserbase()
) as ReturnType<typeof createReferenceReserbase>;

export const coreReserbase = referenceReserbase.core;
export const referenceServerReserbase = referenceReserbase.server;
export const referenceNextReserbase = referenceReserbase.next;
export const referenceProxy = referenceReserbase.proxy;
