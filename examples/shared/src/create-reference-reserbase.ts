import {
  createAuthAdapter,
  createAuthInteractionService,
  createExchangeCredentialService,
  createOAuthManagementStore,
  hasActiveOrganizationMembership,
  verifyBearerAccessToken,
  type DefaultIdentityService,
  type DefaultAuthAdapter,
} from "@reserbase/auth";
import {
  createDavHeaderAuthenticator,
} from "@reserbase/caldav";
import {
  createReserbase,
  type ProbeResult,
  type ReserbaseConfig,
  type ReserbaseInstance,
} from "@reserbase/core";
import {
  createNextAuthInteractionRenderer,
  createNextReserbase,
  type NextRequestContextConfig,
  type NextProxy,
  type NextReserbaseInstance,
} from "@reserbase/next";
import {
  createOperationalProbeBearerAccess,
  createPublicMountPaths,
  createReserbaseServer,
  type AuthInteractionRenderer,
  type AuthorizedCoreOperationServices,
  type ExtensionRegistry,
  type PublicMountPaths,
  type PublicBookingCreationPreparation,
  type ReserbaseServerInstance,
  type ReserbaseServerConfig,
} from "@reserbase/server";

import {
  createReferenceOperationServices,
} from "./reserbase-operations.js";
import { createReferenceWebhookSecretStore } from "./webhook-secret-store.js";
import type { resolveReferenceIdentityConfiguration } from "./public-origin.js";
import {
  createTypeOrmCalendarRepository,
  createTypeOrmExchangeCredentialRepository,
  createTypeOrmOutboxRepository,
  createTypeOrmPublicOccurrenceRepository,
} from "@reserbase/typeorm";
import { createReferenceDeliveryComposition } from "./delivery-runtime.js";
import type { DataSource } from "typeorm";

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

function withCanonicalSessionCookie(request: Request) {
  const cookies = request.headers.get("cookie");
  if (cookies === null) return request;
  const filtered = cookies.split(";").filter((cookie) => (
    cookie.trim().split("=", 1)[0] !== "reserbase_session"
  )).join(";");
  if (filtered === cookies) return request;
  const headers = new Headers(request.headers);
  if (filtered.trim() === "") headers.delete("cookie");
  else headers.set("cookie", filtered);
  return new Request(request.clone(), { headers });
}

export interface ReferenceReserbaseConfig {
  readonly dataSource: DataSource;
  readonly initializeDataSource: () => Promise<DataSource>;
  readonly checkReadiness: ReserbaseConfig["readinessProbe"]["check"];
  readonly migrationDiagnostics?: ReserbaseServerConfig<DataSource>["migrationDiagnostics"];
  readonly diagnostics?: ReserbaseServerConfig<DataSource>["diagnostics"];
  readonly operationalProbeToken?: string;
  readonly identityConfiguration: ReturnType<typeof resolveReferenceIdentityConfiguration>;
  readonly credentialProtectionKey: Uint8Array;
  readonly extensionRegistry?: ExtensionRegistry;
  readonly preparePublicCreation?: PublicBookingCreationPreparation;
  readonly expiredHoldActorPrincipalId?: string;
  readonly maintenanceStore?: NonNullable<ReserbaseServerConfig<DataSource>["jobExecution"]>["maintenanceStore"];
  readonly renderer?: AuthInteractionRenderer;
  readonly requestContext?: NextRequestContextConfig;
  readonly prepareIdentity?: (
    dataSource: DataSource,
    identity: DefaultIdentityService,
  ) => Promise<void>;
}

export interface ReferenceReserbaseHost {
  readonly authAdapter: DefaultAuthAdapter;
  readonly authInteractionService: ReturnType<typeof createAuthInteractionService>;
  readonly core: ReserbaseInstance;
  readonly coreConfig: ReserbaseConfig;
  readonly dataSource: DataSource;
  readonly resolveDeliveryRuntime: ReturnType<typeof createReferenceDeliveryComposition>["resolveRuntime"];
  readonly operations: AuthorizedCoreOperationServices;
  readonly publicMountPaths: PublicMountPaths;
  readonly server: ReserbaseServerInstance<DataSource>;
  readonly next: NextReserbaseInstance<DataSource>;
  readonly proxy: NextProxy;
}

