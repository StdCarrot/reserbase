import type {
  DavStoredCalendarObject,
  DavSyncChange,
} from "./sync-store.js";

function xml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function response(
  href: string,
  properties: string,
  status = "HTTP/1.1 200 OK",
) {
  return "<D:response>"
    + `<D:href>${xml(href)}</D:href>`
    + "<D:propstat><D:prop>"
    + properties
    + `</D:prop><D:status>${status}</D:status></D:propstat>`
    + "</D:response>";
}

export function davMultistatus(
  responses: readonly string[],
  syncToken?: string,
) {
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<D:multistatus xmlns:D="DAV:" '
    + 'xmlns:C="urn:ietf:params:xml:ns:caldav" '
    + 'xmlns:R="urn:reserbase:params:xml:ns:caldav">'
    + responses.join("")
    + (syncToken === undefined
      ? ""
      : `<D:sync-token>${xml(syncToken)}</D:sync-token>`)
    + "</D:multistatus>";
}

export function rootDiscovery(
  basePath: string,
  principalId: string,
) {
  const principal = `${basePath}/principals/${encodeURIComponent(principalId)}/`;
  const home = `${basePath}/calendars/${encodeURIComponent(principalId)}/`;
  return response(basePath, "<D:resourcetype><D:collection/></D:resourcetype>"
    + `<D:current-user-principal><D:href>${xml(principal)}</D:href>`
    + "</D:current-user-principal>"
    + `<C:calendar-home-set><D:href>${xml(home)}</D:href>`
    + "</C:calendar-home-set>");
}

export function principalDiscovery(
  basePath: string,
  principalId: string,
) {
  const href = `${basePath}/principals/${encodeURIComponent(principalId)}/`;
  const home = `${basePath}/calendars/${encodeURIComponent(principalId)}/`;
  return response(href, "<D:resourcetype><D:principal/></D:resourcetype>"
    + `<D:principal-URL><D:href>${xml(href)}</D:href></D:principal-URL>`
    + `<C:calendar-home-set><D:href>${xml(home)}</D:href>`
    + "</C:calendar-home-set>");
}

export function homeDiscovery(basePath: string, principalId: string) {
  const href = `${basePath}/calendars/${encodeURIComponent(principalId)}/`;
  return response(href, "<D:resourcetype><D:collection/></D:resourcetype>");
}

export function collectionDiscovery(
  href: string,
  token: string,
) {
  return response(href, "<D:resourcetype><D:collection/><C:calendar/>"
    + "</D:resourcetype><D:displayname>Bookings</D:displayname>"
    + "<C:supported-calendar-component-set>"
    + '<C:comp name="VEVENT"/></C:supported-calendar-component-set>'
    + `<D:sync-token>${xml(token)}</D:sync-token>`);
}

export function objectDiscovery(object: DavStoredCalendarObject) {
  return response(
    object.href,
    `<D:getetag>${xml(object.etag)}</D:getetag>`
      + "<D:getcontenttype>text/calendar; charset=utf-8</D:getcontenttype>"
      + `<C:calendar-data>${xml(object.content)}</C:calendar-data>`,
  );
}

export function syncChangeDiscovery(change: DavSyncChange) {
  if (change.deleted) {
    return "<D:response>"
      + `<D:href>${xml(change.href)}</D:href>`
      + "<D:status>HTTP/1.1 404 Not Found</D:status>"
      + "</D:response>";
  }
  return response(
    change.href,
    `<D:getetag>${xml(change.etag ?? "")}</D:getetag>`,
  );
}
