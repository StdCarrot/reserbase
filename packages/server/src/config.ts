import { resolveDiagnostics, type ReserbaseDiagnostics } from "./diagnostics/request.js";
import {
  resolveOperationalProbeAccess,
  type OperationalProbeAccess,
} from "./diagnostics/probe-access.js";
import {
  resolveMigrationDiagnostics,
  type MigrationDiagnosticsConfig,
} from "./diagnostics/migrations.js";
import type {
  ReserbaseInstance,
  ReserbaseRequestContext,
} from "@reserbase/core";
import type {
  DavAuthenticationContext,
  DavCalendarStore,
} from "@reserbase/caldav";

import { CORE_OPERATION_IDS } from "./operations/core-operation-catalog.js";
import type { AuthorizedCoreOperationServices } from "./operations/core-operation-services.js";
import {
  isExtensionRegistry,
  type ExtensionRegistry,
} from "./extensions/extension-registry.js";
import {
  createPublicMountPaths,
  type PublicMountPaths,
} from "./public-mount-paths.js";
import {
  resolveCorsConfig,
  type CorsConfig,
  type ResolvedCorsConfig,
  type RestContextPolicy,
} from "./http/rest-router.js";
import {
  resolveRateLimitConfig,
  type RateLimitConfig,
  type ResolvedRateLimitConfig,
} from "./http/rate-limit.js";
import type { OpenApiOrganizationContext } from "./http/openapi.js";
import type { AuthProtocolRouteConfig } from "./auth/auth-routes.js";
import type { CredentialExchangeRouteConfig } from "./auth/exchange-routes.js";
import type { AuthInteractionRouteConfig } from "./auth/interaction-routes.js";
import type {
  CalDavBookingOperations,
  CalDavOccurrenceResolver,
} from "./caldav/caldav-booking-adapter.js";
import type { MaintenanceJobStore, OutboxStore } from "@reserbase/core";
import type { JobRegistry } from "./jobs/job-registry.js";

export interface ReserbaseJobExecutionConfig<TDataSource extends ReserbaseDataSource> {
  readonly maintenanceStore?: (dataSource: TDataSource) => MaintenanceJobStore | PromiseLike<MaintenanceJobStore>;
  readonly delivery?: Readonly<{
    outboxStore(dataSource: TDataSource): OutboxStore | PromiseLike<OutboxStore>;
    registry: JobRegistry;
  }>;
}

export interface ReserbaseDataSource {
  readonly isInitialized: boolean;
}

export interface CalDavServerConfig {
  authenticate(
    request: Request,
  ): Promise<DavAuthenticationContext | undefined>;
  requestContext(
    auth: DavAuthenticationContext,
    request: Request,
  ): ReserbaseRequestContext | Promise<ReserbaseRequestContext>;
  readonly bookingOperations?: CalDavBookingOperations;
  /** Require a transactional store and a booking operation that projects before commit. */
  readonly requireAtomicProjection?: boolean;
  readonly resolveOccurrence?: CalDavOccurrenceResolver;
  readonly store: DavCalendarStore;
}

export interface ReserbaseServerConfig<
  TDataSource extends ReserbaseDataSource = ReserbaseDataSource,
> {
  readonly core: ReserbaseInstance;
  readonly dataSource: TDataSource;
  readonly operations?: AuthorizedCoreOperationServices;
  readonly openApiOrganizationContext?: OpenApiOrganizationContext;
  readonly extensionRegistry?: ExtensionRegistry;
  readonly publicMountPaths?: Partial<PublicMountPaths>;
  readonly cors?: CorsConfig;
  readonly rateLimit?: RateLimitConfig;
  readonly restContextPolicy?: RestContextPolicy;
  readonly auth?: AuthProtocolRouteConfig;
  readonly credentialExchange?: CredentialExchangeRouteConfig;
  readonly authInteractions?: AuthInteractionRouteConfig;
  readonly caldav?: CalDavServerConfig;
  readonly diagnostics?: ReserbaseDiagnostics;
  readonly migrationDiagnostics?: MigrationDiagnosticsConfig;
  readonly operationalProbeAccess?: OperationalProbeAccess;
  readonly decorateResponse?: (response: Response) => Response;
  readonly initializeDataSource?: () => Promise<TDataSource>;
  readonly jobExecution?: ReserbaseJobExecutionConfig<TDataSource>;
}

