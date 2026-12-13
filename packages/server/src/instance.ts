import { isSeriesCalendarProjectionHref } from "./caldav/calendar-series-projection.js";
import {
  correlateDiagnosticRequest,
  markDiagnosticOperation,
  observeDiagnosticRequest,
  withDiagnostics,
} from "./diagnostics/request.js";
import {
  resolveReserbaseServerConfig,
  type ReserbaseDataSource,
  type ReserbaseServerConfig,
  type ResolvedReserbaseServerConfig,
} from "./config.js";
import { boundedOperationalCheck, createReadinessCheck } from "./diagnostics/health.js";
import { createMigrationDiagnosticsCheck } from "./diagnostics/migrations.js";
import type { AuthorizedCoreOperationServices } from "./operations/core-operation-services.js";
import type { PublicMountPaths } from "./public-mount-paths.js";
import type { ExtensionRegistry } from "./extensions/extension-registry.js";
import { createTypeOrmRateLimitRepository } from "@reserbase/typeorm";
import type { AuthManagementCapability } from "@reserbase/core";
import type { CoreOperationId } from "./operations/core-operation-catalog.js";
import { createRestRouter, unmatchedEndpointResponse } from "./http/rest-router.js";
import { createConfiguredOpenApiDocument, type OpenApiDocument } from "./http/openapi.js";
import {
  createAuthProtocolRoutes,
  type AuthProtocolRoutes,
} from "./auth/auth-routes.js";
import {
  createCredentialExchangeRoutes,
  type CredentialExchangeRoutes,
} from "./auth/exchange-routes.js";
import {
  createAuthInteractionRoutes,
  type AuthInteractionRoutes,
} from "./auth/interaction-routes.js";
import {
  createDavRouter,
  type DavAuthenticationContext,
  type DavRouter,
} from "@reserbase/caldav";
import { createCalDavBookingAdapter } from "./caldav/caldav-booking-adapter.js";
import { hashRateLimitKey } from "./http/rate-limit.js";
import {
  createBoundedJobExecution,
  type BoundedJobExecution,
  type BoundedJobRunInput,
  type BoundedJobRunResult,
  validateBoundedJobRunInput,
} from "./jobs/job-execution.js";
import {
  absoluteJobDeadline,
  createAbsoluteJobDeadline,
  raceWithAbsoluteJobDeadline,
} from "./jobs/job-deadline.js";

export interface ReserbaseServerInstance<
  TDataSource extends ReserbaseDataSource = ReserbaseDataSource,
> {
  readonly config: ResolvedReserbaseServerConfig<TDataSource>;
  readonly core: ResolvedReserbaseServerConfig<TDataSource>["core"];
  readonly dataSource: TDataSource;
  readonly operations?: AuthorizedCoreOperationServices;
  readonly administrationOperationIds: readonly CoreOperationId[];
  readonly openApiDocument: OpenApiDocument;
  readonly extensionRegistry?: ExtensionRegistry;
  readonly publicMountPaths: PublicMountPaths;
  readonly authRoutes?: AuthProtocolRoutes;
  readonly credentialExchangeRoutes?: CredentialExchangeRoutes;
  readonly authInteractionRoutes?: AuthInteractionRoutes;
  readonly caldavRoutes?: DavRouter;
  readonly jobExecution?: BoundedJobExecution;
  handle(request: Request): Promise<Response>;
}

const HEALTH_ALLOW = "GET, HEAD, OPTIONS";
const PROBE_HEADERS = { "cache-control": "no-store" };
const MAX_CONCURRENT_DAV_AUTHENTICATIONS = 64;
const INVALID_INITIALIZER_RESULT =
  "The Reserbase DataSource initializer must resolve the configured initialized DataSource";
const ADMINISTRATION_CAPABILITIES: Readonly<Record<string, AuthManagementCapability>> = Object.freeze({
  user: "manage-users",
  multiFactor: "manage-users",
  externalIdentity: "manage-users",
  authSession: "manage-sessions",
  apiCredential: "manage-credentials",
  applicationPassword: "manage-credentials",
  oauthClient: "manage-clients",
  signingKey: "manage-signing-keys",
});

function administrationOperations(config: Pick<ResolvedReserbaseServerConfig, "core" | "operations">) {
  const supported = new Set(config.core.authManagementCapabilities);
  const operations = Object.keys(config.operations ?? {}) as CoreOperationId[];
  return Object.freeze(operations.filter((operationId) => {
    const capability = ADMINISTRATION_CAPABILITIES[operationId.split(".")[0]!];
    return capability === undefined || supported.has(capability);
  }));
}