export function createReferenceReserbase(config: ReferenceReserbaseConfig): ReferenceReserbaseHost {
  const { dataSource, identityConfiguration, credentialProtectionKey } = config;
  const compositionId = crypto.randomUUID();
  const publicMountPaths = createPublicMountPaths();
  const authIssuer = identityConfiguration.issuer;
  const authInteractionBasePath = identityConfiguration.interactionBasePath;
  const webhookSecrets = createReferenceWebhookSecretStore(credentialProtectionKey);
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
      return createdAuthAdapter.resolve(config.requestContext === undefined
        ? request
        : withCanonicalSessionCookie(request));
    },
  }) satisfies typeof createdAuthAdapter;
  const initializeReferenceCompositionDataSource = async () => {
    const initialized = await config.initializeDataSource();
    await config.prepareIdentity?.(initialized, authAdapter.identity);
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
    preparePublicCreation: config.preparePublicCreation,
    webhookSecrets,
  });
  const operations = createReferenceOperationServices({
    calendarBasePath: publicMountPaths.caldavPath,
    credentialProtectionKey,
    dataSource,
    preparePublicCreation: config.preparePublicCreation,
    expiredHoldActorPrincipalId: config.expiredHoldActorPrincipalId,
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
      check: config.checkReadiness,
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
      renderer: config.renderer ?? createNextAuthInteractionRenderer(),
      service: authInteractionService,
    },
    caldav: {
      requireAtomicProjection: true,
      async authenticate(request) {
        const auth = await caldavAuthenticate(request);
        return auth !== undefined
          && await hasActiveOrganizationMembership(dataSource, auth.principalId, auth.organizationId)
          ? auth : undefined;
      },
      resolveOccurrence: (scope, occurrenceId) => (
        createTypeOrmPublicOccurrenceRepository(dataSource).findById(scope, occurrenceId)
      ),
      async requestContext(auth, request) {
        await initializeReferenceCompositionDataSource();
        const runner = dataSource.createQueryRunner("master");
        try {
          const membership = await runner.manager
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
        } finally {
          await runner.release();
        }
      },
      store: createTypeOrmCalendarRepository(dataSource),
    },
    cors: {
      allowedOrigins: [identityConfiguration.publicOrigin],
    },
    publicMountPaths,
    diagnostics: config.diagnostics,
    operationalProbeAccess: createOperationalProbeBearerAccess(config.operationalProbeToken),
    decorateResponse(response) {
      response.headers.set(
        "x-reserbase-reference-composition",
        compositionId,
      );
      return response;
    },
    initializeDataSource: initializeReferenceCompositionDataSource,
    ...(config.migrationDiagnostics === undefined ? {} : { migrationDiagnostics: config.migrationDiagnostics }),
    ...(config.extensionRegistry === undefined ? {} : { extensionRegistry: config.extensionRegistry }),
    jobExecution: {
      maintenanceStore: config.maintenanceStore,
      delivery: {
        outboxStore: (initializedDataSource) => (
          createTypeOrmOutboxRepository(initializedDataSource)
        ),
        registry: delivery.registry,
      },
    },
  });
  const initialNext = createNextReserbase({ server, requestContext: config.requestContext });
  const next = Object.freeze({
    ...initialNext,
    GET: normalizeOrigin(initialNext.GET),
    POST: normalizeOrigin(initialNext.POST),
    PUT: normalizeOrigin(initialNext.PUT),
    PATCH: normalizeOrigin(initialNext.PATCH),
    DELETE: normalizeOrigin(initialNext.DELETE),
    HEAD: normalizeOrigin(initialNext.HEAD),
    OPTIONS: normalizeOrigin(initialNext.OPTIONS),
  });
  const proxy: NextProxy = (request) => {
    const { pathname } = new URL(request.url);
    const davPath = publicMountPaths.caldavPath;
    if (pathname !== davPath && !pathname.startsWith(`${davPath}/`)) return;
    return server.handle(withReferencePublicOrigin(request, identityConfiguration.publicOrigin));
  };

  function normalizeOrigin(method: (request: Request) => Promise<Response>) {
    return (request: Request) => method(withReferencePublicOrigin(
      request, identityConfiguration.publicOrigin,
    ));
  }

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

