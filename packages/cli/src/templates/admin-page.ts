export function renderAdminPage(importPath: string) {
  return `import { ADMIN_CAPABILITY_PERMISSIONS, AdminApp } from "@reserbase/admin";
import { createClientSession, prepareNextRequest } from "@reserbase/next";
import { cookies, headers } from "next/headers";

import { getReserbase } from ${JSON.stringify(importPath)};

export const runtime = "nodejs";

export default async function ReserbaseAdministration({ params }: {
  params: Promise<{ path?: string[] }>;
}) {
  const { path = [] } = await params;
  const instance = getReserbase();
  const { administrationPath, apiPath } = instance.publicMountPaths;
  const requestHeaders = new Headers(await headers());
  const currentPath = path.length === 0
    ? administrationPath
    : administrationPath + "/" + path.map(encodeURIComponent).join("/");
  const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host") ?? "localhost";
  const protocol = requestHeaders.get("x-forwarded-proto")?.split(",")[0] ?? "http";
  const request = new Request(new URL(currentPath, protocol + "://" + host), {
    headers: requestHeaders,
  });
  const context = await instance.server.core.resolveRequestContext(
    prepareNextRequest(request, instance.requestContext).request,
  );
  const session = createClientSession({ context, capabilities: ADMIN_CAPABILITY_PERMISSIONS });
  const { csrfCookieName, csrfHeaderName } = instance.requestContext;
  const csrfToken = (await cookies()).get(csrfCookieName)?.value;

  return <AdminApp
    apiBaseUrl={apiPath}
    mountPath={administrationPath}
    currentPath={currentPath}
    session={session}
    csrfCookieName={csrfCookieName}
    csrfHeaderName={csrfHeaderName}
    {...(csrfToken === undefined ? {} : { csrfToken })}
    availableOperations={instance.server.administrationOperationIds}
  />;
}
`;
}
