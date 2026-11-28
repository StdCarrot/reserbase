import { readBoundedRequestBody, RequestBodyError } from "@reserbase/core";

import { davErrorResponse } from "./dav-error.js";
import { parsePropfindBody, parseReport } from "./dav-xml.js";
import {
  calendarOverlapsRange,
  maximumCalendarObjectBytes,
  parseDavCalendarMutation,
  type DavCalendarMutation,
} from "../resources/calendar-collection.js";
import {
  collectionDiscovery,
  davMultistatus,
  homeDiscovery,
  missingObjectDiscovery,
  objectDiscovery,
  principalDiscovery,
  rootDiscovery,
  syncChangeDiscovery,
  type DavPropertySelection,
} from "../resources/discovery.js";
import type {
  DavCalendarStore,
  DavStoredCalendarObject,
} from "../resources/sync-store.js";

export interface DavAuthenticationContext {
  readonly credentialId: string;
  readonly organizationId: string;
  readonly principalId: string;
  readonly scopes: readonly ("calendar:read" | "calendar:write")[];
}

type DavMutationCommand = DavCalendarMutation & Readonly<{
  idempotencyKey: string;
}>;

type ProjectMutation = (bookingId: string, transaction: object) => Promise<void>;

export interface DavBookingOperationPort {
  create(input: Readonly<{
    auth: DavAuthenticationContext;
    command: DavMutationCommand;
    request: Request;
    project?: ProjectMutation;
  }>): Promise<Readonly<{ bookingId: string }>>;
  reschedule(input: Readonly<{
    auth: DavAuthenticationContext;
    command: DavMutationCommand & Readonly<{ bookingId: string }>;
    request: Request;
    project?: ProjectMutation;
  }>): Promise<Readonly<{ bookingId: string }>>;
  cancel(input: Readonly<{
    auth: DavAuthenticationContext;
    command: Readonly<{
      bookingId: string;
      idempotencyKey: string;
    }>;
    request: Request;
    project?: ProjectMutation;
  }>): Promise<void>;
}

export interface DavRouter {
  handle(request: Request): Promise<Response | null>;
}

const maximumReportBytes = 65_536;
const davHeaders = Object.freeze({
  "cache-control": "no-store",
  dav: "1, 3, calendar-access, sync-collection",
});

function canonicalBasePath(value: string) {
  if (
    typeof value !== "string"
    || value === "/"
    || !value.startsWith("/")
    || value.endsWith("/")
    || value.includes("//")
    || value.includes("\\")
  ) {
    throw new TypeError("CalDAV base path is invalid.");
  }
  return value;
}

function isDavPath(pathname: string, basePath: string) {
  return pathname === basePath || pathname.startsWith(`${basePath}/`);
}

function response(
  body: BodyInit | null,
  status = 200,
  headers: HeadersInit = {},
) {
  return new Response(body, {
    status,
    headers: { ...davHeaders, ...headers },
  });
}

function multistatus(values: readonly string[], syncToken?: string) {
  return response(davMultistatus(values, syncToken), 207, {
    "content-type": "application/xml; charset=utf-8",
  });
}

function unauthorized() {
  const headers = new Headers(davHeaders);
  headers.append(
    "www-authenticate",
    'Basic realm="Reserbase CalDAV", charset="UTF-8"',
  );
  headers.append("www-authenticate", "Bearer");
  return new Response(null, { status: 401, headers });
}

function forbidden() {
  return response(null, 403);
}

function notFound() {
  return response(null, 404);
}

function preconditionFailed() {
  return response(null, 412);
}

function isEtagConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "DAV_ETAG_CONFLICT";
}

function preconditionRequired() {
  return response(null, 428);
}

function matchesReadEtag(value: string | null, current: string) {
  if (value === null) return false;
  return value.split(",").some((candidate) => {
    const normalized = candidate.trim();
    return normalized === "*"
      || normalized === current
      || normalized === `W/${current}`;
  });
}

function matchesWriteEtag(value: string | null, current: string) {
  if (value === null) return false;
  return value.split(",").some((candidate) => {
    const normalized = candidate.trim();
    return normalized === "*" || normalized === current;
  });
}

function base64Url(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

async function digest(value: string) {
  return base64Url(new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  )));
}

async function etag(content: string) {
  return `"${await digest(content)}"`;
}

async function idempotencyKey(
  action: "create" | "reschedule" | "cancel",
  auth: DavAuthenticationContext,
  href: string,
  version: string,
) {
  return `caldav-${action}-${
    await digest([
      "reserbase-caldav-v1",
      action,
      auth.organizationId,
      auth.principalId,
      href,
      version,
    ].join("\0"))
  }`;
}

