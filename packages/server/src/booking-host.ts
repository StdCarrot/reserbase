import {
  correlateDiagnosticRequest,
  observeDiagnosticRequest,
  resolveDiagnostics,
  type ReserbaseDiagnostics,
} from "./diagnostics/request.js";

export type { ReserbaseDiagnostics } from "./diagnostics/request.js";
import type { ReserbaseInstance } from "@reserbase/core";
import {
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmPublicScheduleAvailabilityRepository,
  createTypeOrmRateLimitRepository,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";

import { createPublicAuthorizationService } from "./authorization/authorization-service.js";
import { createBookingService, type PublicBookingCreationPreparation } from "./bookings/booking-service.js";
import { CORE_ROUTES } from "./http/core-routes.js";
import { createCoreOpenApiDocument, type OpenApiDocument, type OpenApiOrganizationContext } from "./http/openapi.js";
import { resolveRateLimitConfig, type RateLimitConfig } from "./http/rate-limit.js";
import { createRestRouter, resolveCorsConfig, unmatchedEndpointResponse, type CorsConfig } from "./http/rest-router.js";
import { bindAuthorizedCoreOperation } from "./operations/bind-authorized-core-operation.js";
import type { AuthorizedCoreOperationServices } from "./operations/core-operation-services.js";
import { operationResult, organizationScope } from "./operations/operation-service-support.js";
import type { AvailabilityService } from "./operations/schedule-availability-service.js";
import { createPublicMountPaths, type PublicMountPaths } from "./public-mount-paths.js";

export interface ReserbaseBookingHostConfig {
  readonly dataSource: DataSource;
  readonly resolveRequestContext: ReserbaseInstance["resolveRequestContext"];
  readonly publicMountPaths?: Partial<PublicMountPaths>;
  readonly initializeDataSource?: () => Promise<DataSource>;
  readonly cors?: CorsConfig;
  readonly rateLimit?: RateLimitConfig;
  readonly openApiOrganizationContext?: OpenApiOrganizationContext;
  readonly enableHoldConfirmation?: boolean;
  readonly diagnostics?: ReserbaseDiagnostics;
  readonly preparePublicCreation?: PublicBookingCreationPreparation;
}

export interface ReserbaseBookingHost {
  readonly kind: "booking";
  readonly dataSource: DataSource;
  readonly publicMountPaths: PublicMountPaths;
  readonly openApiDocument: OpenApiDocument;
  handle(request: Request): Promise<Response>;
}

type BookingHostOperationId = "availability.read" | "booking.create" | "booking.cancel";
type BookingHostOperations = Pick<AuthorizedCoreOperationServices, BookingHostOperationId>
  & Partial<Pick<AuthorizedCoreOperationServices, "booking.confirmHold">>;

export function createReserbaseBookingHost(
  config: ReserbaseBookingHostConfig,
): ReserbaseBookingHost {
  if (typeof config !== "object" || config === null) {
    throw new TypeError("Reserbase booking host configuration is invalid.");
  }
  const { dataSource, initializeDataSource, resolveRequestContext } = config;
  if (
    typeof resolveRequestContext !== "function"
    || typeof dataSource?.isInitialized !== "boolean"
    || (initializeDataSource !== undefined && typeof initializeDataSource !== "function")
    || (config.enableHoldConfirmation !== undefined && typeof config.enableHoldConfirmation !== "boolean")
    || (config.openApiOrganizationContext !== undefined
      && config.openApiOrganizationContext !== "CREDENTIAL_BOUND"
      && config.openApiOrganizationContext !== "HOST_RESOLVED")
  ) {
    throw new TypeError("Reserbase booking host configuration is invalid.");
  }

  const diagnostics = resolveDiagnostics(config.diagnostics);
  const publicMountPaths = createPublicMountPaths(config.publicMountPaths);
  const rateLimit = resolveRateLimitConfig(config.rateLimit);
  const enableHoldConfirmation = config.enableHoldConfirmation === true;
  let initializing: Promise<void> | undefined;
  async function ensureInitialized() {
    if (initializing !== undefined) return initializing;
    if (dataSource.isInitialized) return;
    if (initializeDataSource === undefined) {
      throw new TypeError("The booking host requires an initialized DataSource.");
    }
    const attempt = Promise.resolve().then(async () => {
      if (await initializeDataSource() !== dataSource || !dataSource.isInitialized) {
        throw new TypeError("The booking host initializer must resolve its initialized DataSource.");
      }
    });
    initializing = attempt;
    try {
      await attempt;
    } finally {
      initializing = undefined;
    }
  }

  let bound: BookingHostOperations | undefined;
  function resolveOperations(): BookingHostOperations {
    if (bound !== undefined) return bound;
    const authorization = createPublicAuthorizationService({
      state: createTypeOrmPublicAuthorizationStateRepository(dataSource),
    });
    const availability = createTypeOrmPublicScheduleAvailabilityRepository(dataSource);
    const readAvailability: AvailabilityService["read"] = async (context, query) => (
      operationResult("VALUE", await availability.readAvailability(organizationScope(context), query))
    );
    const booking = createBookingService({ dataSource, preparePublicCreation: config.preparePublicCreation });
    bound = Object.freeze({
      "availability.read": bindAuthorizedCoreOperation(authorization, "availability.read", readAvailability),
      "booking.create": bindAuthorizedCoreOperation(authorization, "booking.create", booking.createPublic),
      "booking.cancel": bindAuthorizedCoreOperation(authorization, "booking.cancel", booking.cancelPublic),
      ...(enableHoldConfirmation ? {
        "booking.confirmHold": bindAuthorizedCoreOperation(authorization, "booking.confirmHold", booking.confirmHoldPublic),
      } : {}),
    });
    return bound;
  }

  const operations: BookingHostOperations = Object.freeze({
    "availability.read": (invocation) => resolveOperations()["availability.read"](invocation),
    "booking.create": (invocation) => resolveOperations()["booking.create"](invocation),
    "booking.cancel": (invocation) => resolveOperations()["booking.cancel"](invocation),
    ...(enableHoldConfirmation ? {
      "booking.confirmHold": (...args: Parameters<AuthorizedCoreOperationServices["booking.confirmHold"]>) => (
        resolveOperations()["booking.confirmHold"]!(...args)
      ),
    } : {}),
  });
  const routes = CORE_ROUTES.filter((route) => Object.hasOwn(operations, route.operationId));
  const router = createRestRouter({
    core: {
      async resolveRequestContext(request) {
        const context = await resolveRequestContext(request);
        correlateDiagnosticRequest(context);
        return context;
      },
    },
    operations,
    publicMountPaths,
    cors: resolveCorsConfig(config.cors),
    rateLimit: { ...rateLimit, store: rateLimit.store ?? createTypeOrmRateLimitRepository(dataSource) },
    initializeDataSource: ensureInitialized,
  });
  return Object.freeze({
    kind: "booking",
    dataSource,
    publicMountPaths,
    openApiDocument: createCoreOpenApiDocument({
      routes,
      apiPath: publicMountPaths.apiPath,
      organizationContext: config.openApiOrganizationContext ?? "CREDENTIAL_BOUND",
    }),
    handle(request: Request) {
      return observeDiagnosticRequest(diagnostics, dataSource, request, async () => (
        await router.handle(request) ?? unmatchedEndpointResponse(request)
      ));
    },
  });
}
