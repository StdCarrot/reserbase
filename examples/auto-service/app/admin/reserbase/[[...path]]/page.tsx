import { ADMIN_CAPABILITY_PERMISSIONS, AdminApp, type ExtensionAdminPageRegistration } from "@reserbase/admin";
import { createClientSession, prepareNextRequest } from "@reserbase/next";
import { cookies, headers } from "next/headers.js";

import { autoServiceComposition, autoServiceRegistry } from "../../../../src/reserbase.js";

export const runtime = "nodejs";

export default async function VehicleAdministration({ params }: Readonly<{
  params: Promise<Readonly<{ path?: readonly string[] }>>;
}>) {
  const { path = [] } = await params;
  const requestHeaders = new Headers(await headers());
  const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host") ?? "localhost";
  const protocol = requestHeaders.get("x-forwarded-proto")?.split(",")[0] ?? "http";
  const { administrationPath, apiPath } = autoServiceComposition.publicMountPaths;
  const request = new Request(`${protocol}://${host}${administrationPath}`, { headers: requestHeaders });
  const { requestContext } = autoServiceComposition.next;
  const context = await autoServiceComposition.server.core.resolveRequestContext(
    prepareNextRequest(request, requestContext).request,
  );
  const csrfToken = (await cookies()).get(requestContext.csrfCookieName)?.value;
  const registry = autoServiceRegistry(autoServiceComposition.dataSource);
  const session = createClientSession({
    context,
    capabilities: { ...ADMIN_CAPABILITY_PERMISSIONS, ...registry.clientCapabilities },
  });
  const extensionPages: readonly ExtensionAdminPageRegistration[] = registry.administrationPages.map(
    (page) => ({
      ...page,
      id: `extension.${page.extensionName}.${page.name}`,
      render: page.render as ExtensionAdminPageRegistration["render"],
    }),
  );

  return (
    <AdminApp
      apiBaseUrl={apiPath}
      mountPath={administrationPath}
      currentPath={path.length ? `${administrationPath}/${path.join("/")}` : administrationPath}
      session={session}
      csrfCookieName={requestContext.csrfCookieName}
      csrfHeaderName={requestContext.csrfHeaderName}
      {...(csrfToken === undefined ? {} : { csrfToken })}
      availableOperations={autoServiceComposition.server.administrationOperationIds}
      extensionPages={extensionPages}
    />
  );
}
