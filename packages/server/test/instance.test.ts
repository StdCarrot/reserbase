import {
  createReserbase,
  type ProbeResult,
  type ReserbaseConfig,
} from "../../core/src/index.js";
import { describe, expect, expectTypeOf, test, vi } from "vitest";

import {
  CORE_OPERATION_IDS,
  createReserbaseServer,
  type ReserbaseServerInstance,
} from "../src/index.js";

function createCoreInstance() {
  const available: ProbeResult = {
    components: [{ name: "reference-database", status: "available" }],
  };
  const config: ReserbaseConfig = {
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
          requestId: "server-construction-test",
        };
      },
    },
    healthProbe: { async check() { return available; } },
    readinessProbe: { async check() { return available; } },
  };

  return createReserbase(config);
}

describe("framework-neutral server construction", () => {
  test.each([
    "/reserbase/dav",
    "/calendar",
    "/calendar/v1",
    "/.well-known/caldav",
  ])("retains reachable canonical DAV root %s", (davPath) => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      davPath,
    });

    expect(server.config.davPath).toBe(davPath);
  });

  test.each([
    "reserbase/dav",
    "/",
    "/reserbase/dav/",
    "/reserbase/dav?depth=1",
    "/reserbase/dav#collection",
    "/reserbase/./dav",
    "/reserbase/../dav",
    "/reserbase/%2e/dav",
    "/reserbase/%2E/dav",
    "/reserbase/%2e%2e/dav",
    "/reserbase/%2E%2E/dav",
    "/reserbase//dav",
    "/reserbase///dav",
    String.raw`/reserbase\dav`,
    String.raw`\\other.example/dav`,
    "//other.example/dav",
    "https://other.example/dav",
  ])("rejects non-canonical DAV root %s", (davPath) => {
    expect(() => createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      davPath,
    })).toThrowError(new TypeError(
      "The Reserbase DAV path must be a canonical absolute path without a trailing slash",
    ));
  });

  test("rejects a non-string DAV root with the canonical path error", () => {
    expect(() => createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      davPath: 7 as never,
    })).toThrowError(new TypeError(
      "The Reserbase DAV path must be a canonical absolute path without a trailing slash",
    ));
  });

  test.each([
    {},
    { health: async () => ({ components: [] }) },
    {
      health: async () => ({ components: [] }),
      readiness: async () => ({ components: [] }),
    },
    {
      health: async () => ({ components: [] }),
      resolveRequestContext: async () => ({}),
    },
  ])("rejects a core impostor %#", (core) => {
    expect(() => createReserbaseServer({
      core: core as never,
      dataSource: { isInitialized: false },
    })).toThrowError(new TypeError("Reserbase server configuration is invalid"));
  });

  test.each([
    {},
    { isInitialized: "false" },
  ])("rejects a DataSource impostor %#", (dataSource) => {
    expect(() => createReserbaseServer({
      core: createCoreInstance(),
      dataSource: dataSource as never,
    })).toThrowError(new TypeError("Reserbase server configuration is invalid"));
  });

  test("rejects a non-callable DataSource initializer", () => {
    expect(() => createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      initializeDataSource: "initialize" as never,
    })).toThrowError(new TypeError("Reserbase server configuration is invalid"));
  });

  test("rejects a non-callable response decorator", () => {
    expect(() => createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      decorateResponse: "decorate" as never,
    })).toThrowError(new TypeError("Reserbase server configuration is invalid"));
  });

  test("retains one core instance and shared DataSource in immutable configuration", () => {
    const core = createCoreInstance();
    const dataSource = { isInitialized: false };
    const suppliedConfig = { core, dataSource };

    const server = createReserbaseServer(suppliedConfig);

    expectTypeOf(server).toMatchTypeOf<ReserbaseServerInstance>();
    expect(server.core).toBe(core);
    expect(server.dataSource).toBe(dataSource);
    expect(server.config).not.toBe(suppliedConfig);
    expect(server.config.core).toBe(core);
    expect(server.config.dataSource).toBe(dataSource);
    expect(Object.isFrozen(server)).toBe(true);
    expect(Object.isFrozen(server.config)).toBe(true);
  });

  test("composes the complete public operation registry without adding routes", async () => {
    const operation = vi.fn(async () => ({ category: "VALUE" as const, payload: null }));
    const operations = Object.freeze(Object.fromEntries(
      CORE_OPERATION_IDS.map((operationId) => [operationId, operation]),
    )) as never;
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      operations,
    });

    expect(server.operations).toBe(operations);
    expect(server.config.operations).toBe(operations);
    await expect(server.handle(new Request("https://example.test/api/reserbase/v1")))
      .resolves.toMatchObject({ status: 404 });
    expect(operation).not.toHaveBeenCalled();
  });

  test("rejects an incomplete public operation registry", () => {
    expect(() => createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      operations: { "organization.read": vi.fn() } as never,
    })).toThrowError(new TypeError("Reserbase server configuration is invalid"));
  });

  test("uses the configured lazy initializer for concurrent Reserbase operations only", async () => {
    const dataSource = { isInitialized: false };
    let releaseInitialization: (() => void) | undefined;
    let initializationPromise: Promise<typeof dataSource> | undefined;
    let connectionStarts = 0;
    const initializeDataSource = vi.fn(() => {
      if (dataSource.isInitialized) {
        return Promise.resolve(dataSource);
      }

      initializationPromise ??= new Promise<typeof dataSource>((resolve) => {
        connectionStarts += 1;
        releaseInitialization = () => {
          dataSource.isInitialized = true;
          resolve(dataSource);
        };
      }).finally(() => {
        initializationPromise = undefined;
      });

      return initializationPromise;
    });
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource,
      initializeDataSource,
    });

    const ordinary = await server.handle(new Request("https://example.test/ordinary"));
    const health = server.handle(new Request(
      "https://example.test/api/reserbase/health",
    ));
    const dav = server.handle(new Request(
      "https://example.test/reserbase/dav",
      { method: "PROPFIND" },
    ));
    await vi.waitFor(() => {
      expect(initializeDataSource).toHaveBeenCalledTimes(2);
    });

    expect(ordinary.status).toBe(404);
    expect(connectionStarts).toBe(1);
    releaseInitialization?.();
    await expect(Promise.all([health, dav])).resolves.toEqual([
      expect.objectContaining({ status: 200 }),
      expect.objectContaining({ status: 207 }),
    ]);
    expect(dataSource.isInitialized).toBe(true);
  });

  test("does not initialize for deterministic non-operational responses", async () => {
    const expectedFailure = new Error("initializer must not run");
    const initializeDataSource = vi.fn(async () => {
      throw expectedFailure;
    });
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      initializeDataSource,
    });
    const requests = [
      new Request("https://example.test/api/reserbase/health", {
        method: "OPTIONS",
      }),
      ...["POST", "PUT", "PATCH", "DELETE"].map((method) => new Request(
        "https://example.test/api/reserbase/health",
        { method },
      )),
      ...["REPORT", "MKCOL", "PUT", "DELETE"].map((method) => new Request(
        "https://example.test/reserbase/dav",
        { method },
      )),
      new Request("https://example.test/ordinary"),
    ];

    const responses = await Promise.all(
      requests.map((request) => server.handle(request)),
    );

    expect(responses.map(({ status }) => status)).toEqual([
      204,
      405,
      405,
      405,
      405,
      501,
      501,
      501,
      501,
      404,
    ]);
    expect(initializeDataSource).not.toHaveBeenCalled();
  });

  test("rejects an initializer that resolves another DataSource", async () => {
    const dataSource = { isInitialized: false };
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource,
      initializeDataSource: async () => ({ isInitialized: true }),
    });

    await expect(server.handle(new Request(
      "https://example.test/api/reserbase/health",
    ))).rejects.toThrowError(new TypeError(
      "The Reserbase DataSource initializer must resolve the configured initialized DataSource",
    ));
  });

  test("rejects an initializer that leaves the DataSource uninitialized", async () => {
    const dataSource = { isInitialized: false };
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource,
      initializeDataSource: async () => dataSource,
    });

    await expect(server.handle(new Request(
      "https://example.test/reserbase/dav",
      { method: "PROPFIND" },
    ))).rejects.toThrowError(new TypeError(
      "The Reserbase DataSource initializer must resolve the configured initialized DataSource",
    ));
  });

  test("handles a health request with standard Request and Response objects", async () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
    });
    const request = new Request("https://example.test/api/reserbase/health");

    const response = await server.handle(request);

    expectTypeOf(server.handle).parameter(0).toEqualTypeOf<Request>();
    expectTypeOf(response).toEqualTypeOf<Response>();
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    await expect(response.json()).resolves.toEqual({
      components: [{ name: "reference-database", status: "available" }],
    });
  });

  test("handles HEAD health without a response body", async () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
    });

    const response = await server.handle(new Request(
      "https://example.test/api/reserbase/health",
      { method: "HEAD" },
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    await expect(response.text()).resolves.toBe("");
  });

  test("handles OPTIONS health with an empty deterministic response", async () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
    });

    const response = await server.handle(new Request(
      "https://example.test/api/reserbase/health",
      { method: "OPTIONS" },
    ));

    expect(response.status).toBe(204);
    expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBeNull();
    await expect(response.text()).resolves.toBe("");
  });

  test.each(["POST", "PUT", "PATCH", "DELETE"])(
    "rejects health method %s with a deterministic safe response",
    async (method) => {
      const server = createReserbaseServer({
        core: createCoreInstance(),
        dataSource: { isInitialized: false },
      });

      const response = await server.handle(new Request(
        "https://example.test/api/reserbase/health",
        { method },
      ));

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toBe(
        "application/json; charset=utf-8",
      );
      await expect(response.text()).resolves.toBe(
        '{"code":"METHOD_NOT_ALLOWED"}',
      );
    },
  );

  test("does not advertise an unsupported DAV compliance class", async () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
    });

    const response = await server.handle(new Request(
      "https://example.test/reserbase/dav",
      { method: "PROPFIND" },
    ));

    expect(response.status).toBe(207);
    expect(response.headers.get("DAV")).toBeNull();
  });

  test.each(["REPORT", "MKCOL", "PUT", "DELETE"])(
    "returns a safe not-implemented response for DAV method %s",
    async (method) => {
      const server = createReserbaseServer({
        core: createCoreInstance(),
        dataSource: { isInitialized: false },
      });

      const response = await server.handle(new Request(
        "https://example.test/reserbase/dav",
        { method },
      ));

      expect(response.status).toBe(501);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toBe(
        "application/json; charset=utf-8",
      );
      await expect(response.text()).resolves.toBe(
        '{"code":"DAV_METHOD_NOT_IMPLEMENTED"}',
      );
    },
  );

  test("does not inject reference-app composition instrumentation", async () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
    });
    const responses = await Promise.all([
      server.handle(new Request("https://example.test/api/reserbase/health")),
      server.handle(new Request("https://example.test/reserbase/dav", {
        method: "PROPFIND",
      })),
      server.handle(new Request("https://example.test/ordinary")),
    ]);

    expect(responses.every((response) => (
      response.headers.get("x-reserbase-composition") === null
      && response.headers.get("x-reserbase-reference-composition") === null
    ))).toBe(true);
  });
});
