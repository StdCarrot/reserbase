import { describe, expect, test, vi } from "vitest";

import {
  createClientSession,
  createNextReserbase,
  createSessionCookie,
} from "../src/index.js";

function server(handle: (request: Request) => Promise<Response>) {
  const publicMountPaths = Object.freeze({
    apiPath: "/booking/v1",
    administrationPath: "/operations",
    caldavPath: "/calendar",
  });
  return {
    config: {},
    core: {},
    dataSource: { isInitialized: true },
    publicMountPaths,
    handle,
  } as never;
}

describe("Next.js public API adapter", () => {
  test("exports every supported method from one configured server instance", async () => {
    const handle = vi.fn(async () => new Response("ok"));
    const instance = createNextReserbase({ server: server(handle) });

    expect(instance.publicMountPaths).toEqual({
      apiPath: "/booking/v1",
      administrationPath: "/operations",
      caldavPath: "/calendar",
    });
    expect(new Set([
      instance.GET,
      instance.POST,
      instance.PUT,
      instance.PATCH,
      instance.DELETE,
      instance.HEAD,
      instance.OPTIONS,
    ]).size).toBe(1);
    expect(instance.isApiRequest(new Request(
      "https://example.test/booking/v1/scopes",
    ))).toBe(true);
    expect(instance.isApiRequest(new Request(
      "https://example.test/api/reserbase/v1/scopes",
    ))).toBe(false);

    const response = await instance.GET(new Request(
      "https://example.test/booking/v1/scopes",
      { headers: { authorization: "Bearer token" } },
    ));
    expect(response.status).toBe(200);
    expect(handle).toHaveBeenCalledOnce();
  });

  test("applies the request boundary to a booking host", async () => {
    const instance = createNextReserbase({
      server: {
        kind: "booking",
        dataSource: { isInitialized: true } as never,
        publicMountPaths: {
          apiPath: "/book",
          administrationPath: "/admin",
          caldavPath: "/dav",
        },
        openApiDocument: {},
        async handle(request) {
          return Response.json({ requestId: request.headers.get("x-request-id") });
        },
      },
    });
    const response = await instance.GET(new Request("https://example.test/book/availability", {
      headers: { "x-request-id": "host-request" },
    }));
    expect(await response.json()).toEqual({ requestId: "host-request" });
    expect(instance.authRouteHandlers).toBeUndefined();
    const unsafe = await instance.POST(new Request("https://example.test/book/bookings", {
      method: "POST",
      headers: { cookie: "__Host-reserbase.session=host-session" },
    }));
    expect(unsafe.status).toBe(403);
  });

  test("normalizes request identity and organization once per request", async () => {
    const seen: Request[] = [];
    const instance = createNextReserbase({
      server: server(async (request) => {
        seen.push(request);
        return Response.json({ requestId: request.headers.get("x-request-id") });
      }),
    });
    const requests = ["organization-one", "organization-two"].map(
      (organizationId) => instance.GET(new Request(
        "https://example.test/booking/v1/organization",
        {
          headers: {
            cookie: `reserbase.organization=${organizationId}`,
            authorization: "Bearer token",
          },
        },
      )),
    );

    const responses = await Promise.all(requests);
    const requestIds = await Promise.all(responses.map(async (response) => (
      (await response.json() as { requestId: string }).requestId
    )));
    expect(seen.map((request) => request.headers.get("x-organization-id")))
      .toEqual(["organization-one", "organization-two"]);
    expect(requestIds).toHaveLength(2);
    expect(requestIds[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIds[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIds[0]).not.toBe(requestIds[1]);
  });

  test("copies route request data without using the incoming Request as constructor input", async () => {
    const instance = createNextReserbase({
      server: server(async (request) => Response.json({
        method: request.method,
        body: await request.text(),
        contentType: request.headers.get("content-type"),
      })),
    });
    const response = await instance.POST(new Request(
      "https://example.test/booking/v1/bookings",
      {
        method: "POST",
        headers: {
          authorization: "Bearer token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ resourceId: "resource-one" }),
      },
    ));

    await expect(response.json()).resolves.toEqual({
      method: "POST",
      body: JSON.stringify({ resourceId: "resource-one" }),
      contentType: "application/json",
    });
  });

  test("rejects cookie-authenticated mutations without same-origin CSRF proof", async () => {
    const handle = vi.fn(async () => Response.json({ ok: true }));
    const instance = createNextReserbase({ server: server(handle) });
    const denied = await instance.POST(new Request(
      "https://example.test/booking/v1/bookings",
      {
        method: "POST",
        headers: {
          cookie: "__Host-reserbase.session=session-one; __Host-reserbase.csrf=csrf-one",
          origin: "https://evil.example",
          "x-csrf-token": "csrf-one",
        },
      },
    ));

    expect(denied.status).toBe(403);
    expect(denied.headers.get("cache-control")).toBe("no-store");
    await expect(denied.json()).resolves.toMatchObject({
      code: "CSRF_VALIDATION_FAILED",
      requestId: expect.any(String),
    });
    expect(handle).not.toHaveBeenCalled();

    const accepted = await instance.POST(new Request(
      "https://example.test/booking/v1/bookings",
      {
        method: "POST",
        headers: {
          cookie: "__Host-reserbase.session=session-one; __Host-reserbase.csrf=csrf-one",
          origin: "https://example.test",
          "x-csrf-token": "csrf-one",
        },
      },
    ));
    expect(accepted.status).toBe(200);
    expect(handle).toHaveBeenCalledOnce();
  });
});

describe("bounded client session", () => {
  test("serializes only an explicit permission-derived capability subset", () => {
    const session = createClientSession({
      context: {
        principal: { kind: "principal", principalId: "principal-one" },
        organizationId: "organization-one",
        sessionId: "private-session",
        locale: "ko",
        timeZone: "Asia/Seoul",
        requestId: "request-one",
        permissions: [
          { permissionId: "reserbase.booking.read" },
          { permissionId: "reserbase.organization.manage" },
        ],
      },
      capabilities: {
        readBookings: "reserbase.booking.read",
        manageCatalog: "reserbase.catalog.manage",
      },
    });

    expect(session).toEqual({
      authenticated: true,
      principalId: "principal-one",
      organizationId: "organization-one",
      locale: "ko",
      timeZone: "Asia/Seoul",
      requestId: "request-one",
      capabilities: { readBookings: true, manageCatalog: false },
    });
    expect(JSON.stringify(session)).not.toContain("private-session");
    expect(JSON.stringify(session)).not.toContain("permissionId");
    expect(Object.isFrozen(session)).toBe(true);
    expect(Object.isFrozen(session.capabilities)).toBe(true);
  });

  test("creates a host-only secure session cookie", () => {
    expect(createSessionCookie("session-token", { maxAgeSeconds: 900 })).toBe(
      "__Host-reserbase.session=session-token; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Lax",
    );
  });
});
