import { describe, expect, test, vi } from "vitest";

import {
  createDavRouter,
  createMemoryCalendarStore,
  type DavAuthenticationContext,
  type DavBookingOperationPort,
} from "../src/index.js";

const origin = "https://booking.example.test";
const basePath = "/reserbase/dav";

const calendarObject = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//Reserbase Test//EN",
  "BEGIN:VEVENT",
  "UID:booking-calendar-1@example.test",
  "DTSTAMP:20260723T000000Z",
  "SEQUENCE:0",
  "DTSTART:20260801T090000Z",
  "DTEND:20260801T100000Z",
  "SUMMARY:Room booking",
  "X-RESERBASE-SERVICE-OFFERING-ID:offering-1",
  "X-RESERBASE-PARTY-SIZE:1",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

function authentication(): DavAuthenticationContext {
  return Object.freeze({
    credentialId: "credential-1",
    organizationId: "organization-1",
    principalId: "principal-1",
    scopes: Object.freeze(["calendar:read", "calendar:write"]),
  });
}

function bookingOperations() {
  return {
    create: vi.fn(async () => ({ bookingId: "booking-1" })),
    reschedule: vi.fn(async () => ({ bookingId: "booking-1" })),
    cancel: vi.fn(async () => {}),
  } satisfies DavBookingOperationPort;
}

function request(
  path: string,
  init: RequestInit & { headers?: Record<string, string> } = {},
) {
  return new Request(`${origin}${path}`, {
    ...init,
    headers: {
      authorization: "Basic fixture-application-password",
      ...(init.headers ?? {}),
    },
  });
}

function router(input: Readonly<{
  authenticate?: () => Promise<DavAuthenticationContext | undefined>;
  bookings?: ReturnType<typeof bookingOperations>;
  store?: ReturnType<typeof createMemoryCalendarStore>;
}> = {}) {
  const bookings = input.bookings ?? bookingOperations();
  const store = input.store ?? createMemoryCalendarStore();
  const authenticate = vi.fn(
    input.authenticate ?? (async () => authentication()),
  );
  const rateLimit = vi.fn(async () => true);
  return {
    authenticate,
    bookings,
    rateLimit,
    router: createDavRouter({
      authenticate,
      basePath,
      bookings,
      rateLimit,
      store,
    }),
    store,
  };
}

