import {
  createApplicationResult,
  createReserbase,
  type ProbeResult,
  type ReserbaseConfig,
} from "@reserbase/core";
import {
  createMemoryCalendarStore,
  type DavAuthenticationContext,
} from "@reserbase/caldav";
import { describe, expect, test, vi } from "vitest";

import {
  CORE_OPERATION_IDS,
  createMemoryRateLimitStore,
  createReserbaseServer,
  projectCalDavBookingInTransaction,
  type AuthorizedCoreOperationServices,
} from "../src/index.js";

const calendarObject = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "UID:server-calendar-1@example.test",
  "SEQUENCE:0",
  "DTSTART:20260801T090000Z",
  "DTEND:20260801T100000Z",
  "SUMMARY:Server calendar booking",
  "X-RESERBASE-SERVICE-OFFERING-ID:offering-1",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

function core() {
  const available: ProbeResult = {
    components: [{ name: "database", status: "available" }],
  };
  const config: ReserbaseConfig = {
    authAdapter: {
      managementCapabilities: [],
      async resolve() {
        return { principal: { kind: "anonymous" }, permissions: [] };
      },
      async revokeSession() {},
    },
    requestEnvironment: {
      async resolve() {
        return {
          locale: "en",
          requestId: "caldav-server-request",
          timeZone: "UTC",
        };
      },
    },
    healthProbe: { async check() { return available; } },
    readinessProbe: { async check() { return available; } },
  };
  return createReserbase(config);
}

function operations() {
  return Object.freeze(Object.fromEntries(CORE_OPERATION_IDS.map(
    (operationId) => [operationId, vi.fn(async () => (
      createApplicationResult({
        category: operationId === "booking.create" ? "CREATED" : "VALUE",
        payload: { bookingId: "booking-1" },
      })
    ))],
  ))) as unknown as AuthorizedCoreOperationServices;
}

function authentication(): DavAuthenticationContext {
  return Object.freeze({
    credentialId: "application-password-1",
    organizationId: "organization-1",
    principalId: "principal-1",
    scopes: Object.freeze([
      "calendar:read",
      "calendar:write",
    ] as const),
  });
}