export interface ResolvedReserbaseServerConfig<
  TDataSource extends ReserbaseDataSource = ReserbaseDataSource,
> {
  readonly core: ReserbaseInstance;
  readonly dataSource: TDataSource;
  readonly operations?: AuthorizedCoreOperationServices;
  readonly openApiOrganizationContext: OpenApiOrganizationContext;
  readonly extensionRegistry?: ExtensionRegistry;
  readonly publicMountPaths: PublicMountPaths;
  readonly cors: ResolvedCorsConfig;
  readonly rateLimit: ResolvedRateLimitConfig;
  readonly restContextPolicy?: RestContextPolicy;
  readonly auth?: AuthProtocolRouteConfig;
  readonly credentialExchange?: CredentialExchangeRouteConfig;
  readonly authInteractions?: AuthInteractionRouteConfig;
  readonly caldav?: CalDavServerConfig;
  readonly diagnostics?: ReserbaseDiagnostics;
  readonly migrationDiagnostics?: MigrationDiagnosticsConfig;
  readonly authorizeOperationalProbe: (request: Request) => boolean;
  readonly decorateResponse?: (response: Response) => Response;
  readonly initializeDataSource?: () => Promise<TDataSource>;
  readonly jobExecution?: ReserbaseJobExecutionConfig<TDataSource>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasCompleteOperations(
  value: unknown,
): value is AuthorizedCoreOperationServices {
  return isObject(value)
    && Object.keys(value).length === CORE_OPERATION_IDS.length
    && CORE_OPERATION_IDS.every((operationId) => (
      typeof value[operationId] === "function"
    ));
}

function hasCalDavBookingOperations(
  value: unknown,
): value is CalDavBookingOperations {
  if (!isObject(value)) return false;
  const operationIds = [
    "booking.create",
    "booking.reschedule",
    "booking.cancel",
  ] as const;
  return Object.keys(value).length === operationIds.length
    && operationIds.every((operationId) => (
      typeof value[operationId] === "function"
    ));
}

function hasJobExecutionConfig(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (value.maintenanceStore !== undefined && typeof value.maintenanceStore !== "function") return false;
  if (value.delivery !== undefined && (
    !isObject(value.delivery)
    || typeof value.delivery.outboxStore !== "function"
    || !isObject(value.delivery.registry)
    || typeof value.delivery.registry.resolve !== "function"
    || typeof value.delivery.registry.list !== "function"
  )) return false;
  return value.maintenanceStore !== undefined || value.delivery !== undefined;
}

function resolveRestContextPolicy(policy: RestContextPolicy | undefined): RestContextPolicy | undefined {
  if (policy === undefined) return undefined;
  if (typeof policy !== "object" || policy === null) {
    throw new TypeError("The REST context policy is invalid.");
  }
  const { check, read } = policy;
  if ((check !== undefined && typeof check !== "function")
    || (read !== undefined && (
      typeof read !== "object" || read === null
      || typeof read.path !== "string" || typeof read.result !== "function"
    ))) {
    throw new TypeError("The REST context policy is invalid.");
  }
  return Object.freeze({
    check,
    ...(read === undefined ? {} : { read: Object.freeze({ ...read }) }),
  });
}

export function resolveReserbaseServerConfig<
  TDataSource extends ReserbaseDataSource,
>(
  config: ReserbaseServerConfig<TDataSource>,
): ResolvedReserbaseServerConfig<TDataSource> {
  if (
    !isObject(config)
    || !isObject(config.core)
    || typeof config.core.health !== "function"
    || typeof config.core.readiness !== "function"
    || typeof config.core.resolveRequestContext !== "function"
    || !isObject(config.dataSource)
    || typeof config.dataSource.isInitialized !== "boolean"
    || (
      config.auth !== undefined
      && (
        !isObject(config.auth)
        || typeof config.auth.issuerPath !== "string"
        || typeof config.auth.handle !== "function"
      )
    )
    || (
      config.credentialExchange !== undefined
      && (
        !isObject(config.credentialExchange)
        || typeof config.credentialExchange.path !== "string"
        || typeof config.credentialExchange.exchange !== "function"
      )
    )
    || (
      config.authInteractions !== undefined
      && (
        !isObject(config.authInteractions)
        || typeof config.authInteractions.basePath !== "string"
        || typeof config.authInteractions.publicOrigin !== "string"
        || !isObject(config.authInteractions.renderer)
        || typeof config.authInteractions.renderer.render !== "function"
        || !isObject(config.authInteractions.service)
        || typeof config.authInteractions.service.view !== "function"
      )
    )
    || (
      config.caldav !== undefined
      && (
        !isObject(config.caldav)
        || typeof config.caldav.authenticate !== "function"
        || typeof config.caldav.requestContext !== "function"
        || (
          config.caldav.resolveOccurrence !== undefined
          && typeof config.caldav.resolveOccurrence !== "function"
        )
        || !isObject(config.caldav.store)
        || typeof config.caldav.store.get !== "function"
        || typeof config.caldav.store.list !== "function"
        || typeof config.caldav.store.put !== "function"
        || typeof config.caldav.store.delete !== "function"
        || typeof config.caldav.store.changes !== "function"
        || typeof config.caldav.store.withObjectLock !== "function"
        || (config.caldav.requireAtomicProjection !== undefined && typeof config.caldav.requireAtomicProjection !== "boolean")
        || (config.caldav.requireAtomicProjection === true && typeof config.caldav.store.withTransaction !== "function")
        || (
          config.caldav.bookingOperations !== undefined
          && !hasCalDavBookingOperations(
            config.caldav.bookingOperations,
          )
        )
        || (
          config.operations === undefined
          && config.caldav.bookingOperations === undefined
        )
      )
    )
    || (
      config.operations !== undefined
      && !hasCompleteOperations(config.operations)
    )
    || (
      config.openApiOrganizationContext !== undefined
      && config.openApiOrganizationContext !== "CREDENTIAL_BOUND"
      && config.openApiOrganizationContext !== "HOST_RESOLVED"
    )
    || (
      config.extensionRegistry !== undefined
      && !isExtensionRegistry(config.extensionRegistry)
    )
    || (
      config.decorateResponse !== undefined
      && typeof config.decorateResponse !== "function"
    )
    || (
      config.initializeDataSource !== undefined
      && typeof config.initializeDataSource !== "function"
    )
    || (
      config.jobExecution !== undefined
      && !hasJobExecutionConfig(config.jobExecution)
    )
  ) {
    throw new TypeError("Reserbase server configuration is invalid");
  }

  const diagnostics = resolveDiagnostics(config.diagnostics);
  const migrationDiagnostics = resolveMigrationDiagnostics(config.migrationDiagnostics);
  const restContextPolicy = resolveRestContextPolicy(config.restContextPolicy);
  return Object.freeze({
    core: config.core,
    dataSource: config.dataSource,
    openApiOrganizationContext: config.openApiOrganizationContext ?? "CREDENTIAL_BOUND",
    ...(config.operations === undefined
      ? {}
      : { operations: config.operations }),
    ...(config.extensionRegistry === undefined
      ? {}
      : { extensionRegistry: config.extensionRegistry }),
    publicMountPaths: createPublicMountPaths(config.publicMountPaths),
    cors: resolveCorsConfig(config.cors),
    rateLimit: resolveRateLimitConfig(config.rateLimit),
    ...(restContextPolicy === undefined ? {} : { restContextPolicy }),
    ...(config.auth === undefined ? {} : { auth: config.auth }),
    ...(config.credentialExchange === undefined
      ? {}
      : { credentialExchange: config.credentialExchange }),
    ...(config.authInteractions === undefined
      ? {}
      : { authInteractions: config.authInteractions }),
    ...(config.caldav === undefined ? {} : { caldav: config.caldav }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(migrationDiagnostics === undefined ? {} : { migrationDiagnostics }),
    authorizeOperationalProbe: resolveOperationalProbeAccess(config.operationalProbeAccess),
    ...(config.decorateResponse === undefined
      ? {}
      : { decorateResponse: config.decorateResponse }),
    ...(config.initializeDataSource === undefined
      ? {}
      : { initializeDataSource: config.initializeDataSource }),
    ...(config.jobExecution === undefined
      ? {}
      : { jobExecution: config.jobExecution }),
  });
}
