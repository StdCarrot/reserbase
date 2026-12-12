import {
  ADMIN_CAPABILITY_PERMISSIONS,
  AdminApp,
  type AdminClientSession,
} from "@reserbase/admin";
import {
  createClientSession,
  prepareNextRequest,
} from "@reserbase/next";
import { cookies, headers } from "next/headers.js";
import * as React from "react";

import { referenceNextReserbase } from "../../../../src/reserbase.js";

export const runtime = "nodejs";

export function renderReferenceAdministration(input: Readonly<{
  path?: readonly string[];
  session: AdminClientSession;
  csrfToken?: string;
}>) {
  const mountPath = referenceNextReserbase.publicMountPaths.administrationPath;
  const currentPath = input.path === undefined || input.path.length === 0
    ? mountPath
    : `${mountPath}/${input.path.join("/")}`;

  return (
    <AdminApp
      apiBaseUrl={referenceNextReserbase.publicMountPaths.apiPath}
      mountPath={mountPath}
      currentPath={currentPath}
      session={input.session}
      csrfCookieName={referenceNextReserbase.requestContext.csrfCookieName}
      csrfHeaderName={referenceNextReserbase.requestContext.csrfHeaderName}
      availableOperations={referenceNextReserbase.server.administrationOperationIds}
      {...(input.csrfToken === undefined ? {} : { csrfToken: input.csrfToken })}
    />
  );
}

export default async function ReferenceAdministrationPage(props: Readonly<{
  params: Promise<Readonly<{ path?: readonly string[] }>>;
}>) {
  const { path = [] } = await props.params;
  const requestHeaders = new Headers(await headers());
  const host = requestHeaders.get("x-forwarded-host")
    ?? requestHeaders.get("host")
    ?? "localhost";
  const protocol = requestHeaders.get("x-forwarded-proto")?.split(",")[0]
    ?? "http";
  const request = new Request(
    `${protocol}://${host}${referenceNextReserbase.publicMountPaths.administrationPath}`,
    { headers: requestHeaders },
  );
  const context = await referenceNextReserbase.server.core.resolveRequestContext(
    prepareNextRequest(request, referenceNextReserbase.requestContext).request,
  );
  const session = createClientSession({
    context,
    capabilities: ADMIN_CAPABILITY_PERMISSIONS,
  });
  const requestCookies = await cookies();
  const csrfCookieName = referenceNextReserbase.requestContext.csrfCookieName;

  return renderReferenceAdministration({
    path,
    session,
    ...(requestCookies.get(csrfCookieName)?.value === undefined
      ? {}
      : { csrfToken: requestCookies.get(csrfCookieName)?.value }),
  });
}
