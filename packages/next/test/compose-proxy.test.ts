import {
  createReserbase,
  type ProbeResult,
  type ReserbaseConfig,
} from "../../core/src/index.js";
import { createReserbaseServer } from "../../server/src/index.js";
import {
  NextRequest,
  NextResponse,
  type NextFetchEvent,
  type NextProxy as FrameworkNextProxy,
} from "next/server.js";
import { describe, expect, expectTypeOf, test } from "vitest";

import {
  composeReserbaseProxy,
  createNextReserbase,
  type NextReserbaseInstance,
  type RouteHandler,
} from "../src/index.js";

function createServerInstance() {
  const available: ProbeResult = {
    components: [{ name: "reference-database", status: "available" }],
  };
  const coreConfig: ReserbaseConfig = {
    authAdapter: {
      managementCapabilities: [],
      async resolve() {
        return {
          principal: { kind: "anonymous" },
          permissions: [],
        };
      },
      async revokeSession() {},
    },
    requestEnvironment: {
      async resolve() {
        return {
          locale: "en",
          timeZone: "UTC",
          requestId: "next-construction-test",
        };
      },
    },
    healthProbe: { async check() { return available; } },
    readinessProbe: { async check() { return available; } },
  };

  return createReserbaseServer({
    core: createReserbase(coreConfig),
    dataSource: { isInitialized: false },
    operationalProbeAccess: "public",
  });
}

function createProxyInvocation(
  url: string,
  init?: ConstructorParameters<typeof NextRequest>[1],
) {
  const request = new NextRequest(url, init);
  const event = Object.freeze({
    passThroughOnException() {},
    sourcePage: "/proxy",
    waitUntil() {},
  }) as unknown as NextFetchEvent;

  return { event, request };
}

describe("Next.js adapter construction", () => {
  test.each([
    {},
    { handle: async () => new Response() },
    {
      config: {},
      core: {},
      dataSource: { isInitialized: false },
    },
  ])("rejects a server impostor %#", (server) => {
    expect(() => createNextReserbase({
      server: server as never,
    })).toThrowError(new TypeError("Next.js Reserbase configuration is invalid"));
  });

  test("exposes standard named Route Handlers backed by the same server", async () => {
    const server = createServerInstance();
    const next = createNextReserbase({ server });
    const cases = [
      { method: "GET", status: 200 },
      { method: "POST", status: 405 },
      { method: "PUT", status: 405 },
      { method: "PATCH", status: 405 },
      { method: "DELETE", status: 405 },
      { method: "HEAD", status: 200 },
      { method: "OPTIONS", status: 204 },
    ] as const;

    expectTypeOf(next).toMatchTypeOf<NextReserbaseInstance<
      typeof server.dataSource
    >>();
    expect(next.server).toBe(server);
    expect(Object.isFrozen(next)).toBe(true);

    for (const { method, status } of cases) {
      const handler: RouteHandler = next[method];
      const response = await handler(new Request(
        "https://example.test/api/reserbase/health",
        { method },
      ));

      expect(response).toBeInstanceOf(Response);
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");

      if (method === "GET") {
        expect(response.headers.get("content-type")).toBe(
          "application/json; charset=utf-8",
        );
        await expect(response.json()).resolves.toEqual({
          components: [{ name: "reference-database", status: "available" }],
        });
      } else if (method === "HEAD") {
        expect(response.headers.get("content-type")).toBe(
          "application/json; charset=utf-8",
        );
        await expect(response.text()).resolves.toBe("");
      } else if (method === "OPTIONS") {
        expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
        expect(response.headers.get("content-type")).toBeNull();
        await expect(response.text()).resolves.toBe("");
      } else {
        expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
        expect(response.headers.get("content-type")).toBe(
          "application/json; charset=utf-8",
        );
        await expect(response.text()).resolves.toBe(
          '{"code":"METHOD_NOT_ALLOWED"}',
        );
      }
    }
  });
});

