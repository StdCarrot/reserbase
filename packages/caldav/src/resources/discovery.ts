import type {
  DavStoredCalendarObject,
  DavSyncChange,
} from "./sync-store.js";

const namespaces = Object.freeze({
  apple: "http://apple.com/ns/ical/",
  caldav: "urn:ietf:params:xml:ns:caldav",
  calendarServer: "http://calendarserver.org/ns/",
  dav: "DAV:",
});

export type DavRequestedProperty = Readonly<{
  name: string;
  namespace: string;
}>;

export type DavPropertySelection =
  | Readonly<{ kind: "allprop" }>
  | Readonly<{ kind: "propname" }>
  | Readonly<{
    kind: "prop";
    properties: readonly DavRequestedProperty[];
  }>;

type DavProperty = DavRequestedProperty & Readonly<{
  value: string;
}>;

function xml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function propertyTag(property: DavRequestedProperty, value = "") {
  if (property.namespace === "") {
    return value === "" ? `<${property.name}/>` : `<${property.name}>${value}</${property.name}>`;
  }
  const prefix = property.namespace === namespaces.dav
    ? "D"
    : property.namespace === namespaces.caldav
      ? "C"
      : property.namespace === namespaces.apple
        ? "A"
        : property.namespace === namespaces.calendarServer
          ? "CS"
          : property.namespace === "http://www.w3.org/XML/1998/namespace"
            ? "xml"
            : "X";
  const declaration = prefix === "X"
    ? ` xmlns:X="${xml(property.namespace)}"`
    : "";
  return value === ""
    ? `<${prefix}:${property.name}${declaration}/>`
    : `<${prefix}:${property.name}${declaration}>${value}</${prefix}:${property.name}>`;
}

function propstat(properties: string, status: string) {
  return "<D:propstat><D:prop>"
    + properties
    + `</D:prop><D:status>${status}</D:status></D:propstat>`;
}

function response(
  href: string,
  properties: readonly DavProperty[],
  selection: DavPropertySelection = { kind: "allprop" },
) {
  let successful: readonly DavProperty[];
  const unsupported: DavRequestedProperty[] = [];

  if (selection.kind === "prop") {
    const available = new Map(properties.map((property) => [
      `${property.namespace}\0${property.name}`,
      property,
    ]));
    successful = selection.properties.flatMap((requested) => {
      const property = available.get(`${requested.namespace}\0${requested.name}`);
      if (property === undefined) {
        unsupported.push(requested);
        return [];
      }
      return [property];
    });
  } else {
    successful = properties;
  }

  const successfulProperties = successful.map((property) => propertyTag(
    property,
    selection.kind === "propname" ? "" : property.value,
  )).join("");
  const unsupportedProperties = unsupported.map((property) => (
    propertyTag(property)
  )).join("");

  return "<D:response>"
    + `<D:href>${xml(href)}</D:href>`
    + (successfulProperties === ""
      ? ""
      : propstat(successfulProperties, "HTTP/1.1 200 OK"))
    + (unsupportedProperties === ""
      ? ""
      : propstat(unsupportedProperties, "HTTP/1.1 404 Not Found"))
    + "</D:response>";
}

function property(namespace: string, name: string, value: string): DavProperty {
  return Object.freeze({ name, namespace, value });
}

export function davMultistatus(
  responses: readonly string[],
  syncToken?: string,
) {
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<D:multistatus xmlns:D="DAV:" '
    + 'xmlns:C="urn:ietf:params:xml:ns:caldav" '
    + 'xmlns:A="http://apple.com/ns/ical/" '
    + 'xmlns:CS="http://calendarserver.org/ns/" '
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
  selection?: DavPropertySelection,
) {
  const principal = `${basePath}/principals/${encodeURIComponent(principalId)}/`;
  const home = `${basePath}/calendars/${encodeURIComponent(principalId)}/`;
  return response(basePath, [
    property(namespaces.dav, "resourcetype", "<D:collection/>"),
    property(
      namespaces.dav,
      "current-user-principal",
      `<D:href>${xml(principal)}</D:href>`,
    ),
    property(
      namespaces.dav,
      "principal-URL",
      `<D:href>${xml(principal)}</D:href>`,
    ),
    property(
      namespaces.caldav,
      "calendar-home-set",
      `<D:href>${xml(home)}</D:href>`,
    ),
  ], selection);
}

export function principalDiscovery(
  basePath: string,
  principalId: string,
  selection?: DavPropertySelection,
) {
  const href = `${basePath}/principals/${encodeURIComponent(principalId)}/`;
  const home = `${basePath}/calendars/${encodeURIComponent(principalId)}/`;
  return response(href, [
    property(namespaces.dav, "resourcetype", "<D:principal/>"),
    property(namespaces.dav, "principal-URL", `<D:href>${xml(href)}</D:href>`),
    property(
      namespaces.caldav,
      "calendar-home-set",
      `<D:href>${xml(home)}</D:href>`,
    ),
  ], selection);
}

export function homeDiscovery(
  basePath: string,
  principalId: string,
  selection?: DavPropertySelection,
) {
  const href = `${basePath}/calendars/${encodeURIComponent(principalId)}/`;
  return response(href, [
    property(namespaces.dav, "resourcetype", "<D:collection/>"),
  ], selection);
}

export function collectionDiscovery(
  href: string,
  token: string,
  selection?: DavPropertySelection,
) {
  return response(href, [
    property(
      namespaces.dav,
      "resourcetype",
      "<D:collection/><C:calendar/>",
    ),
    property(namespaces.dav, "displayname", "Bookings"),
    property(
      namespaces.dav,
      "supported-report-set",
      "<D:supported-report><D:report><D:sync-collection/>"
        + "</D:report></D:supported-report>"
        + "<D:supported-report><D:report><C:calendar-query/>"
        + "</D:report></D:supported-report>"
        + "<D:supported-report><D:report><C:calendar-multiget/>"
        + "</D:report></D:supported-report>",
    ),
    property(
      namespaces.caldav,
      "supported-calendar-component-set",
      '<C:comp name="VEVENT"/>',
    ),
    property(namespaces.dav, "sync-token", xml(token)),
  ], selection);
}

export function objectDiscovery(
  object: DavStoredCalendarObject,
  selection?: DavPropertySelection,
  href = object.href,
) {
  return response(href, [
    property(namespaces.dav, "getetag", xml(object.etag)),
    property(
      namespaces.dav,
      "getcontenttype",
      "text/calendar; charset=utf-8",
    ),
    property(namespaces.caldav, "calendar-data", xml(object.content)),
  ], selection);
}

export function syncChangeDiscovery(
  change: DavSyncChange,
  selection?: DavPropertySelection,
) {
  if (change.deleted) return missingObjectDiscovery(change.href);
  return response(change.href, [
    property(
      namespaces.dav,
      "getcontenttype",
      "text/calendar; charset=utf-8",
    ),
    property(namespaces.dav, "getetag", xml(change.etag ?? "")),
  ], selection);
}

export function missingObjectDiscovery(href: string) {
  return "<D:response>"
    + `<D:href>${xml(href)}</D:href>`
    + "<D:status>HTTP/1.1 404 Not Found</D:status>"
    + "</D:response>";
}
