import type {
  PublicMountPaths,
  ReserbaseDataSource,
  ReserbaseServerInstance,
} from "@reserbase/server";
import type { NextRequestContextConfig } from "./request-context.js";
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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createNextReserbase<
  TDataSource extends ReserbaseDataSource,
>(
  config: NextReserbaseConfig<TDataSource>,
): NextReserbaseInstance<TDataSource> {
  if (
    !isObject(config)
    || !isObject(config.server)
    || !isObject(config.server.config)
    || !isObject(config.server.core)
    || !isObject(config.server.dataSource)
    || !isObject(config.server.publicMountPaths)
    || typeof config.server.dataSource.isInitialized !== "boolean"
    || typeof config.server.handle !== "function"
  ) {
    throw new TypeError("Next.js Reserbase configuration is invalid");
  }

  const server = config.server;
  const handlers = createNextRouteHandlers({
    server,
    ...(config.requestContext === undefined
      ? {}
      : { requestContext: config.requestContext }),
  });
  const authRouteHandlers = server.authRoutes === undefined
    ? undefined
    : createNextAuthRouteHandlers(server);

  return Object.freeze({
    server,
    publicMountPaths: server.publicMountPaths,
    ...handlers,
    ...(authRouteHandlers === undefined ? {} : { authRouteHandlers }),
    isApiRequest(request: Request) {
      const pathname = new URL(request.url).pathname;
      const apiPath = server.publicMountPaths.apiPath;
      return pathname === apiPath || pathname.startsWith(`${apiPath}/`);
    },
  });
}
