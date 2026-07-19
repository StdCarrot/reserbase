import type {
  NextFetchEvent,
  NextProxy,
  NextRequest,
} from "next/server.js";

import type { NextReserbaseInstance } from "./create-next-reserbase.js";

export type { NextProxy } from "next/server.js";

function isDavPath(pathname: string, davPath: string) {
  return pathname === davPath || pathname.startsWith(`${davPath}/`);
}

export function composeReserbaseProxy(
  next: NextReserbaseInstance,
  existingProxy?: NextProxy,
): NextProxy {
  const server = next.server;
  const davPath = server.config.davPath;

  return async function composedProxy(
    request: NextRequest,
    context: NextFetchEvent,
  ) {
    if (isDavPath(new URL(request.url).pathname, davPath)) {
      return server.handle(request);
    }

    return existingProxy?.(request, context);
  };
}
