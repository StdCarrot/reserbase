import type { ReserbaseBookingHost } from "@reserbase/server/booking-host";
import type {
  PublicMountPaths,
  ReserbaseDataSource,
  ReserbaseServerInstance,
} from "@reserbase/server";
import {
  resolveNextRequestContextConfig,
  type NextRequestContextConfig,
  type ResolvedNextRequestContextConfig,
} from "./request-context.js";
import {
  createNextRouteHandlers,
  type NextRouteHandlers,
  type RouteHandler,
} from "./route-handlers.js";
import { createNextAuthRouteHandlers } from "./auth-route-handlers.js";

export type { RouteHandler } from "./route-handlers.js";

export interface NextReserbaseConfig<
  TDataSource extends ReserbaseDataSource = ReserbaseDataSource,
> {
  readonly server: ReserbaseServerInstance<TDataSource>;
  readonly requestContext?: NextRequestContextConfig;
}

export interface NextReserbaseInstance<
  TDataSource extends ReserbaseDataSource = ReserbaseDataSource,
> {
  readonly server: ReserbaseServerInstance<TDataSource>;
  readonly publicMountPaths: PublicMountPaths;
  readonly requestContext: ResolvedNextRequestContextConfig;
  readonly GET: RouteHandler;
  readonly POST: RouteHandler;
  readonly PUT: RouteHandler;
  readonly PATCH: RouteHandler;
  readonly DELETE: RouteHandler;
  readonly HEAD: RouteHandler;
  readonly OPTIONS: RouteHandler;
  readonly authRouteHandlers?: NextRouteHandlers;
  isApiRequest(request: Request): boolean;
}

export interface NextBookingHostConfig {
  readonly server: ReserbaseBookingHost;
  readonly requestContext?: NextRequestContextConfig;
}

export interface NextBookingHostInstance extends Omit<
  NextReserbaseInstance,
  "server" | "authRouteHandlers"
> {
  readonly server: ReserbaseBookingHost;
  readonly authRouteHandlers?: never;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isBookingHost(
  server: ReserbaseServerInstance | ReserbaseBookingHost,
): server is ReserbaseBookingHost {
  return "kind" in server && server.kind === "booking";
}

export function createNextReserbase<
  TDataSource extends ReserbaseDataSource,
>(
  config: NextReserbaseConfig<TDataSource>,
): NextReserbaseInstance<TDataSource>;
export function createNextReserbase(
  config: NextBookingHostConfig,
): NextBookingHostInstance;
export function createNextReserbase(
  config: NextReserbaseConfig | NextBookingHostConfig,
): NextReserbaseInstance | NextBookingHostInstance {
  if (
    !isObject(config)
    || !isObject(config.server)
    || !isObject(config.server.dataSource)
    || !isObject(config.server.publicMountPaths)
    || typeof config.server.dataSource.isInitialized !== "boolean"
    || typeof config.server.handle !== "function"
  ) {
    throw new TypeError("Next.js Reserbase configuration is invalid");
  }

  const server = config.server;
  const isFullServer = !isBookingHost(server);
  if (isFullServer
    ? !isObject(server.config) || !isObject(server.core)
    : !isObject(server.openApiDocument)
  ) {
    throw new TypeError("Next.js Reserbase configuration is invalid");
  }
  const requestContext = resolveNextRequestContextConfig(config.requestContext);
  const handlers = createNextRouteHandlers({ server, requestContext });
  const authRouteHandlers = !isFullServer || server.authRoutes === undefined
    ? undefined
    : createNextAuthRouteHandlers(server);

  const routes = {
    publicMountPaths: server.publicMountPaths,
    requestContext,
    ...handlers,
    isApiRequest(request: Request) {
      const pathname = new URL(request.url).pathname;
      const apiPath = server.publicMountPaths.apiPath;
      return pathname === apiPath || pathname.startsWith(`${apiPath}/`);
    },
  };
  return isFullServer
    ? Object.freeze({
      ...routes,
      server,
      ...(authRouteHandlers === undefined ? {} : { authRouteHandlers }),
    })
    : Object.freeze({ ...routes, server });
}
