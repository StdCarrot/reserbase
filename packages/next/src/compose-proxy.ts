import type {
  NextFetchEvent,
  NextProxy,
  NextRequest,
} from "next/server.js";
import type { ReserbaseDataSource } from "@reserbase/server";

import type { NextReserbaseInstance } from "./create-next-reserbase.js";

export type { NextProxy } from "next/server.js";

function isDavPath(pathname: string, caldavPath: string) {
  return pathname === caldavPath || pathname.startsWith(`${caldavPath}/`);
}

export function composeReserbaseProxy<
  TDataSource extends ReserbaseDataSource,
>(
  next: NextReserbaseInstance<TDataSource>,
  existingProxy?: NextProxy,
): NextProxy {
  const server = next.server;
  const caldavPath = next.publicMountPaths.caldavPath;

  return async function composedProxy(
    request: NextRequest,
    context: NextFetchEvent,
  ) {
    if (isDavPath(new URL(request.url).pathname, caldavPath)) {
      return server.handle(request);
    }

    return existingProxy?.(request, context);
  };
}
