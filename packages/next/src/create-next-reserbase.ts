import type { ReserbaseServerInstance } from "@reserbase/server";

export type RouteHandler = (request: Request) => Promise<Response>;

export interface NextReserbaseConfig {
  readonly server: ReserbaseServerInstance;
}

export interface NextReserbaseInstance {
  readonly server: ReserbaseServerInstance;
  readonly GET: RouteHandler;
  readonly POST: RouteHandler;
  readonly PUT: RouteHandler;
  readonly PATCH: RouteHandler;
  readonly DELETE: RouteHandler;
  readonly HEAD: RouteHandler;
  readonly OPTIONS: RouteHandler;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createNextReserbase(
  config: NextReserbaseConfig,
): NextReserbaseInstance {
  if (
    !isObject(config)
    || !isObject(config.server)
    || !isObject(config.server.config)
    || !isObject(config.server.core)
    || !isObject(config.server.dataSource)
    || typeof config.server.dataSource.isInitialized !== "boolean"
    || typeof config.server.handle !== "function"
  ) {
    throw new TypeError("Next.js Reserbase configuration is invalid");
  }

  const server = config.server;
  const handle: RouteHandler = (request) => server.handle(request);

  return Object.freeze({
    server,
    GET: handle,
    POST: handle,
    PUT: handle,
    PATCH: handle,
    DELETE: handle,
    HEAD: handle,
    OPTIONS: handle,
  });
}
