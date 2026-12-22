import { describe, expect, expectTypeOf, test } from "vitest";
import manifestSource from "../package.json?raw";

import {
  StableError,
  createReserbase,
  type AnonymousPrincipal,
  type AuthAdapter,
  type AuthManagementCapability,
  type Principal,
  type ProbeResult,
  type ReserbaseConfig,
  type ReserbaseInstance,
  type ReserbaseRequestContext,
  type ResolvedPermission,
} from "../src/index.js";

function validConfig(): ReserbaseConfig {
  const result: ProbeResult = {
    components: [{ name: "core", status: "available" }],
  };

  return {
    authAdapter: {
      managementCapabilities: ["manage-sessions"],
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
        return { locale: "en", timeZone: "UTC", requestId: "request-test" };
      },
    },
    healthProbe: { async check() { return result; } },
    readinessProbe: { async check() { return result; } },
  };
}

describe("public construction contracts", () => {
  test("principals and permissions expose immutable discriminated data", () => {
    expectTypeOf<Principal>().toEqualTypeOf<{
      readonly kind: "principal";
      readonly principalId: string;
    }>();
    expectTypeOf<AnonymousPrincipal>().toEqualTypeOf<{
      readonly kind: "anonymous";
    }>();
    expectTypeOf<ResolvedPermission>().toEqualTypeOf<{
      readonly permissionId: string;
    }>();
  });

  test("auth adapters declare management support and session revocation", () => {
    const capability = "manage-sessions" satisfies AuthManagementCapability;
    const adapter = {
      managementCapabilities: [capability],
      async resolve() {
        return {
          principal: { kind: "anonymous" },
          permissions: [],
        };
      },
      async revokeSession() {},
    } satisfies AuthAdapter;

    expect(adapter.managementCapabilities).toEqual(["manage-sessions"]);
    expectTypeOf<AuthManagementCapability>().toEqualTypeOf<
      | "manage-users"
      | "manage-sessions"
      | "manage-credentials"
      | "manage-clients"
      | "manage-signing-keys"
    >();
  });

  test("stable errors cross framework boundaries without transport metadata", () => {
    const error = new StableError("CONTRACT_FAILURE", "The contract failed.", {
      details: { component: "test" },
    });

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("CONTRACT_FAILURE");
    expect(error.message).toBe("The contract failed.");
    expect(error.details).toEqual({ component: "test" });
    expect("status" in error).toBe(false);
  });

  test("instances resolve fresh request-local contexts through injected ports", async () => {
    const authAdapter = {
      managementCapabilities: ["manage-sessions"],
      async resolve(request: Request) {
        const principalId = request.headers.get("x-principal-id") ?? "anonymous";

        return principalId === "anonymous"
          ? {
              principal: { kind: "anonymous" as const },
              permissions: [],
            }
          : {
              principal: { kind: "principal" as const, principalId },
              organizationId: request.headers.get("x-organization-id") ?? undefined,
              sessionId: request.headers.get("x-session-id") ?? undefined,
              permissions: [
                { permissionId: request.headers.get("x-permission-id") ?? "booking.read" },
              ],
            };
      },
      async revokeSession() {},
    } satisfies AuthAdapter;
    const passingProbeResult: ProbeResult = {
      components: [{ name: "core", status: "available" }],
    };
    const config: ReserbaseConfig = {
      authAdapter,
      requestEnvironment: {
        async resolve(request) {
          return {
            locale: request.headers.get("x-locale") ?? "en",
            timeZone: request.headers.get("x-time-zone") ?? "UTC",
            requestId: request.headers.get("x-request-id") ?? "request-default",
          };
        },
      },
      healthProbe: { async check() { return passingProbeResult; } },
      readinessProbe: { async check() { return passingProbeResult; } },
    };

    const instance = createReserbase(config);
    expectTypeOf(instance).toEqualTypeOf<ReserbaseInstance>();

    const [first, second] = await Promise.all([
      instance.resolveRequestContext(new Request("https://example.test/first", {
        headers: {
          "x-principal-id": "principal-first",
          "x-organization-id": "organization-first",
          "x-session-id": "session-first",
          "x-permission-id": "booking.first",
          "x-locale": "en-US",
          "x-time-zone": "America/New_York",
          "x-request-id": "request-first",
        },
      })),
      instance.resolveRequestContext(new Request("https://example.test/second", {
        headers: {
          "x-principal-id": "principal-second",
          "x-organization-id": "organization-second",
          "x-session-id": "session-second",
          "x-permission-id": "booking.second",
          "x-locale": "ko-KR",
          "x-time-zone": "Asia/Seoul",
          "x-request-id": "request-second",
        },
      })),
    ]);

    expectTypeOf(first).toEqualTypeOf<ReserbaseRequestContext>();
    expect(first).toMatchObject({
      principal: { kind: "principal", principalId: "principal-first" },
      organizationId: "organization-first",
      sessionId: "session-first",
      locale: "en-US",
      timeZone: "America/New_York",
      permissions: [{ permissionId: "booking.first" }],
      requestId: "request-first",
    });
    expect(second).toMatchObject({
      principal: { kind: "principal", principalId: "principal-second" },
      organizationId: "organization-second",
      sessionId: "session-second",
      locale: "ko-KR",
      timeZone: "Asia/Seoul",
      permissions: [{ permissionId: "booking.second" }],
      requestId: "request-second",
    });
    expect(first).not.toBe(second);
    expect(first.permissions).not.toBe(second.permissions);
  });
});

