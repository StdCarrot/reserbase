import {
  createReserbase,
  type ProbeResult,
  type ReserbaseConfig,
} from "../../core/src/index.js";
import {
  createOperationalProbeBearerAccess,
  createPublicMountPaths,
  createReserbaseServer,
} from "../../server/src/index.js";
import { createReserbaseBookingHost } from "../../server/src/booking-host.js";
import { NextRequest, type NextFetchEvent } from "next/server.js";
import { describe, expect, test, vi } from "vitest";

import {
  composeReserbaseProxy,
  createNextReserbase,
} from "../src/index.js";

test("honors custom proof names through the Next booking host REST boundary", async () => {
  const server = createReserbaseBookingHost({
    dataSource: { isInitialized: false } as never,
    resolveRequestContext: createCoreInstance().resolveRequestContext,
  });
  const next = createNextReserbase({
    server,
    requestContext: {
      sessionCookieName: "host-session",
      csrfCookieName: "host-proof",
      csrfHeaderName: "x-host-proof",
    },
  });
  const origin = "https://booking.example.test";
  const response = await next.POST(new Request(origin + next.publicMountPaths.apiPath + "/bookings", {
    method: "POST",
    headers: {
      cookie: "__Host-reserbase_session=browser-session; host-session=custom-session; host-proof=proof",
      origin,
      "content-type": "application/json",
      "x-host-proof": "proof",
    },
    body: "{}",
  }));

  expect(response.status).toBe(400);
});

function createCoreInstance() {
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
        return { locale: "en", timeZone: "UTC", requestId: "mount-test" };
      },
    },
    healthProbe: { async check() { return available; } },
    readinessProbe: { async check() { return available; } },
  };
  return createReserbase(config);
}

function proxyEvent() {
  return Object.freeze({
    passThroughOnException() {},
    sourcePage: "/proxy",
    waitUntil() {},
  }) as unknown as NextFetchEvent;
}

describe("Next.js public mount composition", () => {
  test("shares the server's immutable default paths and classifies API requests", () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
    });
    const next = createNextReserbase({ server });

    expect(next.publicMountPaths).toBe(server.config.publicMountPaths);
    expect(next.publicMountPaths.administrationPath).toBe("/admin/reserbase");
    expect(next.isApiRequest(new Request(
      "https://example.test/api/reserbase/v1",
    ))).toBe(true);
    expect(next.isApiRequest(new Request(
      "https://example.test/api/reserbase/v1/bookings?cursor=next",
    ))).toBe(true);
    expect(next.isApiRequest(new Request(
      "https://example.test/api/reserbase/v10",
    ))).toBe(false);
  });

  test("uses custom paths for API classification and CalDAV dispatch", async () => {
    const publicMountPaths = createPublicMountPaths({
      apiPath: "/host/bookings/v2",
      administrationPath: "/host/operations",
      caldavPath: "/host/calendars",
    });
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: true },
      publicMountPaths,
    });
    const next = createNextReserbase({ server });
    const hostProxy = vi.fn(() => new Response("host"));
    const proxy = composeReserbaseProxy(next, hostProxy);

    expect(next.publicMountPaths).toBe(publicMountPaths);
    expect(next.isApiRequest(new Request(
      "https://example.test/host/bookings/v2/offerings",
    ))).toBe(true);
    expect(next.isApiRequest(new Request(
      "https://example.test/api/reserbase/v1/offerings",
    ))).toBe(false);
    expect(next.publicMountPaths.administrationPath).toBe("/host/operations");

    const response = await proxy(new NextRequest(
      "https://example.test/host/calendars/customer",
      { method: "PROPFIND" },
    ), proxyEvent());

    expect(response).toMatchObject({ status: 404 });
    expect(response?.headers.get("cache-control")).toBe("no-store");
    await expect(response?.text()).resolves.toBe("");
    expect(hostProxy).not.toHaveBeenCalled();

    const ordinary = await proxy(new NextRequest(
      "https://example.test/reserbase/dav",
    ), proxyEvent());
    await expect(ordinary?.text()).resolves.toBe("host");
    expect(hostProxy).toHaveBeenCalledTimes(1);
    await expect(next.GET(new Request(
      "https://example.test/host/bookings/v2/offerings",
    ))).resolves.toMatchObject({ status: 404 });
  });

  test("protects detailed probes through the custom API mount without initialization", async () => {
    const probeToken = "next-custom-mounts-probe-fixture-only";
    const headers = { authorization: `Bearer ${probeToken}` };
    const checkMigrations = vi.fn(async () => ({ applied: 5, pending: 1 }));
    const initializeDataSource = vi.fn(async () => {
      throw new Error("unexpected initialization");
    });
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      initializeDataSource,
      migrationDiagnostics: { dialect: "postgres", check: checkMigrations },
      operationalProbeAccess: createOperationalProbeBearerAccess(probeToken),
      publicMountPaths: createPublicMountPaths({ apiPath: "/host/bookings/v2" }),
    });
    const next = createNextReserbase({ server });
    const base = "https://example.test/host/bookings/v2";
    for (const path of ["readiness", "migrations"]) {
      const denied = await next.GET(new Request(`${base}/${path}`));
      expect(denied.status).toBe(404);
      expect(denied.headers.get("cache-control")).toBe("no-store");
    }
    expect(checkMigrations).not.toHaveBeenCalled();

    const live = await next.GET(new Request(`${base}/liveness`));
    const ready = await next.GET(new Request(`${base}/readiness`, { headers }));
    const migrations = await next.GET(new Request(`${base}/migrations`, { headers }));

    expect(live.status).toBe(200);
    await expect(live.json()).resolves.toEqual({
      components: [{ name: "process", status: "available" }],
    });
    expect(ready.status).toBe(200);
    await expect(ready.json()).resolves.toEqual({
      components: [{ name: "database", status: "available" }],
    });
    expect(migrations.status).toBe(503);
    expect(migrations.headers.get("cache-control")).toBe("no-store");
    await expect(migrations.json()).resolves.toEqual({
      status: "pending",
      dialect: "postgres",
      applied: 5,
      pending: 1,
      warnings: [],
    });
    expect(initializeDataSource).not.toHaveBeenCalled();
  });
});