describe("booking CalDAV service", () => {
  test("discovers the authenticated principal and booking collection", async () => {
    const { rateLimit, router: dav } = router();
    const root = await dav.handle(request(basePath, {
      method: "PROPFIND",
      headers: { depth: "0" },
    }));
    const principal = await dav.handle(request(
      `${basePath}/principals/principal-1/`,
      { method: "PROPFIND", headers: { depth: "0" } },
    ));
    const home = await dav.handle(request(
      `${basePath}/calendars/principal-1/`,
      { method: "PROPFIND", headers: { depth: "1" } },
    ));

    expect(root?.status).toBe(207);
    expect(await root?.text()).toContain(
      `${basePath}/principals/principal-1/`,
    );
    expect(await principal?.text()).toContain(
      `${basePath}/calendars/principal-1/`,
    );
    expect(await home?.text()).toContain(
      `${basePath}/calendars/principal-1/bookings/`,
    );
    expect(root?.headers.get("dav")).toContain("calendar-access");
    expect(rateLimit).toHaveBeenCalledTimes(3);
  });

  test("consumes a streamed calendar object before locking it", async () => {
    const backing = createMemoryCalendarStore();
    const withObjectLock = vi.fn(backing.withObjectLock);
    const { bookings, router: dav } = router({
      store: { ...backing, withObjectLock },
    });
    let supply!: ReadableStreamDefaultController<Uint8Array>;
    let reading!: () => void;
    const readingStarted = new Promise<void>((resolve) => { reading = resolve; });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        supply = controller;
      },
      pull: reading,
    }, { highWaterMark: 0 });
    const init = {
      method: "PUT",
      duplex: "half",
      headers: { "content-type": "text/calendar", "if-none-match": "*" },
      body,
    };
    const response = dav.handle(request(
      `${basePath}/calendars/principal-1/bookings/streamed.ics`,
      init,
    ));

    await readingStarted;
    expect(withObjectLock).not.toHaveBeenCalled();
    supply.enqueue(new TextEncoder().encode(calendarObject));
    supply.close();

    await expect(response).resolves.toMatchObject({ status: 201 });
    expect(withObjectLock).toHaveBeenCalledOnce();
    expect(bookings.create).toHaveBeenCalledOnce();
  });

  test("maps create, update, and delete to the shared booking operations with ETag preconditions", async () => {
    const { bookings, router: dav } = router();
    const objectPath =
      `${basePath}/calendars/principal-1/bookings/object-1.ics`;
    const created = await dav.handle(request(objectPath, {
      method: "PUT",
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "if-none-match": "*",
      },
      body: calendarObject,
    }));
    const createdEtag = created?.headers.get("etag");

    expect(created?.status).toBe(201);
    expect(createdEtag).toMatch(/^"[A-Za-z0-9_-]{43}"$/u);
    expect(created?.headers.get("location")).toBe(
      `${origin}${objectPath}`,
    );
    expect(bookings.create).toHaveBeenCalledWith({
      auth: authentication(),
      request: expect.any(Request),
      command: expect.objectContaining({
        endInstant: "2026-08-01T10:00:00.000Z",
        idempotencyKey: expect.stringMatching(/^caldav-create-/u),
        partySize: 1,
        serviceOfferingId: "offering-1",
        startInstant: "2026-08-01T09:00:00.000Z",
      }),
    });

    const read = await dav.handle(request(objectPath));
    expect(read?.status).toBe(200);
    expect(read?.headers.get("etag")).toBe(createdEtag);
    expect(await read?.text()).toBe(calendarObject);
    const unchanged = await dav.handle(request(objectPath, {
      headers: { "if-none-match": createdEtag! },
    }));
    expect(unchanged?.status).toBe(304);
    expect(unchanged?.headers.get("etag")).toBe(createdEtag);
    expect(await unchanged?.text()).toBe("");
    const head = await dav.handle(request(objectPath, { method: "HEAD" }));
    expect(head?.status).toBe(200);
    expect(head?.headers.get("etag")).toBe(createdEtag);
    expect(await head?.text()).toBe("");

    const stale = await dav.handle(request(objectPath, {
      method: "PUT",
      headers: {
        "content-type": "text/calendar",
        "if-match": "\"stale\"",
      },
      body: calendarObject.replace(
        "DTSTART:20260801T090000Z",
        "DTSTART:20260801T110000Z",
      ),
    }));
    expect(stale?.status).toBe(412);
    expect(bookings.reschedule).not.toHaveBeenCalled();

    const replacement = calendarObject
      .replace("SEQUENCE:0", "SEQUENCE:1")
      .replace("DTSTART:20260801T090000Z", "DTSTART:20260801T110000Z")
      .replace("DTEND:20260801T100000Z", "DTEND:20260801T120000Z");
    const updated = await dav.handle(request(objectPath, {
      method: "PUT",
      headers: {
        "content-type": "text/calendar",
        "if-match": createdEtag!,
      },
      body: replacement,
    }));
    const updatedEtag = updated?.headers.get("etag");
    expect(updated?.status).toBe(204);
    expect(updatedEtag).not.toBe(createdEtag);
    expect(bookings.reschedule).toHaveBeenCalledWith({
      auth: authentication(),
      request: expect.any(Request),
      command: expect.objectContaining({
        bookingId: "booking-1",
        idempotencyKey: expect.stringMatching(/^caldav-reschedule-/u),
        startInstant: "2026-08-01T11:00:00.000Z",
      }),
    });

    const deleted = await dav.handle(request(objectPath, {
      method: "DELETE",
      headers: { "if-match": updatedEtag! },
    }));
    expect(deleted?.status).toBe(204);
    expect(bookings.cancel).toHaveBeenCalledWith({
      auth: authentication(),
      request: expect.any(Request),
      command: {
        bookingId: "booking-1",
        idempotencyKey: expect.stringMatching(/^caldav-cancel-/u),
      },
    });
    expect((await dav.handle(request(objectPath)))?.status).toBe(404);
  });

  test("returns collection reports, sync tokens, and deletion tombstones", async () => {
    const { router: dav } = router();
    const collection =
      `${basePath}/calendars/principal-1/bookings/`;
    const objectPath = `${collection}object-1.ics`;
    await dav.handle(request(objectPath, {
      method: "PUT",
      headers: {
        "content-type": "text/calendar",
        "if-none-match": "*",
      },
      body: calendarObject,
    }));
    const firstSync = await dav.handle(request(collection, {
      method: "REPORT",
      headers: { "content-type": "application/xml" },
      body: '<?xml version="1.0"?><D:sync-collection xmlns:D="DAV:">'
        + "<D:sync-token/><D:prop><D:getetag/></D:prop>"
        + "</D:sync-collection>",
    }));
    const firstBody = await firstSync?.text() ?? "";
    const token = /<D:sync-token>([^<]+)<\/D:sync-token>/u.exec(firstBody)?.[1];
    expect(firstSync?.status).toBe(207);
    expect(firstBody).toContain(objectPath);
    expect(token).toMatch(/^urn:reserbase:sync:\d+$/u);

    const object = await dav.handle(request(objectPath));
    await dav.handle(request(objectPath, {
      method: "DELETE",
      headers: { "if-match": object?.headers.get("etag")! },
    }));
    const delta = await dav.handle(request(collection, {
      method: "REPORT",
      headers: { "content-type": "application/xml" },
      body: '<?xml version="1.0"?><D:sync-collection xmlns:D="DAV:">'
        + `<D:sync-token>${token}</D:sync-token>`
        + "<D:prop><D:getetag/></D:prop></D:sync-collection>",
    }));
    const deltaBody = await delta?.text() ?? "";
    expect(deltaBody).toContain("<D:status>HTTP/1.1 404 Not Found</D:status>");
    expect(deltaBody).toContain(objectPath);

    const snapshot = await dav.handle(request(collection, {
      method: "REPORT",
      headers: { "content-type": "application/xml" },
      body: '<?xml version="1.0"?><D:sync-collection xmlns:D="DAV:">'
        + "<D:sync-token/><D:prop><D:getetag/></D:prop></D:sync-collection>",
    }));
    expect(snapshot?.status).toBe(207);
    const snapshotBody = await snapshot?.text() ?? "";
    expect(snapshotBody).toContain("urn:reserbase:sync:2");
    expect(snapshotBody).not.toContain(objectPath);
  });

  test("does not advance projection state when booking policy rejects a write", async () => {
    const bookings = bookingOperations();
    bookings.reschedule.mockRejectedValueOnce(Object.assign(
      new Error("capacity"),
      { code: "INVENTORY_CAPACITY_CONFLICT" },
    ));
    const { router: dav } = router({ bookings });
    const objectPath =
      `${basePath}/calendars/principal-1/bookings/object-1.ics`;
    const created = await dav.handle(request(objectPath, {
      method: "PUT",
      headers: {
        "content-type": "text/calendar",
        "if-none-match": "*",
      },
      body: calendarObject,
    }));
    const before = await dav.handle(request(objectPath));
    const rejected = await dav.handle(request(objectPath, {
      method: "PUT",
      headers: {
        "content-type": "text/calendar",
        "if-match": created?.headers.get("etag")!,
      },
      body: calendarObject
        .replace("SEQUENCE:0", "SEQUENCE:1")
        .replace("DTSTART:20260801T090000Z", "DTSTART:20260801T110000Z")
        .replace("DTEND:20260801T100000Z", "DTEND:20260801T120000Z"),
    }));
    const after = await dav.handle(request(objectPath));

    expect(rejected?.status).toBe(409);
    expect(rejected?.headers.get("content-type"))
      .toBe("application/xml; charset=utf-8");
    expect(await rejected?.text()).toBe(
      '<?xml version="1.0" encoding="utf-8"?>'
        + '<D:error xmlns:D="DAV:" '
        + 'xmlns:R="urn:reserbase:params:xml:ns:caldav">'
        + "<R:inventory-capacity-conflict/></D:error>",
    );
    expect(after?.headers.get("etag")).toBe(before?.headers.get("etag"));
    expect(await after?.text()).toBe(await before?.text());
  });

  test("serializes competing writes before invoking a booking mutation", async () => {
    const bookings = bookingOperations();
    const { router: dav } = router({ bookings });
    const objectPath =
      `${basePath}/calendars/principal-1/bookings/object-1.ics`;
    const created = await dav.handle(request(objectPath, {
      method: "PUT",
      headers: {
        "content-type": "text/calendar",
        "if-none-match": "*",
      },
      body: calendarObject,
    }));
    const originalEtag = created?.headers.get("etag")!;
    const replacement = calendarObject
      .replace("SEQUENCE:0", "SEQUENCE:1")
      .replace("DTSTART:20260801T090000Z", "DTSTART:20260801T110000Z")
      .replace("DTEND:20260801T100000Z", "DTEND:20260801T120000Z");
    const competing = replacement
      .replace("DTSTART:20260801T110000Z", "DTSTART:20260801T130000Z")
      .replace("DTEND:20260801T120000Z", "DTEND:20260801T140000Z");

    const responses = await Promise.all([
      dav.handle(request(objectPath, {
        method: "PUT",
        headers: {
          "content-type": "text/calendar",
          "if-match": originalEtag,
        },
        body: replacement,
      })),
      dav.handle(request(objectPath, {
        method: "PUT",
        headers: {
          "content-type": "text/calendar",
          "if-match": originalEtag,
        },
        body: competing,
      })),
    ]);

    expect(responses.map((response) => response?.status).sort())
      .toEqual([204, 412]);
    expect(bookings.reschedule).toHaveBeenCalledTimes(1);
  });

  test("rejects primary passwords, cross-principal paths, and write-only scope gaps", async () => {
    const anonymous = router({
      authenticate: async () => undefined,
    }).router;
    const unauthorized = await anonymous.handle(request(basePath, {
      method: "PROPFIND",
      headers: { authorization: "Basic primary-account-password" },
    }));
    expect(unauthorized?.status).toBe(401);
    expect(unauthorized?.headers.get("www-authenticate"))
      .toContain("Basic realm=\"Reserbase CalDAV\"");

    const { router: dav } = router();
    expect((await dav.handle(request(
      `${basePath}/calendars/other-principal/bookings/`,
      { method: "PROPFIND" },
    )))?.status).toBe(404);

    const readOnly = router({
      authenticate: async () => Object.freeze({
        ...authentication(),
        scopes: Object.freeze(["calendar:read"]),
      }),
    }).router;
    expect((await readOnly.handle(request(
      `${basePath}/calendars/principal-1/bookings/object-1.ics`,
      {
        method: "PUT",
        headers: {
          "content-type": "text/calendar",
          "if-none-match": "*",
        },
        body: calendarObject,
      },
    )))?.status).toBe(403);
  });
});