function pathParts(pathname: string, basePath: string) {
  if (pathname === basePath || pathname === `${basePath}/`) return [];
  const source = pathname.slice(basePath.length + 1).split("/");
  if (source.at(-1) === "") source.pop();
  try {
    return source.map(decodeURIComponent);
  } catch {
    throw new TypeError("CalDAV path is invalid.");
  }
}

function resource(
  pathname: string,
  basePath: string,
  principalId: string,
) {
  const parts = pathParts(pathname, basePath);
  if (parts.length === 0) return { kind: "ROOT" as const };
  if (parts[0] === "principals" && parts.length === 2) {
    return parts[1] === principalId
      ? { kind: "PRINCIPAL" as const }
      : { kind: "NOT_FOUND" as const };
  }
  if (parts[0] !== "calendars" || parts[1] !== principalId) {
    return { kind: "NOT_FOUND" as const };
  }
  if (parts.length === 2) return { kind: "HOME" as const };
  if (parts[2] !== "bookings") return { kind: "NOT_FOUND" as const };
  if (parts.length === 3) return { kind: "COLLECTION" as const };
  if (
    parts.length === 4
    && parts[3] !== undefined
    && /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}\.ics$/u.test(parts[3])
  ) {
    return { kind: "OBJECT" as const, href: pathname };
  }
  return { kind: "NOT_FOUND" as const };
}

function hasScope(
  auth: DavAuthenticationContext,
  scope: "calendar:read" | "calendar:write",
) {
  return auth.scopes.includes(scope);
}

async function readDavBody(request: Request, maximumBytes: number) {
  return new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedRequestBody(request, maximumBytes));
}