describe("root Proxy composition", () => {
  test("applies the configured host calendar policy to DAV requests", async () => {
    const next = createNextReserbase({ server: createServerInstance() });
    const restricted = new Response(null, { status: 403 });
    const proxy = composeReserbaseProxy(next, undefined, {
      davPolicy: () => restricted,
    });
    const { event, request } = createProxyInvocation(
      "https://example.test/reserbase/dav",
      { method: "PROPFIND" },
    );
    expect(await proxy(request, event)).toBe(restricted);
  });

  test("is a public Next.js Proxy for every allowed host result", async () => {
    const next = createNextReserbase({ server: createServerInstance() });
    const { event, request } = createProxyInvocation(
      "https://example.test/ordinary",
    );
    const hostProxies: FrameworkNextProxy[] = [
      () => null,
      () => undefined,
      () => {},
      () => new Response("standard response"),
      () => NextResponse.next(),
      async () => new Response("promised response"),
    ];
    const results = [];

    for (const hostProxy of hostProxies) {
      const composed: FrameworkNextProxy = composeReserbaseProxy(
        next,
        hostProxy,
      );

      results.push(await composed(request, event));
    }

    expect(results[0]).toBeNull();
    expect(results[1]).toBeUndefined();
    expect(results[2]).toBeUndefined();
    expect(results[3]).toBeInstanceOf(Response);
    expect(results[4]).toBeInstanceOf(NextResponse);
    expect(results[5]).toBeInstanceOf(Response);
  });

  test("routes PROPFIND through the configured server dispatch", async () => {
    const server = createServerInstance();
    const next = createNextReserbase({ server });
    const proxy = composeReserbaseProxy(next);
    const { event, request } = createProxyInvocation(
      "https://example.test/reserbase/dav",
      { method: "PROPFIND" },
    );

    const response = await proxy(request, event);

    expect(next.server).toBe(server);
    expect(response).toBeInstanceOf(Response);
    expect(response?.status).toBe(404);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    await expect(response?.text()).resolves.toBe("");
  });

  test.each(["REPORT", "MKCOL", "PUT", "DELETE"])(
    "intercepts DAV method %s with the configured server's safe response",
    async (method) => {
      const server = createServerInstance();
      const next = createNextReserbase({ server });
      const hostRequests: NextRequest[] = [];
      const proxy = composeReserbaseProxy(next, (request) => {
        hostRequests.push(request);
        return new Response("host mutation response", { status: 200 });
      });
      const { event, request } = createProxyInvocation(
        "https://example.test/reserbase/dav",
        { method },
      );

      const response = await proxy(request, event);

      expect(next.server).toBe(server);
      expect(hostRequests).toEqual([]);
      expect(response).toBeInstanceOf(Response);
      expect(response?.status).toBe(404);
      expect(response?.headers.get("cache-control")).toBe("no-store");
      await expect(response?.text()).resolves.toBe("");
    },
  );

  test("delegates ordinary paths and preserves the host Response by identity", async () => {
    const server = createServerInstance();
    const next = createNextReserbase({ server });
    const hostResponse = new Response("host response", {
      status: 218,
      headers: {
        "x-host-proxy": "preserved",
      },
    });
    const requests: NextRequest[] = [];
    const events: NextFetchEvent[] = [];
    const proxy = composeReserbaseProxy(next, async (request, event) => {
      requests.push(request);
      events.push(event);
      return hostResponse;
    });
    const { event, request } = createProxyInvocation(
      "https://example.test/ordinary",
    );

    const response = await proxy(request, event);

    expect(requests).toEqual([request]);
    expect(events).toEqual([event]);
    expect(response).toBe(hostResponse);
    expect(response?.status).toBe(218);
    expect(response?.headers.get("x-host-proxy")).toBe("preserved");
    await expect(response?.text()).resolves.toBe("host response");
  });

  test("forwards the exact Next.js invocation context to the host Proxy", async () => {
    const next = createNextReserbase({ server: createServerInstance() });
    const contexts: NextFetchEvent[] = [];
    const proxy = composeReserbaseProxy(next, (_request, context) => {
      contexts.push(context);
      return undefined;
    });
    const { event, request } = createProxyInvocation(
      "https://example.test/ordinary",
    );

    await proxy(request, event);

    expect(contexts).toEqual([event]);
  });
});
