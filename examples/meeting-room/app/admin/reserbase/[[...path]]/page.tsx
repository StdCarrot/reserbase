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

import { meetingRoom } from "../../../../src/application.js";

export const runtime = "nodejs";

export function renderMeetingRoomAdministration(input: Readonly<{
  path?: readonly string[];
  session: AdminClientSession;
  csrfToken?: string;
}>) {
  const mountPath = meetingRoom.next.publicMountPaths.administrationPath;
  const currentPath = input.path === undefined || input.path.length === 0
    ? mountPath
    : `${mountPath}/${input.path.join("/")}`;

  return (
    <AdminApp
      apiBaseUrl={meetingRoom.next.publicMountPaths.apiPath}
      mountPath={mountPath}
      currentPath={currentPath}
      session={input.session}
      csrfCookieName={meetingRoom.next.requestContext.csrfCookieName}
      csrfHeaderName={meetingRoom.next.requestContext.csrfHeaderName}
      availableOperations={meetingRoom.next.server.administrationOperationIds}
      {...(input.csrfToken === undefined ? {} : { csrfToken: input.csrfToken })}
    />
  );
}

export default async function MeetingRoomAdministrationPage(props: Readonly<{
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
    `${protocol}://${host}${meetingRoom.next.publicMountPaths.administrationPath}`,
    { headers: requestHeaders },
  );
  const context = await meetingRoom.next.server.core.resolveRequestContext(
    prepareNextRequest(request, meetingRoom.next.requestContext).request,
  );
  const session = createClientSession({
    context,
    capabilities: ADMIN_CAPABILITY_PERMISSIONS,
  });
  const requestCookies = await cookies();
  const csrfCookieName = meetingRoom.next.requestContext.csrfCookieName;

  return renderMeetingRoomAdministration({
    path,
    session,
    ...(requestCookies.get(csrfCookieName)?.value === undefined
      ? {}
      : { csrfToken: requestCookies.get(csrfCookieName)?.value }),
  });
}
