import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { NextRequest, type NextFetchEvent } from "next/server.js";
import { describe, expect, test, vi } from "vitest";

import {
  getReferenceDataSource,
  referenceDataSource,
} from "../src/data-source.js";
import {
  resolveReferenceCredentialProtectionKey,
} from "../src/credential-protection-key.js";
import {
  coreReserbase,
  referenceReserbase,
  referenceProxy,
  referenceServerReserbase,
  referenceNextReserbase,
} from "../src/reserbase.js";
import { GET } from "../app/api/reserbase/[[...path]]/route.js";
import rootProxy from "../proxy.js";

function createProxyEvent(): NextFetchEvent {
  return Object.freeze({
    passThroughOnException() {},
    sourcePage: "/proxy",
    waitUntil() {},
  }) as unknown as NextFetchEvent;
}

type ChildExit = readonly [
  code: number | null,
  signal: NodeJS.Signals | null,
];

function observeChildExit(
  child: ChildProcessWithoutNullStreams,
): Promise<ChildExit> {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve([code, signal]));
  });
}

function waitForOrigin(
  child: ChildProcessWithoutNullStreams,
  exited: Promise<ChildExit>,
  output: { value: string },
) {
  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Next.js did not report a listening origin.\n${output.value}`));
    }, 30_000);
    const onData = (chunk: Buffer) => {
      output.value += chunk.toString();
      const match = output.value.match(/http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/);

      if (match?.[1] !== undefined) {
        cleanup();
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    };
    void exited.then(([code, signal]) => {
      cleanup();
      reject(new Error(
        `Next.js exited before listening (code ${String(code)}, signal ${String(signal)}).\n${output.value}`,
      ));
    });
    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout.off("data", onData);
      child.stderr.off("data", onData);
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
  });
}

function signalProductionServer(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
) {
  try {
    if (process.platform === "win32" || child.pid === undefined) {
      child.kill(signal);
    } else {
      process.kill(-child.pid, signal);
    }
  } catch (error) {
    if (
      typeof error !== "object"
      || error === null
      || !("code" in error)
      || error.code !== "ESRCH"
    ) {
      throw error;
    }
  }
}

async function stopProductionServer(
  child: ChildProcessWithoutNullStreams,
  exited: Promise<ChildExit>,
) {
  if (child.exitCode !== null || child.signalCode !== null) {
    await exited;
    return;
  }

  signalProductionServer(child, "SIGTERM");
  let timeoutId: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timeoutId = setTimeout(() => resolve("timeout"), 5_000);
    timeoutId.unref();
  });

  try {
    if (await Promise.race([
      exited.then(() => "exited" as const),
      timeout,
    ]) === "timeout") {
      signalProductionServer(child, "SIGKILL");
      await exited;
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

async function startProductionServer() {
  const child = spawn(
    "pnpm",
    ["start", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: new URL("..", import.meta.url),
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: "pipe",
    },
  );
  const exited = observeChildExit(child);
  const output = { value: "" };

  try {
    const origin = await waitForOrigin(child, exited, output);
    return { child, exited, origin, output };
  } catch (error) {
    await stopProductionServer(child, exited);
    throw error;
  }
}

describe("reference host composition", () => {
  test("accepts only canonical 32-byte credential protection keys", () => {
    const configured = Buffer.alloc(32, 7).toString("base64url");

    expect(resolveReferenceCredentialProtectionKey(configured))
      .toEqual(Uint8Array.from(Buffer.alloc(32, 7)));
    expect(resolveReferenceCredentialProtectionKey(
      undefined,
      () => Uint8Array.from(Buffer.alloc(32, 9)),
    )).toEqual(Uint8Array.from(Buffer.alloc(32, 9)));
    expect(() => resolveReferenceCredentialProtectionKey("short"))
      .toThrow("32 bytes");
    expect(() => resolveReferenceCredentialProtectionKey(`${configured}=`))
      .toThrow("base64url");
  });

  test("shares one immutable composition across the health route and root Proxy", () => {
    expect(Object.isFrozen(referenceReserbase)).toBe(true);
    expect(referenceReserbase.core).toBe(coreReserbase);
    expect(referenceReserbase.server).toBe(referenceServerReserbase);
    expect(referenceReserbase.next).toBe(referenceNextReserbase);
    expect(referenceReserbase.proxy).toBe(referenceProxy);
    expect(referenceReserbase.publicMountPaths).toBe(
      referenceServerReserbase.publicMountPaths,
    );
    expect(referenceNextReserbase.publicMountPaths).toBe(
      referenceReserbase.publicMountPaths,
    );
    expect(referenceReserbase.publicMountPaths).toEqual({
      apiPath: "/api/reserbase/v1",
      administrationPath: "/admin/reserbase",
      caldavPath: "/reserbase/dav",
    });
    expect(referenceServerReserbase.core).toBe(coreReserbase);
    expect(referenceServerReserbase.dataSource).toBe(referenceDataSource);
    expect(referenceServerReserbase.credentialExchangeRoutes).toBeDefined();
    expect(referenceServerReserbase.authInteractionRoutes).toBeDefined();
    expect(referenceNextReserbase.server).toBe(referenceServerReserbase);
    expect(GET).toBe(referenceNextReserbase.GET);
    expect(rootProxy).toBe(referenceProxy);
  });

  test("retries failure and opens one native connection for concurrent requests", async () => {
    const originalInitialize = referenceDataSource.initialize.bind(referenceDataSource);
    const initialize = vi.spyOn(referenceDataSource, "initialize")
      .mockImplementation(originalInitialize)
      .mockRejectedValueOnce(new Error("expected initialization failure"));

    try {
      await expect(referenceNextReserbase.GET(new Request(
        "https://example.test/api/reserbase/health?attempt=failed",
      ))).rejects.toThrow("expected initialization failure");
      expect(referenceDataSource.isInitialized).toBe(false);

      const requestPairs = Array.from({ length: 24 }, (_, index) => [
        referenceNextReserbase.GET(new Request(
          `https://example.test/api/reserbase/health?request=${index}`,
        )),
        referenceProxy(
          new NextRequest(`https://example.test/reserbase/dav?request=${index}`, {
            method: "PROPFIND",
          }),
          createProxyEvent(),
        ),
      ]).flat();
      const responses = await Promise.all(requestPairs);
      const dataSources = await Promise.all(Array.from(
        { length: 24 },
        async () => getReferenceDataSource(),
      ));
      const driver = referenceDataSource.driver as typeof referenceDataSource.driver & {
        readonly databaseConnection?: object;
      };
      const databaseConnection = driver.databaseConnection;
      const compositions = responses.map((response) => (
        response?.headers.get("x-reserbase-reference-composition")
      ));
      const healthBodies = await Promise.all(
        responses
          .filter((response) => response?.status === 200)
          .map((response) => response?.json()),
      );

      expect(responses).toHaveLength(48);
      expect(responses.filter((response) => response?.status === 200)).toHaveLength(24);
      expect(responses.filter((response) => response?.status === 207)).toHaveLength(24);
      expect(healthBodies).toEqual(Array.from({ length: 24 }, () => ({
        components: [{ name: "reference-database", status: "available" }],
      })));
      expect(dataSources.every((dataSource) => dataSource === referenceDataSource)).toBe(true);
      expect(referenceServerReserbase.dataSource).toBe(referenceDataSource);
      expect(referenceDataSource.options.synchronize).toBe(false);
      expect(referenceDataSource.isInitialized).toBe(true);
      expect(initialize).toHaveBeenCalledTimes(2);
      expect(databaseConnection).toBeDefined();
      expect(getReferenceDataSource().driver).toBe(driver);
      expect((getReferenceDataSource().driver as typeof driver).databaseConnection).toBe(
        databaseConnection,
      );
      expect(compositions[0]).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(compositions.every((composition) => composition === compositions[0])).toBe(
        true,
      );
      expect(responses.every((response) => (
        response?.headers.get("x-reserbase-composition") === null
      ))).toBe(true);
    } finally {
      initialize.mockRestore();
      if (referenceDataSource.isInitialized) {
        await referenceDataSource.destroy();
      }
    }
  });
});

