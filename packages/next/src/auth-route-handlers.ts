import type {
  ReserbaseDataSource,
  ReserbaseServerInstance,
} from "@reserbase/server";

import type {
  NextRouteHandlers,
  RouteHandler,
} from "./route-handlers.js";

export function createNextAuthRouteHandlers<
  TDataSource extends ReserbaseDataSource,
>(
  server: ReserbaseServerInstance<TDataSource>,
): NextRouteHandlers {
  if (
    typeof server !== "object"
    || server === null
    || server.authRoutes === undefined
    || typeof server.handle !== "function"
  ) {
    throw new TypeError("Next.js OAuth route configuration is invalid.");
  }
  const handle: RouteHandler = (request) => server.handle(request);
  return Object.freeze({
    GET: handle,
    POST: handle,
    PUT: handle,
    PATCH: handle,
    DELETE: handle,
    HEAD: handle,
    OPTIONS: handle,
  });
}