test("applies a calendar query date range and includes every multiget result", async () => {
  const { router: dav } = router();
  const collection = `${basePath}/calendars/principal-1/bookings/`;
  for (const [name, month] of [["summer", "08"], ["winter", "12"]] as const) {
    const result = await dav.handle(request(`${collection}${name}.ics`, {
      method: "PUT",
      headers: { "content-type": "text/calendar", "if-none-match": "*" },
      body: calendarObject.replaceAll("20260801", `2026${month}01`).replace(
        "booking-calendar-1@example.test", `${name}@example.test`,
      ),
    }));
    expect(result?.status).toBe(201);
  }
  const report = (kind: string, children: string) => dav.handle(request(collection, {
    method: "REPORT",
    body: `<C:${kind} xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:">`
      + `<D:prop><D:getetag/></D:prop>${children}</C:${kind}>`,
  }));
  const query = await report("calendar-query", '<C:filter><C:comp-filter name="VCALENDAR">'
    + '<C:comp-filter name="VEVENT"><C:time-range start="20260801T000000Z" end="20260901T000000Z"/>'
    + '</C:comp-filter></C:comp-filter></C:filter>');
  expect(query?.status).toBe(207);
  const queryBody = await query?.text();
  expect(queryBody).toContain("summer.ics");
  expect(queryBody).not.toContain("winter.ics");

  const multiget = await report("calendar-multiget",
    `<D:href>${origin}${collection}summer.ics</D:href><D:href>${collection}missing.ics</D:href>`);
  expect(multiget?.status).toBe(207);
  const multigetBody = await multiget?.text();
  expect(multigetBody).toContain("summer.ics");
  expect(multigetBody).toContain("missing.ics");
  expect(multigetBody).toContain("HTTP/1.1 404 Not Found");
});