describe("production process lifecycle", () => {
  test("reuses an exit observation registered immediately after spawn", async () => {
    const child = spawn(process.execPath, ["--eval", "process.exit(17)"], {
      stdio: "pipe",
    });
    const exited = observeChildExit(child);

    await expect(exited).resolves.toEqual([17, null]);
    await stopProductionServer(child, exited);
    expect(child.exitCode).toBe(17);
  });
});

describe("production Next.js server", () => {
  test("serves DAV, REST health, and the ordinary page from one embedded host", async () => {
    const production = await startProductionServer();

    try {
      const [
        davResponse,
        healthResponse,
        exchangeResponse,
        pageResponse,
      ] = await Promise.all([
        fetch(`${production.origin}/reserbase/dav`, {
          method: "PROPFIND",
          signal: AbortSignal.timeout(10_000),
        }),
        fetch(`${production.origin}/api/reserbase/health`, {
          signal: AbortSignal.timeout(10_000),
        }),
        fetch(`${production.origin}/api/reserbase/auth/exchange`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            apiCredential: "raw-api-key-that-must-not-be-reflected",
            organizationId: "organization-1",
          }),
          signal: AbortSignal.timeout(10_000),
        }),
        fetch(production.origin, {
          signal: AbortSignal.timeout(10_000),
        }),
      ]);

      expect(davResponse.status).toBe(207);
      expect(davResponse.headers.get("content-type")).toBe(
        "application/xml; charset=utf-8",
      );
      await expect(davResponse.text()).resolves.toContain(
        '<D:multistatus xmlns:D="DAV:"/>',
      );

      expect(healthResponse.status).toBe(200);
      await expect(healthResponse.json()).resolves.toEqual({
        components: [{ name: "reference-database", status: "available" }],
      });
      expect(exchangeResponse.status).toBe(401);
      expect(exchangeResponse.headers.get("cache-control")).toBe("no-store");
      expect(await exchangeResponse.text()).not.toContain(
        "raw-api-key-that-must-not-be-reflected",
      );

      const davComposition = davResponse.headers.get(
        "x-reserbase-reference-composition",
      );
      expect(davComposition).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(healthResponse.headers.get(
        "x-reserbase-reference-composition",
      )).toBe(davComposition);
      expect(exchangeResponse.headers.get(
        "x-reserbase-reference-composition",
      )).toBe(davComposition);
      expect(davResponse.headers.get("x-reserbase-composition")).toBeNull();
      expect(healthResponse.headers.get("x-reserbase-composition")).toBeNull();

      expect(pageResponse.status).toBe(200);
      await expect(pageResponse.text()).resolves.toContain(
        "Reserbase reference host",
      );
    } finally {
      await stopProductionServer(production.child, production.exited);
      expect(
        production.child.exitCode !== null
          || production.child.signalCode !== null,
      ).toBe(true);
    }
  }, 45_000);
});