describe("server CalDAV composition", () => {
  test("routes authenticated DAV writes through the configured booking registry", async () => {
    const registry = operations();
    const authenticate = vi.fn(async () => authentication());
    const server = createReserbaseServer({
      core: core(),
      dataSource: { isInitialized: true },
      operations: registry,
      rateLimit: {
        limit: 10,
        store: createMemoryRateLimitStore(),
        windowSeconds: 60,
      },
      caldav: {
        authenticate,
        requestContext: () => ({
          locale: "en",
          organizationId: "organization-1",
          permissions: [{
            permissionId: "reserbase.booking.create",
          }],
          principal: {
            kind: "principal",
            principalId: "principal-1",
          },
          requestId: "caldav-server-request",
          timeZone: "UTC",
        }),
        store: createMemoryCalendarStore(),
      },
    });
    const path =
      "/reserbase/dav/calendars/principal-1/bookings/object-1.ics";
    const response = await server.handle(new Request(
      `https://example.test${path}`,
      {
        method: "PUT",
        headers: {
          authorization: "Basic fixture",
          "content-type": "text/calendar",
          "if-none-match": "*",
        },
        body: calendarObject,
      },
    ));

    expect(response.status).toBe(201);
    expect(authenticate).toHaveBeenCalledOnce();
    expect(registry["booking.create"]).toHaveBeenCalledOnce();
    expect(registry["booking.create"]).toHaveBeenCalledWith(
      expect.objectContaining({
        arguments: [expect.objectContaining({
          idempotencyKey: expect.stringMatching(/^caldav-create-/u),
        })],
      }),
    );
  });

  test("keeps reused DAV authentication independent across requests", async () => {
    const auth = authentication();
    const requestContext = vi.fn((_auth: DavAuthenticationContext, request: Request) => ({
      locale: "en",
      organizationId: auth.organizationId,
      permissions: [],
      principal: { kind: "principal" as const, principalId: auth.principalId },
      requestId: request.headers.get("x-request-id")!,
      timeZone: "UTC",
    }));
    const server = createReserbaseServer({
      core: core(),
      dataSource: { isInitialized: true },
      rateLimit: { limit: 10, store: createMemoryRateLimitStore(), windowSeconds: 60 },
      operations: operations(),
      caldav: {
        authenticate: async () => auth,
        requestContext,
        store: createMemoryCalendarStore(),
      },
    });
    for (const id of ["first", "second"]) {
      const response = await server.handle(new Request("https://example.test/reserbase/dav", {
        method: "PROPFIND", headers: { "x-request-id": id },
      }));
      expect(response.status).toBe(207);
    }
    expect(requestContext).toHaveBeenCalledTimes(2);
    expect(requestContext.mock.calls.map(([, request]) => request.headers.get("x-request-id")))
      .toEqual(["first", "second"]);
  });

  test("requires custom booking operations to apply the opted-in projection", async () => {
    const auth = authentication();
    const memory = createMemoryCalendarStore();
    const transaction = {};
    const registry = operations();
    const withTransaction = vi.fn(() => memory);
    let participate = false;
    const config = {
      core: core(),
      dataSource: { isInitialized: true },
      rateLimit: { limit: 10, store: createMemoryRateLimitStore(), windowSeconds: 60 },
      caldav: {
        authenticate: async () => auth,
        bookingOperations: {
          "booking.reschedule": registry["booking.reschedule"],
          "booking.cancel": registry["booking.cancel"],
          "booking.create": async ({ arguments: args }: { arguments?: readonly unknown[] }) => {
            if (participate) {
              const { idempotencyKey } = args![0] as { idempotencyKey: string };
              await projectCalDavBookingInTransaction({
                operation: "booking.create", bookingId: "fixture-booking", idempotencyKey, transaction,
              });
            }
            return createApplicationResult({ category: "CREATED", payload: { bookingId: "fixture-booking" } });
          },
        },
        requireAtomicProjection: true,
        requestContext: () => ({
          locale: "en",
          organizationId: auth.organizationId,
          permissions: [],
          principal: { kind: "principal" as const, principalId: auth.principalId },
          requestId: "transaction-request",
          timeZone: "UTC",
        }),
        store: memory,
      },
    };
    expect(() => createReserbaseServer(config)).toThrow("configuration is invalid");
    const server = createReserbaseServer({
      ...config,
      caldav: { ...config.caldav, store: { ...memory, withTransaction } },
    });
    const put = () => server.handle(new Request(
      "https://example.test/reserbase/dav/calendars/principal-1/bookings/atomic.ics",
      {
        method: "PUT",
        headers: { "content-type": "text/calendar", "if-none-match": "*" },
        body: calendarObject,
      },
    ));
    expect((await put()).status).toBe(500);
    expect(await memory.list(auth)).toEqual([]);
    participate = true;
    expect((await put()).status).toBe(201);
    expect(withTransaction).toHaveBeenCalledExactlyOnceWith(transaction);
    expect(await memory.list(auth)).toHaveLength(1);
  });

  test("bounds concurrent DAV authentication without preventing OPTIONS discovery", async () => {
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    const authenticate = vi.fn(async () => {
      await stalled;
      return undefined;
    });
    const dataSource = { isInitialized: false };
    const initializeDataSource = vi.fn(async () => {
      dataSource.isInitialized = true;
      return dataSource;
    });
    const server = createReserbaseServer({
      core: core(),
      dataSource,
      initializeDataSource,
      operations: operations(),
      caldav: {
        authenticate,
        requestContext() {
          throw new Error("Authentication must precede context lookup");
        },
        store: createMemoryCalendarStore(),
      },
    });
    const url = "https://example.test/reserbase/dav";
    expect((await server.handle(new Request(url, { method: "OPTIONS" }))).status).toBe(204);
    expect(initializeDataSource).not.toHaveBeenCalled();

    const statuses: number[] = [];
    const requests = Promise.all(Array.from({ length: 65 }, async () => {
      const response = await server.handle(new Request(url, { method: "PROPFIND" }));
      statuses.push(response.status);
    }));
    try {
      await vi.waitFor(() => {
        expect(statuses).toEqual([503]);
        expect(authenticate).toHaveBeenCalledTimes(64);
      });
      expect((await server.handle(new Request(url, { method: "OPTIONS" }))).status).toBe(204);
    } finally {
      release();
      await requests;
    }
    expect(statuses.filter((status) => status === 401)).toHaveLength(64);
    expect((await server.handle(new Request(url, { method: "PROPFIND" }))).status).toBe(401);
  });

  test("requires a complete operation registry for a configured DAV service", () => {
    expect(() => createReserbaseServer({
      core: core(),
      dataSource: { isInitialized: true },
      caldav: {
        authenticate: async () => authentication(),
        requestContext: async () => {
          throw new Error("not reached");
        },
        store: createMemoryCalendarStore(),
      },
    })).toThrow("Reserbase server configuration is invalid");
  });

  test("accepts the exact CalDAV booking subset without a full REST registry", async () => {
    const registry = operations();
    const bookingOperations = Object.freeze({
      "booking.create": registry["booking.create"],
      "booking.reschedule": registry["booking.reschedule"],
      "booking.cancel": registry["booking.cancel"],
    });
    const server = createReserbaseServer({
      core: core(),
      dataSource: { isInitialized: true },
      rateLimit: {
        limit: 10,
        store: createMemoryRateLimitStore(),
        windowSeconds: 60,
      },
      caldav: {
        authenticate: async () => authentication(),
        bookingOperations,
        requestContext: () => ({
          locale: "en",
          organizationId: "organization-1",
          permissions: [{
            permissionId: "reserbase.booking.create",
          }],
          principal: {
            kind: "principal",
            principalId: "principal-1",
          },
          requestId: "caldav-server-request",
          timeZone: "UTC",
        }),
        store: createMemoryCalendarStore(),
      },
    });
    const response = await server.handle(new Request(
      "https://example.test/reserbase/dav/calendars/principal-1/bookings/object-2.ics",
      {
        method: "PUT",
        headers: {
          authorization: "Basic fixture",
          "content-type": "text/calendar",
          "if-none-match": "*",
        },
        body: calendarObject.replace(
          "server-calendar-1",
          "server-calendar-2",
        ),
      },
    ));

    expect(response.status).toBe(201);
    expect(bookingOperations["booking.create"]).toHaveBeenCalledOnce();
  });
});
