import type {
  ReserbaseDataSource,
  ReserbaseServerInstance,
} from "@reserbase/server";

import {
  NextRequestBoundaryError,
  prepareNextRequest,
  resolveNextRequestContextConfig,
  type NextRequestContextConfig,
} from "./request-context.js";

export type RouteHandler = (request: Request) => Promise<Response>;

export interface NextRouteHandlers {
  readonly GET: RouteHandler;
  readonly POST: RouteHandler;
  readonly PUT: RouteHandler;
  readonly PATCH: RouteHandler;
  readonly DELETE: RouteHandler;
  readonly HEAD: RouteHandler;
  readonly OPTIONS: RouteHandler;
}

function boundaryError(error: NextRequestBoundaryError, head: boolean) {
  if (head) {
    return new Response(null, {
      status: error.status,
      headers: {
        "cache-control": "no-store",
        "content-type": "application/json",
        "x-request-id": error.requestId,
      },
    });
  }
  return Response.json({
    code: error.code,
    message: error.message,
    requestId: error.requestId,
  }, {
    status: error.status,
    headers: {
      "cache-control": "no-store",
      "x-request-id": error.requestId,
    },
  });
}

export function createNextRouteHandlers<
  TDataSource extends ReserbaseDataSource,
>(input: Readonly<{
  server: Pick<ReserbaseServerInstance<TDataSource>, "handle">;
  requestContext?: NextRequestContextConfig;
}>): NextRouteHandlers {
  const contextConfig = resolveNextRequestContextConfig(input.requestContext);
  const handle: RouteHandler = async (request) => {
    try {
      return await input.server.handle(
        prepareNextRequest(request, contextConfig).request,
      );
    } catch (error) {
      if (error instanceof NextRequestBoundaryError) return boundaryError(error, request.method === "HEAD");
      throw error;
    }
  };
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
