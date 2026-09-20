import type { ReserbaseInstance } from "@reserbase/core";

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
} from "./http/rest-router.js";
import {
  resolveRateLimitConfig,
  type RateLimitConfig,
  type ResolvedRateLimitConfig,
} from "./http/rate-limit.js";
import type { AuthProtocolRouteConfig } from "./auth/auth-routes.js";
import type { CredentialExchangeRouteConfig } from "./auth/exchange-routes.js";
import type { AuthInteractionRouteConfig } from "./auth/interaction-routes.js";

export interface ReserbaseDataSource {
  readonly isInitialized: boolean;
}

export interface ReserbaseServerConfig<
  TDataSource extends ReserbaseDataSource = ReserbaseDataSource,
> {
  readonly core: ReserbaseInstance;
  readonly dataSource: TDataSource;
  readonly operations?: AuthorizedCoreOperationServices;
  readonly extensionRegistry?: ExtensionRegistry;
  readonly publicMountPaths?: Partial<PublicMountPaths>;
  readonly cors?: CorsConfig;
  readonly rateLimit?: RateLimitConfig;
  readonly auth?: AuthProtocolRouteConfig;
  readonly credentialExchange?: CredentialExchangeRouteConfig;
  readonly authInteractions?: AuthInteractionRouteConfig;
  readonly decorateResponse?: (response: Response) => Response;
  readonly initializeDataSource?: () => Promise<TDataSource>;
}

export interface ResolvedReserbaseServerConfig<
  TDataSource extends ReserbaseDataSource = ReserbaseDataSource,
> {
  readonly core: ReserbaseInstance;
  readonly dataSource: TDataSource;
  readonly operations?: AuthorizedCoreOperationServices;
  readonly extensionRegistry?: ExtensionRegistry;
  readonly publicMountPaths: PublicMountPaths;
  readonly cors: ResolvedCorsConfig;
  readonly rateLimit: ResolvedRateLimitConfig;
  readonly auth?: AuthProtocolRouteConfig;
  readonly credentialExchange?: CredentialExchangeRouteConfig;
  readonly authInteractions?: AuthInteractionRouteConfig;
  readonly decorateResponse?: (response: Response) => Response;
  readonly initializeDataSource?: () => Promise<TDataSource>;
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
      config.operations !== undefined
      && !hasCompleteOperations(config.operations)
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
  ) {
    throw new TypeError("Reserbase server configuration is invalid");
  }

  return Object.freeze({
    core: config.core,
    dataSource: config.dataSource,
    ...(config.operations === undefined
      ? {}
      : { operations: config.operations }),
    ...(config.extensionRegistry === undefined
      ? {}
      : { extensionRegistry: config.extensionRegistry }),
    publicMountPaths: createPublicMountPaths(config.publicMountPaths),
    cors: resolveCorsConfig(config.cors),
    rateLimit: resolveRateLimitConfig(config.rateLimit),
    ...(config.auth === undefined ? {} : { auth: config.auth }),
    ...(config.credentialExchange === undefined
      ? {}
      : { credentialExchange: config.credentialExchange }),
    ...(config.authInteractions === undefined
      ? {}
      : { authInteractions: config.authInteractions }),
    ...(config.decorateResponse === undefined
      ? {}
      : { decorateResponse: config.decorateResponse }),
    ...(config.initializeDataSource === undefined
      ? {}
      : { initializeDataSource: config.initializeDataSource }),
  });
}