function jsonResponse(value: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  headers.set("content-type", "application/json; charset=utf-8");

  return new Response(JSON.stringify(value), { ...init, headers });
}

async function operationalProbeResponse(
  request: Request,
  probe: () => { body: unknown; status: number }
    | Promise<{ body: unknown; status: number }>,
) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { ...PROBE_HEADERS, allow: HEALTH_ALLOW },
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ code: "METHOD_NOT_ALLOWED" }, {
      status: 405,
      headers: { ...PROBE_HEADERS, allow: HEALTH_ALLOW },
    });
  }

  const { body, status } = await probe();
  if (request.method === "HEAD") {
    return new Response(null, {
      status,
      headers: {
        ...PROBE_HEADERS,
        "content-type": "application/json; charset=utf-8",
      },
    });
  }
  return jsonResponse(body, { status, headers: PROBE_HEADERS });
}

function isDavPath(pathname: string, caldavPath: string) {
  return pathname === caldavPath || pathname.startsWith(`${caldavPath}/`);
}

export function createReserbaseServer<TDataSource extends ReserbaseDataSource>(
  suppliedConfig: ReserbaseServerConfig<TDataSource>,
): ReserbaseServerInstance<TDataSource> {
  const config = resolveReserbaseServerConfig(suppliedConfig);
  const checkReadiness = createReadinessCheck(config.core, config.extensionRegistry);
  const checkMigrations = createMigrationDiagnosticsCheck(config.migrationDiagnostics);
  const { apiPath } = config.publicMountPaths;
  const livenessPaths = new Set([
    "/api/reserbase/health/live",
    "/api/reserbase/liveness",
    `${apiPath}/liveness`,
  ]);
  const readinessPaths = new Set([
    "/api/reserbase/health/ready",
    "/api/reserbase/readiness",
    `${apiPath}/readiness`,
  ]);
  const migrationPaths = new Set([
    "/api/reserbase/health/migrations",
    `${apiPath}/migrations`,
  ]);
  const legacyHealthPath = "/api/reserbase/health";
  const contextRead = config.restContextPolicy?.read;
  if (contextRead !== undefined) {
    const path = `${apiPath}${contextRead.path}`;
    if (livenessPaths.has(path) || readinessPaths.has(path) || migrationPaths.has(path) || path === legacyHealthPath) {
      throw new TypeError("The REST context read path collides with an operational probe.");
    }
  }
  const decorate = config.decorateResponse ?? ((response: Response) => response);
  const initializeDataSource = async () => {
    if (
      config.dataSource.isInitialized
      || config.initializeDataSource === undefined
    ) {
      return;
    }

    const initializedDataSource = await config.initializeDataSource();
    if (
      initializedDataSource !== config.dataSource
      || !config.dataSource.isInitialized
    ) {
      throw new TypeError(INVALID_INITIALIZER_RESULT);
    }
  };
  const checkLegacyHealth = boundedOperationalCheck<{ body: unknown; status: number }>(
    async () => {
      await initializeDataSource();
      return { body: await config.core.health(), status: 200 };
    },
    (reason) => ({
      body: { code: reason === "timeout" ? "HEALTH_CHECK_TIMEOUT" : "HEALTH_CHECK_FAILED" },
      status: 503,
    }),
  );
  const rateLimit = {
    ...config.rateLimit,
    store: config.rateLimit.store
      ?? createTypeOrmRateLimitRepository(config.dataSource as never),
  } as const;
  const jobExecution: BoundedJobExecution | undefined = config.jobExecution === undefined
    ? undefined
      : Object.freeze({
        async runOnce(input: BoundedJobRunInput): Promise<BoundedJobRunResult> {
          return withDiagnostics(config.diagnostics, config.dataSource, async () => {
            const validatedInput = validateBoundedJobRunInput(input);
            const deadlineAtMilliseconds = createAbsoluteJobDeadline(
              validatedInput.deadlineMilliseconds,
            );
            await raceWithAbsoluteJobDeadline(
              () => initializeDataSource(),
              deadlineAtMilliseconds,
            );
            if (validatedInput.kind === "MAINTENANCE") {
              const factory = config.jobExecution!.maintenanceStore;
              if (factory === undefined) {
                throw new TypeError("Maintenance job execution is not configured.");
              }
              const maintenanceStore = await raceWithAbsoluteJobDeadline(
                () => factory(config.dataSource),
                deadlineAtMilliseconds,
              );
              return createBoundedJobExecution({
                [absoluteJobDeadline]: deadlineAtMilliseconds,
                maintenanceStore,
              }).runOnce(validatedInput);
            }
            const delivery = config.jobExecution!.delivery;
            if (delivery === undefined) {
              throw new TypeError("Delivery outbox execution is not configured.");
            }
            const outboxStore = await raceWithAbsoluteJobDeadline(
              () => delivery.outboxStore(config.dataSource),
              deadlineAtMilliseconds,
            );
            return createBoundedJobExecution({
              [absoluteJobDeadline]: deadlineAtMilliseconds,
              delivery: { outboxStore, registry: delivery.registry },
            }).runOnce(validatedInput);
          });
        },
      });
  async function resolveRequestContext(request: Request) {
    const context = await config.core.resolveRequestContext(request);
    correlateDiagnosticRequest(context);
    return context;
  }
  const restRouter = config.operations === undefined
      && config.extensionRegistry === undefined
      && config.restContextPolicy?.read === undefined
    ? undefined
    : createRestRouter({
        core: { resolveRequestContext },
        ...(config.operations === undefined ? {} : { operations: config.operations }),
        ...(config.extensionRegistry === undefined
          ? {}
          : { extensionRegistry: config.extensionRegistry }),
        publicMountPaths: config.publicMountPaths,
        cors: config.cors,
        rateLimit,
        ...(config.restContextPolicy === undefined ? {} : { contextPolicy: config.restContextPolicy }),
        initializeDataSource,
      });
  const authRoutes = config.auth === undefined
    ? undefined
    : createAuthProtocolRoutes({
        config: config.auth,
        initializeDataSource,
        rateLimit,
        resolveRequestContext,
      });
  const credentialExchangeRoutes = config.credentialExchange === undefined
    ? undefined
    : createCredentialExchangeRoutes({
        config: config.credentialExchange,
        initializeDataSource,
        rateLimit,
        resolveRequestContext,
      });
  const authInteractionRoutes = config.authInteractions === undefined
    ? undefined
    : createAuthInteractionRoutes({
        config: config.authInteractions,
        initializeDataSource,
        rateLimit,
        resolveRequestContext,
      });
  const caldavContexts = new WeakMap<
    Request,
    Promise<Awaited<ReturnType<
      NonNullable<typeof config.caldav>["requestContext"]
    >>>
  >();
  const caldavRequestContext = config.caldav === undefined
    ? undefined
    : (auth: DavAuthenticationContext, request: Request) => {
        const existing = caldavContexts.get(request);
        if (existing !== undefined) return existing;
        const resolved = Promise.resolve(config.caldav!.requestContext(auth, request))
          .then((context) => {
            correlateDiagnosticRequest(context);
            return context;
          });
        caldavContexts.set(request, resolved);
        return resolved;
      };
  let pendingDavAuthentications = 0;
  const davAuthenticationBusy = new Error("CalDAV authentication capacity is exhausted.");
  const caldavRouter = config.caldav === undefined
    ? undefined
    : createDavRouter({
        async authenticate(request) {
          if (pendingDavAuthentications >= MAX_CONCURRENT_DAV_AUTHENTICATIONS) {
            throw davAuthenticationBusy;
          }
          pendingDavAuthentications += 1;
          try {
            await initializeDataSource();
            return await config.caldav!.authenticate(request);
          } finally {
            pendingDavAuthentications -= 1;
          }
        },
        basePath: config.publicMountPaths.caldavPath,
        bookings: createCalDavBookingAdapter({
          operations: config.caldav.bookingOperations ?? config.operations!,
          requestContext: caldavRequestContext!,
          resolveOccurrence: config.caldav.resolveOccurrence,
        }),
        async rateLimit(request, auth) {
          const context = await caldavRequestContext!(auth, request);
          const key = await rateLimit.key(request, context);
          const result = await rateLimit.store.consume({
            bucketKey: hashRateLimitKey(`caldav:${key}`),
            limit: rateLimit.limit,
            windowSeconds: rateLimit.windowSeconds,
          });
          return result.allowed;
        },
        store: config.caldav.store,
        requireAtomicProjection: config.caldav.requireAtomicProjection,
        isReadOnlyHref: isSeriesCalendarProjectionHref,
      });
  const caldavRoutes: DavRouter | undefined = caldavRouter === undefined
    ? undefined
    : Object.freeze({
        async handle(request: Request) {
          try {
            return await caldavRouter.handle(request);
          } catch (error) {
            if (error !== davAuthenticationBusy) throw error;
            return new Response(null, {
              status: 503,
              headers: { "cache-control": "no-store", "retry-after": "1" },
            });
          }
        },
      });

  async function handleRequest(request: Request) {
    const pathname = new URL(request.url).pathname;
    if (livenessPaths.has(pathname)) {
      markDiagnosticOperation("liveness");
      return decorate(await operationalProbeResponse(request, () => ({
        body: { components: [{ name: "process", status: "available" }] },
        status: 200,
      })));
    }
    const isReadiness = readinessPaths.has(pathname);
    const isMigrationDiagnostics = migrationPaths.has(pathname);
    const isHealthRequest = pathname === legacyHealthPath;
    if ((isReadiness || isMigrationDiagnostics || isHealthRequest)
      && !config.authorizeOperationalProbe(request)) {
      return decorate(new Response(null, { status: 404, headers: PROBE_HEADERS }));
    }

    if (isReadiness) {
      markDiagnosticOperation("readiness");
      return decorate(await operationalProbeResponse(request, async () => {
        const body = await checkReadiness();
        const unavailable = body.components.some(({ status }) => status === "unavailable");
        return { body, status: unavailable ? 503 : 200 };
      }));
    }

    if (isMigrationDiagnostics) {
      markDiagnosticOperation("migrationDiagnostics");
      return decorate(await operationalProbeResponse(request, async () => {
        const body = await checkMigrations();
        return { body, status: body.status === "current" ? 200 : 503 };
      }));
    }

    if (isHealthRequest) {
      markDiagnosticOperation("legacyHealth");
      return decorate(await operationalProbeResponse(request, checkLegacyHealth));
    }

    if (isDavPath(pathname, config.publicMountPaths.caldavPath)) {
      if (caldavRoutes === undefined) {
        return decorate(new Response(null, { status: 404, headers: PROBE_HEADERS }));
      }
      const response = await caldavRoutes.handle(request);
      if (response !== null) {
        markDiagnosticOperation("caldav");
        return decorate(response);
      }
    }

    if (credentialExchangeRoutes !== undefined) {
      const response = await credentialExchangeRoutes.handle(request);
      if (response !== null) {
        markDiagnosticOperation("credentialExchange");
        return decorate(response);
      }
    }

    if (authInteractionRoutes !== undefined) {
      const response = await authInteractionRoutes.handle(request);
      if (response !== null) {
        markDiagnosticOperation("authInteraction");
        return decorate(response);
      }
    }

    if (authRoutes !== undefined) {
      const response = await authRoutes.handle(request);
      if (response !== null) {
        markDiagnosticOperation("oauth");
        return decorate(response);
      }
    }

    if (restRouter !== undefined) {
      const response = await restRouter.handle(request);
      if (response !== null) return decorate(response);
    }

    return decorate(unmatchedEndpointResponse(request));
  }

  return Object.freeze({
    config,
    core: config.core,
    dataSource: config.dataSource,
    administrationOperationIds: administrationOperations(config),
    openApiDocument: createConfiguredOpenApiDocument(config.extensionRegistry?.extensions ?? [], {
      organizationContext: config.openApiOrganizationContext,
      apiPath,
      operations: Object.keys(config.operations ?? {}),
    }),
    publicMountPaths: config.publicMountPaths,
    ...(config.operations === undefined
      ? {}
      : { operations: config.operations }),
    ...(config.extensionRegistry === undefined
      ? {}
      : { extensionRegistry: config.extensionRegistry }),
    ...(authRoutes === undefined ? {} : { authRoutes }),
    ...(credentialExchangeRoutes === undefined
      ? {}
      : { credentialExchangeRoutes }),
    ...(authInteractionRoutes === undefined
      ? {}
      : { authInteractionRoutes }),
    ...(caldavRoutes === undefined ? {} : { caldavRoutes }),
    ...(jobExecution === undefined ? {} : { jobExecution }),
    handle(request: Request) {
      return observeDiagnosticRequest(config.diagnostics, config.dataSource, request, () => handleRequest(request));
    },
  });
}
