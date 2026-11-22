import { createNextReserbase } from "@reserbase/next";
import { createReserbaseBookingHost } from "@reserbase/server/booking-host";
import {
  config, createIdentity, demoOrigin, initializeDataSource, organizationId,
  permissionIds, runtimeDataSource, sessionCookieName,
} from "../../../../lib/demo.mjs";

export const runtime = "nodejs";

const hostKey = Symbol.for("reserbase.booking-demo.host");

function createHandler() {
  const dataSource = runtimeDataSource();
  const identity = createIdentity(dataSource);
  const host = createReserbaseBookingHost({
    dataSource,
    publicMountPaths: config.mounts,
    initializeDataSource,
    async resolveRequestContext(request) {
      const token = (request.headers.get("cookie") ?? "")
        .split(";").map((cookie) => cookie.trim())
        .find((cookie) => cookie.startsWith(sessionCookieName + "="))
        ?.slice(sessionCookieName.length + 1);
      let session;
      if (token !== undefined) {
        await initializeDataSource();
        session = await identity.resolveSession({ token, organizationId, currentPermissionVersion: 1 });
      }
      return {
        requestId: crypto.randomUUID(), locale: "en", timeZone: "UTC",
        ...(session === undefined ? {
          principal: { kind: "anonymous" }, permissions: [],
        } : {
          organizationId: session.organizationId,
          principal: { kind: "principal", principalId: session.principalId },
          permissions: permissionIds.map((permissionId) => ({ permissionId })),
        }),
      };
    },
  });
  return createNextReserbase({ server: host, requestContext: { sessionCookieName } });
}

function handle(request) {
  const origin = demoOrigin();
  if (request.headers.get("host") !== new URL(origin).host) {
    return Response.json({ code: "NOT_FOUND" }, { status: 404 });
  }
  // This host accepts session cookies. Reject Authorization before the
  // adapter can classify the request as bearer-authenticated for CSRF.
  if (request.headers.has("authorization")) {
    return Response.json({
      code: "AUTHENTICATION_REQUIRED",
      message: "Use the demo session cookie.",
      requestId: crypto.randomUUID(),
    }, { status: 401, headers: { "cache-control": "no-store" } });
  }
  const { pathname, search } = new URL(request.url);
  // Next can construct the internal URL using localhost. The configured
  // loopback origin is the same-origin authority for the CSRF check.
  const normalized = new Request(origin + pathname + search, {
    method: request.method, headers: request.headers,
    ...(request.body === null ? {} : { body: request.body, duplex: "half" }),
  });
  const handler = globalThis[hostKey] ??= createHandler();
  return handler[request.method](normalized);
}

export const GET = handle;
export const POST = handle;
export const HEAD = handle;
export const OPTIONS = handle;