export function createDavRouter(input: Readonly<{
  authenticate(
    request: Request,
  ): Promise<DavAuthenticationContext | undefined>;
  basePath: string;
  bookings: DavBookingOperationPort;
  rateLimit(
    request: Request,
    auth: DavAuthenticationContext,
  ): Promise<boolean>;
  store: DavCalendarStore;
  readonly isReadOnlyHref?: (href: string) => boolean;
  readonly requireAtomicProjection?: boolean;
}>): DavRouter {
  if (
    typeof input !== "object"
    || input === null
    || typeof input.authenticate !== "function"
    || typeof input.bookings?.create !== "function"
    || typeof input.bookings?.reschedule !== "function"
    || typeof input.bookings?.cancel !== "function"
    || typeof input.rateLimit !== "function"
    || typeof input.store?.withObjectLock !== "function"
    || typeof input.store?.get !== "function"
    || typeof input.store?.list !== "function"
    || typeof input.store?.put !== "function"
    || typeof input.store?.delete !== "function"
    || typeof input.store?.changes !== "function"
    || (input.requireAtomicProjection !== undefined && typeof input.requireAtomicProjection !== "boolean")
    || (input.requireAtomicProjection === true && typeof input.store.withTransaction !== "function")
    || (input.isReadOnlyHref !== undefined && typeof input.isReadOnlyHref !== "function")
  ) {
    throw new TypeError("CalDAV router configuration is invalid.");
  }
  const basePath = canonicalBasePath(input.basePath);

  return Object.freeze({
    async handle(request: Request) {
      const url = new URL(request.url);
      if (!isDavPath(url.pathname, basePath)) return null;
      if (request.method === "OPTIONS") {
        return response(null, 204, {
          allow: "OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT, DELETE",
        });
      }
      const auth = await input.authenticate(request);
      if (auth === undefined) return unauthorized();
      if (!await input.rateLimit(request, auth)) {
        return response(null, 429, { "retry-after": "60" });
      }
      let target: ReturnType<typeof resource>;
      try {
        target = resource(url.pathname, basePath, auth.principalId);
      } catch {
        return response(null, 400);
      }
      if (target.kind === "NOT_FOUND") return notFound();
      const collectionHref =
        `${basePath}/calendars/${encodeURIComponent(auth.principalId)}/bookings/`;
      const storeContext = {
        organizationId: auth.organizationId,
        principalId: auth.principalId,
      } as const;

      if (request.method === "PROPFIND") {
        if (!hasScope(auth, "calendar:read")) return forbidden();
        const depth = request.headers.get("depth") ?? "0";
        if (depth !== "0" && depth !== "1") {
          return response(null, 400);
        }
        let selection: DavPropertySelection;
        try {
          selection = parsePropfindBody(await readDavBody(request, maximumReportBytes));
        } catch (error) {
          return response(null, error instanceof RequestBodyError ? error.status : 400);
        }
        if (target.kind === "ROOT") {
          return multistatus([
            rootDiscovery(basePath, auth.principalId, selection),
          ]);
        }
        if (target.kind === "PRINCIPAL") {
          return multistatus([
            principalDiscovery(basePath, auth.principalId, selection),
          ]);
        }
        if (target.kind === "HOME") {
          const values = [homeDiscovery(basePath, auth.principalId, selection)];
          if (depth === "1") {
            const changes = await input.store.changes(storeContext);
            values.push(collectionDiscovery(
              collectionHref,
              changes.token,
              selection,
            ));
          }
          return multistatus(values);
        }
        if (target.kind === "COLLECTION") {
          const changes = await input.store.changes(storeContext);
          const values = [collectionDiscovery(
            collectionHref,
            changes.token,
            selection,
          )];
          if (depth === "1") {
            values.push(...(await input.store.list(storeContext))
              .map((object) => objectDiscovery(object, selection)));
          }
          return multistatus(values);
        }
        const object = await input.store.get({
          ...storeContext,
          href: target.href,
        });
        return object === undefined
          ? notFound()
          : multistatus([objectDiscovery(object, selection)]);
      }

      if (request.method === "REPORT" && target.kind === "COLLECTION") {
        if (!hasScope(auth, "calendar:read")) return forbidden();
        let report: ReturnType<typeof parseReport>;
        try {
          report = parseReport(await readDavBody(request, maximumReportBytes));
        } catch (error) {
          return response(null, error instanceof RequestBodyError ? error.status : 400);
        }
        if (report.kind === "sync-collection") {
          try {
            const changes = await input.store.changes({
              ...storeContext,
              ...(report.since === undefined ? { initial: true } : { since: report.since }),
            });
            return multistatus(
              changes.changes.map((change) => syncChangeDiscovery(
                change,
                report.selection,
              )),
              changes.token,
            );
          } catch (error) {
            if (error instanceof TypeError || (typeof error === "object" && error !== null
              && "code" in error && error.code === "DAV_SYNC_TOKEN_INVALID")) {
              return response('<D:error xmlns:D="DAV:"><D:valid-sync-token/></D:error>', 403, {
                "content-type": "application/xml; charset=utf-8",
              });
            }
            return davErrorResponse(error);
          }
        }
        if (report.kind === "calendar-multiget") {
          const resultForHref = async (href: string) => {
            let selected: URL;
            try {
              selected = new URL(href, url);
            } catch {
              return missingObjectDiscovery(href);
            }
            if (selected.origin !== url.origin || selected.search !== "" || selected.hash !== ""
              || !selected.pathname.startsWith(collectionHref)) return missingObjectDiscovery(href);
            const object = await input.store.get({ ...storeContext, href: selected.pathname });
            return object === undefined
              ? missingObjectDiscovery(href)
              : objectDiscovery(object, report.selection, href);
          };
          const results: string[] = [];
          for (let offset = 0; offset < report.hrefs.length; offset += 8) {
            const batch = await Promise.all(report.hrefs.slice(offset, offset + 8).map(resultForHref));
            results.push(...batch);
          }
          return multistatus(results);
        }
        const all = await input.store.list(storeContext);
        const { range } = report;
        try {
          const matching = range === undefined ? all : all.filter((object) => (
            calendarOverlapsRange(object.content, range)
          ));
          return multistatus(matching.map((object) => objectDiscovery(object, report.selection)));
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          return response('<D:error xmlns:D="DAV:"><D:number-of-matches-within-limits/></D:error>', 507, {
            "content-type": "application/xml; charset=utf-8",
          });
        }
      }

      if (
        (request.method === "GET" || request.method === "HEAD")
        && target.kind === "OBJECT"
      ) {
        if (!hasScope(auth, "calendar:read")) return forbidden();
        const object = await input.store.get({
          ...storeContext,
          href: target.href,
        });
        if (object === undefined) return notFound();
        if (matchesReadEtag(
          request.headers.get("if-none-match"),
          object.etag,
        )) {
          return response(null, 304, { etag: object.etag });
        }
        return response(request.method === "HEAD" ? null : object.content, 200, {
          "content-type": "text/calendar; charset=utf-8",
          etag: object.etag,
        });
      }

      if (request.method === "PUT" && target.kind === "OBJECT") {
        if (!hasScope(auth, "calendar:write") || input.isReadOnlyHref?.(target.href)) return forbidden();
        if (
          !request.headers.get("content-type")?.toLowerCase()
            .startsWith("text/calendar")
        ) {
          return response(null, 415);
        }
        let content: string;
        try {
          content = await readDavBody(request, maximumCalendarObjectBytes);
        } catch (error) {
          if (error instanceof RequestBodyError) return response(null, error.status);
          if (error instanceof TypeError) return response(null, 400);
          throw error;
        }
        return input.store.withObjectLock({
          ...storeContext,
          href: target.href,
        }, async () => {
          const existing = await input.store.get({
            ...storeContext,
            href: target.href,
          });
          if (existing === undefined) {
            if (request.headers.get("if-none-match") !== "*") {
              return preconditionRequired();
            }
          } else {
            const supplied = request.headers.get("if-match");
            if (supplied === null) return preconditionRequired();
            if (!matchesWriteEtag(supplied, existing.etag)) {
              return preconditionFailed();
            }
          }
          let mutation: DavCalendarMutation;
          try {
            mutation = parseDavCalendarMutation(content);
          } catch {
            return response(null, 400);
          }
          if (
            existing !== undefined
            && (
              mutation.uid !== existing.uid
              || mutation.sequence <= existing.sequence
            )
          ) {
            return response(null, 409);
          }
          const nextEtag = await etag(content);
          const createObject = (bookingId: string): DavStoredCalendarObject => Object.freeze({
            bookingId,
            content,
            etag: nextEtag,
            href: target.href,
            organizationId: auth.organizationId,
            principalId: auth.principalId,
            sequence: mutation.sequence,
            uid: mutation.uid,
            updatedAt: new Date(),
          });
          let projected: DavStoredCalendarObject | undefined;
          const project: ProjectMutation | undefined = input.store.withTransaction === undefined
            ? undefined
            : async (bookingId, transaction) => {
                projected = await input.store.withTransaction!(transaction).put({
                  expectedEtag: existing?.etag ?? null,
                  object: createObject(bookingId),
                });
                if (projected === undefined) {
                  throw Object.assign(new Error("CalDAV projection changed."), { code: "DAV_ETAG_CONFLICT" });
                }
              };
          try {
            const operation = existing === undefined
              ? await input.bookings.create({
                  auth,
                  request,
                  ...(project === undefined ? {} : { project }),
                  command: Object.freeze({
                    ...mutation,
                    idempotencyKey: await idempotencyKey(
                      "create",
                      auth,
                      target.href,
                      nextEtag,
                    ),
                  }),
                })
              : await input.bookings.reschedule({
                  auth,
                  request,
                  ...(project === undefined ? {} : { project }),
                  command: Object.freeze({
                    ...mutation,
                    bookingId: existing.bookingId,
                    idempotencyKey: await idempotencyKey(
                      "reschedule",
                      auth,
                      target.href,
                      `${existing.etag}\0${nextEtag}`,
                    ),
                  }),
                });
            if (input.requireAtomicProjection && projected === undefined) {
              return davErrorResponse(new Error("The booking operation did not project in its transaction."));
            }
            const stored = projected ?? await input.store.put({
              expectedEtag: existing?.etag ?? null,
              object: createObject(operation.bookingId),
            });
            if (stored === undefined) return preconditionFailed();
            return response(null, existing === undefined ? 201 : 204, {
              etag: stored.etag,
              location: new URL(stored.href, request.url).href,
            });
          } catch (error) {
            return isEtagConflict(error) ? preconditionFailed() : davErrorResponse(error);
          }
        });
      }

      if (request.method === "DELETE" && target.kind === "OBJECT") {
        if (!hasScope(auth, "calendar:write") || input.isReadOnlyHref?.(target.href)) return forbidden();
        return input.store.withObjectLock({
          ...storeContext,
          href: target.href,
        }, async () => {
          const existing = await input.store.get({
            ...storeContext,
            href: target.href,
          });
          if (existing === undefined) return notFound();
          const supplied = request.headers.get("if-match");
          if (supplied === null) return preconditionRequired();
          if (!matchesWriteEtag(supplied, existing.etag)) {
            return preconditionFailed();
          }
          let projected = false;
          const project: ProjectMutation | undefined = input.store.withTransaction === undefined
            ? undefined
            : async (_bookingId, transaction) => {
                projected = await input.store.withTransaction!(transaction).delete({
                  ...storeContext,
                  href: target.href,
                  expectedEtag: existing.etag,
                });
                if (!projected) {
                  throw Object.assign(new Error("CalDAV projection changed."), { code: "DAV_ETAG_CONFLICT" });
                }
              };
          try {
            await input.bookings.cancel({
              auth,
              request,
              ...(project === undefined ? {} : { project }),
              command: {
                bookingId: existing.bookingId,
                idempotencyKey: await idempotencyKey(
                  "cancel",
                  auth,
                  target.href,
                  existing.etag,
                ),
              },
            });
            if (input.requireAtomicProjection && !projected) {
              return davErrorResponse(new Error("The booking operation did not project in its transaction."));
            }
            return projected || await input.store.delete({
              ...storeContext,
              expectedEtag: existing.etag,
              href: target.href,
            })
              ? response(null, 204)
              : preconditionFailed();
          } catch (error) {
            return isEtagConflict(error) ? preconditionFailed() : davErrorResponse(error);
          }
        });
      }

      return response(null, 405, {
        allow: "OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT, DELETE",
      });
    },
  });
}
