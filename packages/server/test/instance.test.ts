import {
  createReserbase,
  type AuthManagementCapability,
  type ProbeResult,
  type ReserbaseConfig,
} from "../../core/src/index.js";
import { describe, expect, expectTypeOf, test, vi } from "vitest";

import {
  CORE_OPERATION_IDS,
  createOperationalProbeBearerAccess,
  createPublicMountPaths,
  createReserbaseServer,
  type ReserbaseServerInstance,
} from "../src/index.js";

function createCoreInstance(
  readinessProbe?: ReserbaseConfig["readinessProbe"],
  managementCapabilities: readonly AuthManagementCapability[] = [],
) {
  const available: ProbeResult = {
    components: [{ name: "reference-database", status: "available" }],
  };
  const config: ReserbaseConfig = {
    authAdapter: {
      managementCapabilities,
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
    readinessProbe: readinessProbe ?? { async check() { return available; } },
  };

  return createReserbase(config);
}

describe("framework-neutral server construction", () => {
  test("publishes administration actions supported by the identity adapter", () => {
    const createServer = (operations?: never) => createReserbaseServer({
      core: createCoreInstance(undefined, ["manage-users"]),
      dataSource: { isInitialized: false },
      ...(operations === undefined ? {} : { operations }),
    });
    const operations = Object.freeze(Object.fromEntries(
      CORE_OPERATION_IDS.map((operationId) => [operationId, vi.fn()]),
    )) as never;
    expect(createServer(operations).administrationOperationIds).toContain("user.list");
    expect(createServer(operations).administrationOperationIds).toContain("booking.list");
    expect(createServer(operations).administrationOperationIds).not.toContain("authSession.revoke");
    expect(createServer(operations).administrationOperationIds).not.toContain("oauthClient.list");
    expect(createServer().administrationOperationIds).toEqual([]);
  });

  test("returns a correlated uncached response for an unmatched HEAD request", async () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
    });
    const response = await server.handle(new Request("https://example.test/unmatched", {
      method: "HEAD",
      headers: { "x-request-id": "missing-endpoint" },
    }));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toBe("missing-endpoint");
    expect(await response.text()).toBe("");
  });

  test("retains one immutable default public mount contract", () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
    });

    expect(server.publicMountPaths).toBe(server.config.publicMountPaths);
    expect(server.publicMountPaths).toEqual({
      apiPath: "/api/reserbase/v1",
      administrationPath: "/admin/reserbase",
      caldavPath: "/reserbase/dav",
    });
    expect(Object.isFrozen(server.publicMountPaths)).toBe(true);
  });

  test("retains one supplied immutable custom public mount contract", () => {
    const publicMountPaths = createPublicMountPaths({
      apiPath: "/booking/v2",
      administrationPath: "/operations",
      caldavPath: "/calendar",
    });
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      publicMountPaths,
    });

    expect(server.publicMountPaths).toBe(publicMountPaths);
    expect(server.config.publicMountPaths).toBe(publicMountPaths);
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

  test("shares the configured lazy initializer across concurrent legacy health checks", async () => {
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
      operationalProbeAccess: "public",
    });

    const ordinary = await server.handle(new Request("https://example.test/ordinary"));
    const health = server.handle(new Request(
      "https://example.test/api/reserbase/health",
    ));
    const secondHealth = server.handle(new Request(
      "https://example.test/api/reserbase/health",
    ));
    await vi.waitFor(() => {
      expect(initializeDataSource).toHaveBeenCalledTimes(1);
    });

    expect(ordinary.status).toBe(404);
    expect(connectionStarts).toBe(1);
    releaseInitialization?.();
    await expect(Promise.all([health, secondHealth])).resolves.toEqual([
      expect.objectContaining({ status: 200 }),
      expect.objectContaining({ status: 200 }),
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
      operationalProbeAccess: "public",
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
      404,
      404,
      404,
      404,
      404,
    ]);
    expect(initializeDataSource).not.toHaveBeenCalled();
  });

  test("returns a safe health failure when an initializer resolves another DataSource", async () => {
    const dataSource = { isInitialized: false };
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource,
      initializeDataSource: async () => ({ isInitialized: true }),
      operationalProbeAccess: "public",
    });

    const response = await server.handle(new Request("https://example.test/api/reserbase/health"));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ code: "HEALTH_CHECK_FAILED" });
  });

  test("returns a safe health failure when an initializer leaves the DataSource uninitialized", async () => {
    const dataSource = { isInitialized: false };
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource,
      initializeDataSource: async () => dataSource,
      operationalProbeAccess: "public",
    });

    const response = await server.handle(new Request("https://example.test/api/reserbase/health"));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ code: "HEALTH_CHECK_FAILED" });
  });

  test("bounds legacy health initialization until underlying work actually settles", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    const dataSource = { isInitialized: false };
    const initializeDataSource = vi.fn(async () => {
      await stalled;
      dataSource.isInitialized = true;
      return dataSource;
    });
    try {
      const server = createReserbaseServer({
        core: createCoreInstance(),
        dataSource,
        initializeDataSource,
        operationalProbeAccess: "public",
      });
      const request = () => new Request("https://example.test/api/reserbase/health");
      const first = server.handle(request());
      let firstStatus: number | undefined;
      void first.then(({ status }) => { firstStatus = status; });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(firstStatus).toBe(503);
      expect((await server.handle(request())).status).toBe(503);
      expect(initializeDataSource).toHaveBeenCalledOnce();
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect((await server.handle(request())).status).toBe(200);
    } finally {
      release();
      vi.useRealTimers();
    }
  });

  test("requires trusted access for detailed operational probes across aliases and methods", async () => {
    const check = vi.fn(async (): Promise<ProbeResult> => ({
      components: [{ name: "database", status: "available" }],
    }));
    const migrationCheck = vi.fn(async () => ({ applied: 4, pending: 0 }));
    const server = createReserbaseServer({
      core: createCoreInstance({ check }),
      dataSource: { isInitialized: false },
      migrationDiagnostics: { dialect: "sqlite", check: migrationCheck },
      publicMountPaths: { apiPath: "/operations/api" },
    });

    const detailedPaths = [
      "/api/reserbase/health",
      "/api/reserbase/health/ready",
      "/api/reserbase/readiness",
      "/operations/api/readiness",
      "/api/reserbase/health/migrations",
      "/operations/api/migrations",
    ];
    for (const path of detailedPaths) {
      for (const method of ["GET", "HEAD", "OPTIONS"]) {
        const response = await server.handle(new Request(`https://example.test${path}`, { method }));
        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
      }
    }
    expect(check).not.toHaveBeenCalled();
    expect(migrationCheck).not.toHaveBeenCalled();

    const live = await server.handle(new Request("https://example.test/operations/api/liveness"));
    expect(live.status).toBe(200);
  });

  test("a failing host probe authorization callback denies access", async () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      operationalProbeAccess: { authorize() { throw new Error("private policy detail"); } },
    });
    const response = await server.handle(new Request("https://example.test/api/reserbase/readiness"));
    expect(response.status).toBe(404);
  });

  test("accepts the configured probe bearer token and rejects missing or incorrect tokens", async () => {
    const token = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh";
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      operationalProbeAccess: createOperationalProbeBearerAccess(token),
    });
    const url = "https://example.test/api/reserbase/v1/readiness";
    const response = await server.handle(new Request(url, {
      headers: { authorization: `Bearer ${token}` },
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      components: [{ name: "reference-database", status: "available" }],
    });
    const denied = await server.handle(new Request(url, {
      headers: { authorization: `Bearer ${token}1` },
    }));
    expect(denied.status).toBe(404);
    expect((await server.handle(new Request(url))).status).toBe(404);
    expect(() => createOperationalProbeBearerAccess("short")).toThrow(TypeError);
  });

  test("handles a health request with standard Request and Response objects", async () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      operationalProbeAccess: "public",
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
      operationalProbeAccess: "public",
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

  test.each([
    { async check(): Promise<ProbeResult> { throw new Error("private probe failure"); } },
    { async check() { return { components: [{ name: "private", status: "invalid" }] } as never; } },
  ])("sanitizes an unsuccessful configured readiness probe %#", async (readinessProbe) => {
    const server = createReserbaseServer({
      core: createCoreInstance(readinessProbe),
      dataSource: { isInitialized: false },
      operationalProbeAccess: "public",
    });
    const url = "https://example.test/api/reserbase/health/ready";

    const get = await server.handle(new Request(url));
    expect(get.status).toBe(503);
    expect(get.headers.get("cache-control")).toBe("no-store");
    await expect(get.json()).resolves.toEqual({
      components: [{
        name: "readiness",
        status: "unavailable",
        errorCode: "READINESS_CHECK_FAILED",
      }],
    });

    const head = await server.handle(new Request(url, { method: "HEAD" }));
    expect(head.status).toBe(503);
    expect(head.headers.get("cache-control")).toBe("no-store");
    expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
    await expect(head.text()).resolves.toBe("");
  });

  test("bounds readiness while sharing a stalled check until it exits", async () => {
    vi.useFakeTimers();
    try {
      const available = {
        components: [{ name: "database", status: "available" }],
      } satisfies ProbeResult;
      let release!: (result: ProbeResult) => void;
      const stalled = new Promise<ProbeResult>((resolve) => { release = resolve; });
      const check = vi.fn<(signal?: AbortSignal) => Promise<ProbeResult>>()
        .mockReturnValueOnce(stalled)
        .mockResolvedValue(available);
      const server = createReserbaseServer({
        core: createCoreInstance({ check }),
        dataSource: { isInitialized: false },
        operationalProbeAccess: "public",
      });
      const url = "https://example.test/api/reserbase/readiness";
      const responses = Promise.all([
        server.handle(new Request(url)),
        server.handle(new Request(url, { method: "HEAD" })),
      ]);
      let completed: Response[] | undefined;
      void responses.then((value) => { completed = value; });
      await vi.advanceTimersByTimeAsync(2_000);

      expect(completed?.map((response) => response.status)).toEqual([503, 503]);
      const [get, head] = await responses;
      expect(get!.headers.get("cache-control")).toBe("no-store");
      await expect(get!.json()).resolves.toEqual({
        components: [{
          name: "readiness",
          status: "unavailable",
          errorCode: "READINESS_CHECK_TIMEOUT",
        }],
      });
      await expect(head!.text()).resolves.toBe("");
      expect(check.mock.calls[0]?.[0]?.aborted).toBe(true);

      for (let poll = 0; poll < 5; poll++) {
        const response = await server.handle(new Request(url));
        expect(response.status).toBe(503);
        await response.body?.cancel();
      }
      expect(check).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      await expect(server.handle(new Request(
        "https://example.test/api/reserbase/liveness",
      ))).resolves.toMatchObject({ status: 200 });

      release(available);
      await vi.advanceTimersByTimeAsync(0);
      await expect(server.handle(new Request(url))).resolves.toMatchObject({ status: 200 });
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("handles OPTIONS health with an empty deterministic response", async () => {
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource: { isInitialized: false },
      operationalProbeAccess: "public",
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
        operationalProbeAccess: "public",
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

  test("denies an unconfigured DAV request without initializing the database", async () => {
    const dataSource = { isInitialized: false };
    const initializeDataSource = vi.fn(async () => {
      dataSource.isInitialized = true;
      return dataSource;
    });
    const server = createReserbaseServer({
      core: createCoreInstance(),
      dataSource,
      initializeDataSource,
    });

    const response = await server.handle(new Request(
      "https://example.test/reserbase/dav",
      { method: "PROPFIND" },
    ));

    expect(response.status).toBe(404);
    expect(response.headers.get("DAV")).toBeNull();
    expect(initializeDataSource).not.toHaveBeenCalled();
  });

  test.each(["REPORT", "MKCOL", "PUT", "DELETE"])(
    "denies unconfigured DAV method %s",
    async (method) => {
      const server = createReserbaseServer({
        core: createCoreInstance(),
        dataSource: { isInitialized: false },
      });

      const response = await server.handle(new Request(
        "https://example.test/reserbase/dav",
        { method },
      ));

      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.text()).resolves.toBe("");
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
