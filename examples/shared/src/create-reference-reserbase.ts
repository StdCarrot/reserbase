import { createHmac } from "node:crypto";
import {
  createAuthAdapter,
  createAuthInteractionService,
  createDefaultIdentityService,
  createExchangeCredentialService,
  createExternalIdentityService,
  createOAuthManagementStore,
  hasActiveOrganizationMembership,
  verifyBearerAccessToken,
  type CreateAuthAdapterOptions,
  type DefaultAuthAdapter,
  type DefaultIdentityService,
  type ExternalIdentityService,
  type ExternalProviderView,
  type VerifiedExternalIdentity,
} from "@reserbase/auth";
import {
  createDavHeaderAuthenticator,
} from "@reserbase/caldav";
import {
  createReserbase,
  createSystemOperationScope,
  type OrganizationMembership,
  type ProbeResult,
  type ReserbaseConfig,
  type ReserbaseInstance,
  type ReserbaseRequestContext,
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
  HttpBoundaryError,
  REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
  createPublicMountPaths,
  createReserbaseServer,
  createSystemAuditService,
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
  createTypeOrmMaintenanceJobRepository,
  createTypeOrmOutboxRepository,
  createTypeOrmPublicOccurrenceRepository,
  createTypeOrmSystemAuditRepository,
} from "@reserbase/typeorm";
import { createReferenceDeliveryComposition } from "./delivery-runtime.js";
import { CUSTOMER_SESSION_HEADER, CUSTOMER_SESSION_PATH } from "./browser-session.js";
import { In, type DataSource, type EntityManager } from "typeorm";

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
    cookie.split("=", 1)[0]?.trim() !== "reserbase_session"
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
  readonly rateLimit?: ReserbaseServerConfig<DataSource>["rateLimit"];
  readonly operationalProbeToken?: string;
  readonly identityConfiguration: ReturnType<typeof resolveReferenceIdentityConfiguration>;
  readonly credentialProtectionKey: Uint8Array;
  readonly permissionVersion?: CreateAuthAdapterOptions["permissionVersion"];
  readonly externalProviders?: readonly ExternalProviderView[];
  readonly extensionRegistry?: ExtensionRegistry;
  readonly preparePublicCreation?: PublicBookingCreationPreparation;
  readonly schedulingCancellationReasons?: ReadonlySet<string>;
  readonly browserSession?: boolean;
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
  readonly externalSignIn: {
    begin: ExternalIdentityService["begin"];
    complete(input: Readonly<{
      authorize(input: Readonly<{ principalId: string }>): Promise<Readonly<{ organizationId?: string }> | undefined>;
      providerId: string;
      redirectUri: string;
      state: string;
      verifier: () => Promise<VerifiedExternalIdentity>;
    }>): ReturnType<DefaultIdentityService["issueSession"]>;
  };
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
  const mfaRequiredOrganizationIds = identityConfiguration.mfaRequiredOrganizationIds;
  const permissionVersion = config.permissionVersion ?? (async () => 0);
  const externalProviders = (config.externalProviders ?? []).map((provider) => ({ ...provider }));
  const externalProviderIds = new Set(externalProviders.map(({ id }) => id));
  const normalizeAuthRequest = config.requestContext === undefined
    ? (request: Request) => request
    : withCanonicalSessionCookie;
  const webhookSecrets = createReferenceWebhookSecretStore(credentialProtectionKey);
  const requiresTotp: CreateAuthAdapterOptions["requiresTotp"] = mfaRequiredOrganizationIds === undefined
    ? undefined : async (principalId, manager) => {
      if (await manager.getRepository("ReserbasePrincipalSystemRole").existsBy({ principalId, role: "SYSTEM_ADMIN" })) {
        return true;
      }
      const memberships = await manager.getRepository<OrganizationMembership>("ReserbaseMembership")
        .createQueryBuilder("membership")
        .innerJoin("ReserbaseOrganization", "organization", "organization.organizationId = membership.organizationId")
        .where({ principalId, state: "ACTIVE", organizationId: In(mfaRequiredOrganizationIds) })
        .andWhere("organization.state = :active", { active: "ACTIVE" })
        .getMany();
      return memberships.some(({ roles }) => roles.includes("ORG_ADMIN"));
    };
  const createdAuthAdapter = createAuthAdapter({
    credentialProtectionKey,
    dataSource,
    interactiveAudit: {
      async append(event, manager, requestId) {
        const scope = createSystemOperationScope({
          principal: { kind: "principal", principalId: event.principalId },
          requestId,
        });
        const audit = createSystemAuditService({ store: createTypeOrmSystemAuditRepository(dataSource, manager) });
        await audit.append(scope, {
          action: event.action,
          target: event.sessionId === undefined
            ? { type: "principal", id: event.principalId }
            : { type: "auth-session", id: event.sessionId },
          changeSummary: event.credentialId === undefined ? {} : { credentialId: event.credentialId },
        });
      },
    },
    issuer: authIssuer,
    permissionVersion,
    publicOrigin: identityConfiguration.publicOrigin,
    publicClients: [{
      clientId: "reserbase-reference-public",
      redirectUris: [identityConfiguration.publicClientRedirectUri],
    }],
    resourceAudience: identityConfiguration.resourceAudience,
    resourceScopes: ["api:read", "api:write", "calendar:read", "calendar:write"],
    requiresTotp,
  });
  const authAdapter = Object.freeze({
    ...createdAuthAdapter,
    managementCapabilities: Object.freeze([
      ...createdAuthAdapter.managementCapabilities, "manage-clients", "manage-signing-keys",
    ] as const),
    oauth: Object.freeze({
      ...createdAuthAdapter.oauth,
      async handle(request: Request) {
        await initializeReferenceCompositionDataSource();
        return createdAuthAdapter.oauth.handle(withReferencePublicOrigin(
          normalizeAuthRequest(request),
          identityConfiguration.publicOrigin,
        ));
      },
    }),
    async resolve(request: Request) {
      await initializeReferenceCompositionDataSource();
      return createdAuthAdapter.resolve(normalizeAuthRequest(request));
    },
  }) satisfies typeof createdAuthAdapter;
  const initializeReferenceCompositionDataSource = async () => {
    const initialized = await config.initializeDataSource();
    await config.prepareIdentity?.(initialized, authAdapter.identity);
    return initialized;
  };
  const externalIdentity = createExternalIdentityService({ credentialProtectionKey, dataSource });
  function requireExternalProvider(providerId: string) {
    if (!externalProviderIds.has(providerId)) throw new TypeError("External identity transaction is invalid.");
  }

  const externalSignIn: ReferenceReserbaseHost["externalSignIn"] = {
    async begin(input) {
      requireExternalProvider(input.providerId);
      await initializeReferenceCompositionDataSource();
      return externalIdentity.begin(input);
    },
    async complete({ authorize, providerId, redirectUri, state, verifier }) {
      requireExternalProvider(providerId);
      await initializeReferenceCompositionDataSource();
      const { principalId } = await externalIdentity.complete({
        expectedTransaction: { providerId, redirectUri }, state, verifier,
      });
      const context = await authorize({ principalId });
      if (context === undefined) throw new TypeError("The external identity cannot sign in.");
      const { organizationId } = context;
      if (organizationId !== undefined
        && !await hasActiveOrganizationMembership(dataSource, principalId, organizationId)) {
        throw new TypeError("The external identity has no active membership in this organization.");
      }
      if (requiresTotp !== undefined) {
        const runner = dataSource.createQueryRunner("master");
        try {
          if (await requiresTotp(principalId, runner.manager)) {
            throw new TypeError("The account requires local multi-factor authentication.");
          }
        } finally {
          await runner.release();
        }
      }
      return authAdapter.identity.issueSession({
        expiresInSeconds: 12 * 60 * 60,
        organizationId,
        permissionVersion: await permissionVersion({
          ...(organizationId === undefined ? {} : { organizationId }),
          principalId,
        }),
        principalId,
        source: "EXTERNAL",
      });
    },
  };
  const resolveOAuthManagement = retryableSingleFlight(async () => {
    await initializeReferenceCompositionDataSource();
    return createOAuthManagementStore({
      credentialProtectionKey,
      dataSource,
    });
  });
  const bindExchangeCredentials = (manager?: EntityManager) => (
    createExchangeCredentialService({
      audience: identityConfiguration.resourceAudience,
      credentialProtectionKey,
      dataSource,
      issuer: authIssuer,
      permissionVersion,
      repository: createTypeOrmExchangeCredentialRepository(dataSource, manager),
    })
  );
  const resolveExchangeCredentials = retryableSingleFlight(async () => {
    await initializeReferenceCompositionDataSource();
    return bindExchangeCredentials();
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
    schedulingCancellationReasons: config.schedulingCancellationReasons,
    expiredHoldActorPrincipalId: config.expiredHoldActorPrincipalId,
    identity: authAdapter.identity,
    initializeDataSource: initializeReferenceCompositionDataSource,
    resolveExchangeCredentials,
    resolveTransactionalCredentials: bindExchangeCredentials,
    resolveTransactionalIdentity(administrativeManager) {
      return createDefaultIdentityService({ credentialProtectionKey, dataSource, administrativeManager });
    },
    resolveTransactionalOAuthManagement(administrativeManager) {
      return createOAuthManagementStore({ credentialProtectionKey, dataSource, administrativeManager });
    },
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
    externalProviders,
    identity: authAdapter.identity,
    interactionBasePath: authInteractionBasePath,
    permissionVersion,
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
          permissionVersion,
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
  function browserSessionGeneration(context: ReserbaseRequestContext) {
    return context.principal.kind === "principal" && context.sessionId !== undefined
      ? createHmac("sha256", credentialProtectionKey).update(JSON.stringify([
          "example-browser-session", context.sessionId, context.principal.principalId, context.organizationId,
        ])).digest("base64url")
      : "anonymous";
  }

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
    rateLimit: config.rateLimit,
    ...(config.browserSession ? {
      restContextPolicy: {
        read: {
          path: CUSTOMER_SESSION_PATH,
          result: (context) => ({ generation: browserSessionGeneration(context) }),
        },
        check(request, context) {
          const supplied = request.headers.get(CUSTOMER_SESSION_HEADER);
          if (supplied !== null && supplied !== browserSessionGeneration(context)) {
            throw new HttpBoundaryError("BROWSER_SESSION_CHANGED", "The browser session changed.", 409, {
              headers: { [CUSTOMER_SESSION_HEADER]: "changed" },
            });
          }
        },
      },
    } : {}),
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
      maintenanceStore: config.maintenanceStore ?? ((initializedDataSource) => (
        createTypeOrmMaintenanceJobRepository(initializedDataSource, {
          actorPrincipalId: config.expiredHoldActorPrincipalId ?? REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
          webhookSecrets,
        })
      )),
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
    return (request: Request) => method(withReferencePublicOrigin(request, identityConfiguration.publicOrigin));
  }

  return Object.freeze({
    authAdapter,
    authInteractionService,
    core,
    coreConfig,
    dataSource,
    externalSignIn: Object.freeze(externalSignIn),
    resolveDeliveryRuntime: delivery.resolveRuntime,
    operations,
    publicMountPaths,
    server,
    next,
    proxy,
  });
}