describe("stable errors", () => {
  test("defensively copies and freezes bounded structured details", () => {
    const supplied = {
      component: "auth",
      nested: { state: "before" },
      attempts: [{ count: 1 }],
    };
    const error = new StableError("AUTH_FAILURE", "Authentication failed.", {
      details: supplied,
    });

    supplied.component = "changed";
    supplied.nested.state = "after";
    supplied.attempts[0]!.count = 2;

    expect(error.details).toEqual({
      component: "auth",
      nested: { state: "before" },
      attempts: [{ count: 1 }],
    });
    expect(Object.isFrozen(error.details)).toBe(true);
    expect(Object.isFrozen(error.details?.nested)).toBe(true);
    expect(Object.isFrozen(error.details?.attempts)).toBe(true);
  });

  test.each(["", " ", "not stable", "-leading-separator", "trailing-"])(
    "rejects the invalid stable code %j",
    (code) => {
      expect(() => new StableError(code, "Failure.")).toThrow(TypeError);
    },
  );

  test("rejects an empty human message", () => {
    expect(() => new StableError("FAILURE", "  ")).toThrow(TypeError);
  });

  test("retains an optional cause", () => {
    const cause = new Error("root cause");
    const error = new StableError("FAILURE", "Failure.", { cause });

    expect(error.cause).toBe(cause);
  });

  test("omits the cause property when cause is absent or explicitly undefined", () => {
    const errors = [
      new StableError("FAILURE", "Failure."),
      new StableError("FAILURE", "Failure.", { cause: undefined }),
    ];

    for (const error of errors) {
      expect("cause" in error).toBe(false);
    }
  });

  test("rejects functions, class instances, cycles, and sensitive fields", () => {
    class DetailContainer {
      readonly value = "unsafe";
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    const unsafeDetails: unknown[] = [
      { callback: (() => undefined) as never },
      { container: new DetailContainer() as never },
      cyclic as never,
      { accessToken: "do-not-emit" },
    ];

    for (const details of unsafeDetails) {
      expect(() => new StableError("FAILURE", "Failure.", {
        details: details as never,
      })).toThrow(TypeError);
    }
  });

  test("rejects detail collections beyond the bounded size", () => {
    const values = Array.from({ length: 65 }, (_, index) => index);

    expect(() => new StableError("FAILURE", "Failure.", {
      details: { values },
    })).toThrow(TypeError);
  });

  test("rejects sparse, accessor-backed, or custom-property arrays without reading them", () => {
    const sparse = Array<string>(1);
    const accessorBacked: string[] = [];
    let accessorReads = 0;
    Object.defineProperty(accessorBacked, "0", {
      configurable: true,
      enumerable: true,
      get() {
        accessorReads += 1;
        return "unsafe";
      },
    });
    Object.defineProperty(accessorBacked, "length", { value: 1 });
    const customProperty = ["safe"];
    Object.defineProperty(customProperty, "accessToken", {
      enumerable: true,
      value: "do-not-emit",
    });

    for (const values of [sparse, accessorBacked, customProperty]) {
      expect(() => new StableError("FAILURE", "Failure.", {
        details: { values },
      })).toThrow(TypeError);
    }
    expect(accessorReads).toBe(0);
  });
});

describe("instance construction", () => {
  test.each([
    ["config", undefined],
    ["authAdapter", { ...validConfig(), authAdapter: undefined }],
    ["requestEnvironment", { ...validConfig(), requestEnvironment: {} }],
    ["healthProbe", { ...validConfig(), healthProbe: { check: undefined } }],
    ["readinessProbe", { ...validConfig(), readinessProbe: undefined }],
  ])("rejects an invalid %s port with a stable configuration error", (_name, config) => {
    expect(() => createReserbase(config as never)).toThrowError(
      expect.objectContaining({ code: "CORE_CONFIGURATION_INVALID" }),
    );
  });

  test("rejects an unknown authentication management capability", () => {
    const config = validConfig();
    (config.authAdapter.managementCapabilities as string[]).push("manage-unknown");

    expect(() => createReserbase(config)).toThrowError(
      expect.objectContaining({ code: "CORE_CONFIGURATION_INVALID" }),
    );
  });

  test("rejects sparse authentication management capabilities", () => {
    const config = validConfig();
    const adapter = config.authAdapter as unknown as {
      managementCapabilities: AuthManagementCapability[];
    };
    adapter.managementCapabilities = Array<AuthManagementCapability>(1);

    expect(() => createReserbase(config)).toThrowError(
      expect.objectContaining({ code: "CORE_CONFIGURATION_INVALID" }),
    );
  });

  test("rejects accessor-backed authentication capabilities without reading them", () => {
    const config = validConfig();
    const capabilities: AuthManagementCapability[] = [];
    let accessorReads = 0;
    Object.defineProperty(capabilities, "0", {
      configurable: true,
      enumerable: true,
      get() {
        accessorReads += 1;
        return "manage-sessions";
      },
    });
    Object.defineProperty(capabilities, "length", { value: 1 });
    const adapter = config.authAdapter as unknown as {
      managementCapabilities: AuthManagementCapability[];
    };
    adapter.managementCapabilities = capabilities;

    expect(() => createReserbase(config)).toThrowError(
      expect.objectContaining({ code: "CORE_CONFIGURATION_INVALID" }),
    );
    expect(accessorReads).toBe(0);
  });

  test("snapshots supplied port references and freezes the Stage 0 surface", async () => {
    const original = validConfig();
    const replacement = validConfig();
    let originalCalls = 0;
    let replacementCalls = 0;
    original.authAdapter.resolve = async () => {
      originalCalls += 1;
      return { principal: { kind: "anonymous" }, permissions: [] };
    };
    replacement.authAdapter.resolve = async () => {
      replacementCalls += 1;
      return { principal: { kind: "anonymous" }, permissions: [] };
    };
    const mutableConfig = { ...original };
    const instance = createReserbase(mutableConfig);

    mutableConfig.authAdapter = replacement.authAdapter;
    await instance.resolveRequestContext(new Request("https://example.test"));

    expect(originalCalls).toBe(1);
    expect(replacementCalls).toBe(0);
    expect(Object.keys(instance).sort()).toEqual([
      "authManagementCapabilities",
      "compatibility",
      "health",
      "readiness",
      "resolveRequestContext",
    ]);
    expect(instance.compatibility).toEqual({
      packageName: "@reserbase/core",
      packageVersion: "0.1.0",
    });
    expect(instance.compatibility.packageVersion).toBe(JSON.parse(manifestSource).version);
    expect(Object.isFrozen(instance)).toBe(true);
    expect(Object.isFrozen(instance.compatibility)).toBe(true);
  });

  test("delegates health and readiness to their explicit probes and isolates results", async () => {
    const config = validConfig();
    const healthSource = {
      components: [{ name: "database", status: "degraded" as const, errorCode: "DB_DELAY" }],
    };
    const readinessSource = {
      components: [{ name: "migrations", status: "unavailable" as const, errorCode: "DB_PENDING" }],
    };
    let healthChecks = 0;
    let readinessChecks = 0;
    config.healthProbe.check = async () => {
      healthChecks += 1;
      return healthSource;
    };
    config.readinessProbe.check = async () => {
      readinessChecks += 1;
      return readinessSource;
    };
    const instance = createReserbase(config);

    const health = await instance.health();
    const readiness = await instance.readiness();
    healthSource.components[0]!.name = "changed";
    readinessSource.components[0]!.errorCode = "CHANGED";

    expect(healthChecks).toBe(1);
    expect(readinessChecks).toBe(1);
    expect(health).toEqual({
      components: [{ name: "database", status: "degraded", errorCode: "DB_DELAY" }],
    });
    expect(readiness).toEqual({
      components: [{ name: "migrations", status: "unavailable", errorCode: "DB_PENDING" }],
    });
    expect(Object.isFrozen(health)).toBe(true);
    expect(Object.isFrozen(health.components)).toBe(true);
    expect(Object.isFrozen(health.components[0])).toBe(true);
  });

  test("rejects an empty probe component name or error code", async () => {
    const invalidName = validConfig();
    invalidName.healthProbe.check = async () => ({
      components: [{ name: "", status: "available" }],
    });
    const invalidCode = validConfig();
    invalidCode.readinessProbe.check = async () => ({
      components: [{ name: "core", status: "unavailable", errorCode: " " }],
    });

    await expect(createReserbase(invalidName).health()).rejects.toMatchObject({
      code: "PROBE_RESULT_INVALID",
    });
    await expect(createReserbase(invalidCode).readiness()).rejects.toMatchObject({
      code: "PROBE_RESULT_INVALID",
    });
  });

  test("rejects sparse probe components", async () => {
    const config = validConfig();
    config.healthProbe.check = async () => ({
      components: Array(1) as never,
    });

    await expect(createReserbase(config).health()).rejects.toMatchObject({
      code: "PROBE_RESULT_INVALID",
    });
  });

  test("rejects accessor-backed probe components without reading them", async () => {
    const config = validConfig();
    const components: ProbeResult["components"] = [];
    let accessorReads = 0;
    Object.defineProperty(components, "0", {
      configurable: true,
      enumerable: true,
      get() {
        accessorReads += 1;
        return { name: "core", status: "available" };
      },
    });
    Object.defineProperty(components, "length", { value: 1 });
    config.healthProbe.check = async () => ({ components });

    await expect(createReserbase(config).health()).rejects.toMatchObject({
      code: "PROBE_RESULT_INVALID",
    });
    expect(accessorReads).toBe(0);
  });
});

describe("request context validation and isolation", () => {
  test("copies and freezes every adapter-owned context value", async () => {
    const config = validConfig();
    const principal = { kind: "principal" as const, principalId: "principal-one" };
    const permissions = [{ permissionId: "booking.read" }];
    config.authAdapter.resolve = async () => ({
      principal,
      organizationId: "organization-one",
      sessionId: "session-one",
      permissions,
    });
    const instance = createReserbase(config);

    const context = await instance.resolveRequestContext(new Request("https://example.test"));
    principal.principalId = "changed";
    permissions[0]!.permissionId = "changed";

    expect(context.principal).toEqual({ kind: "principal", principalId: "principal-one" });
    expect(context.permissions).toEqual([{ permissionId: "booking.read" }]);
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.principal)).toBe(true);
    expect(Object.isFrozen(context.permissions)).toBe(true);
    expect(Object.isFrozen(context.permissions[0])).toBe(true);
  });

  test("returns distinct readonly permission arrays even when an adapter shares an empty array", async () => {
    const config = validConfig();
    const sharedPermissions: ResolvedPermission[] = [];
    config.authAdapter.resolve = async () => ({
      principal: { kind: "anonymous" },
      permissions: sharedPermissions,
    });
    const instance = createReserbase(config);

    const [first, second] = await Promise.all([
      instance.resolveRequestContext(new Request("https://example.test/first")),
      instance.resolveRequestContext(new Request("https://example.test/second")),
    ]);

    expect(first.principal).toEqual({ kind: "anonymous" });
    expect(first.permissions).not.toBe(sharedPermissions);
    expect(first.permissions).not.toBe(second.permissions);
    expect(Object.isFrozen(first.permissions)).toBe(true);
  });

  test("rejects sparse resolved permissions", async () => {
    const config = validConfig();
    config.authAdapter.resolve = async () => ({
      principal: { kind: "anonymous" },
      permissions: Array<ResolvedPermission>(1),
    });

    await expect(
      createReserbase(config).resolveRequestContext(new Request("https://example.test")),
    ).rejects.toMatchObject({ code: "REQUEST_CONTEXT_INVALID" });
  });

  test("rejects accessor-backed permissions without reading them", async () => {
    const config = validConfig();
    const permissions: ResolvedPermission[] = [];
    let accessorReads = 0;
    Object.defineProperty(permissions, "0", {
      configurable: true,
      enumerable: true,
      get() {
        accessorReads += 1;
        return { permissionId: "booking.read" };
      },
    });
    Object.defineProperty(permissions, "length", { value: 1 });
    config.authAdapter.resolve = async () => ({
      principal: { kind: "anonymous" },
      permissions,
    });

    await expect(
      createReserbase(config).resolveRequestContext(new Request("https://example.test")),
    ).rejects.toMatchObject({ code: "REQUEST_CONTEXT_INVALID" });
    expect(accessorReads).toBe(0);
  });

  test.each([
    ["principal identifier", { principal: { kind: "principal", principalId: " " }, permissions: [] }, undefined],
    ["organization identifier", { principal: { kind: "anonymous" }, organizationId: "", permissions: [] }, undefined],
    ["session identifier", { principal: { kind: "anonymous" }, sessionId: " ", permissions: [] }, undefined],
    ["permission identifier", { principal: { kind: "anonymous" }, permissions: [{ permissionId: "" }] }, undefined],
    ["locale", undefined, { locale: "", timeZone: "UTC", requestId: "request" }],
    ["time zone", undefined, { locale: "en", timeZone: " ", requestId: "request" }],
    ["request identifier", undefined, { locale: "en", timeZone: "UTC", requestId: "" }],
  ])("rejects an empty %s from request ports", async (_name, auth, environment) => {
    const config = validConfig();
    if (auth !== undefined) {
      config.authAdapter.resolve = async () => auth as never;
    }
    if (environment !== undefined) {
      config.requestEnvironment.resolve = async () => environment;
    }

    await expect(
      createReserbase(config).resolveRequestContext(new Request("https://example.test")),
    ).rejects.toMatchObject({ code: "REQUEST_CONTEXT_INVALID" });
  });
});

describe("core package boundaries", () => {
  test("declares no runtime dependencies or forbidden package imports", async () => {
    const manifest = JSON.parse(manifestSource) as {
      dependencies?: Record<string, string>;
    };
    expect(manifest.dependencies ?? {}).toEqual({});

    const sourceFiles = import.meta.glob("../src/**/*.ts", {
      eager: true,
      import: "default",
      query: "?raw",
    }) as Record<string, string>;
    const forbiddenImports = [
      "next",
      "react",
      "typeorm",
      "pg",
      "mysql",
      "sqlite",
      "stripe",
    ];

    for (const source of Object.values(sourceFiles)) {
      for (const dependency of forbiddenImports) {
        expect(source).not.toMatch(
          new RegExp(`from ["']${dependency}(?:/|["'])`),
        );
      }
    }
  });
});
