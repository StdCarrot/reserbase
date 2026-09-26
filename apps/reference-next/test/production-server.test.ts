import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createExchangeCredentialService,
  createOAuthSigningKeyService,
} from "@reserbase/auth";
import { requireOrganizationContext } from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmExchangeCredentialRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import { NextRequest, type NextFetchEvent } from "next/server.js";
import { DataSource } from "typeorm";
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

async function startProductionServer(
  environment: Readonly<Record<string, string | undefined>> = {},
) {
  const child = spawn(
    "pnpm",
    ["start", "--hostname", "127.0.0.1", "--port", "0"],
    {
      cwd: new URL("..", import.meta.url),
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        ...environment,
        NEXT_TELEMETRY_DISABLED: "1",
      },
      stdio: "pipe",
    },
  );
  const exited = observeChildExit(child);
  const output = { value: "" };
  const capture = (chunk: Buffer) => {
    output.value += chunk.toString();
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);

  try {
    const origin = await waitForOrigin(child, exited, output);
    return { child, exited, origin, output };
  } catch (error) {
    await stopProductionServer(child, exited);
    throw error;
  }
}

function stage4DataSource(databasePath: string) {
  const configuration = createReserbaseDataSourceConfiguration(
    createDatabaseNamespace({ dialect: "sqlite" }),
  );
  return new DataSource({
    type: "better-sqlite3",
    database: databasePath,
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: configuration.synchronize,
  });
}

async function seedStage4ProtocolDatabase(
  databasePath: string,
  credentialProtectionKey: Uint8Array,
) {
  const dataSource = stage4DataSource(databasePath);
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    const organizationId = "organization-stage-4";
    const principalId = "calendar-user";
    const context = requireOrganizationContext(Object.freeze({
      locale: "en",
      organizationId,
      permissions: Object.freeze([
        Object.freeze({ permissionId: "reserbase.booking.create" }),
      ]),
      principal: Object.freeze({
        kind: "principal" as const,
        principalId,
      }),
      requestId: "stage-4-production-seed",
      timeZone: "UTC",
    }));
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    await tenancy.systemOrganizations.insert({
      displayName: "Stage 4 Protocol Organization",
      organizationId,
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbasePrincipal").insert({
      kind: "principal",
      principalId,
    });
    await tenancy.scopeHierarchy.createScope(context, {
      displayName: "Calendar Location",
      kind: "LOCATION",
      parentScopeNodeId: null,
      scopeNodeId: "calendar-location",
      state: "ACTIVE",
    });
    await tenancy.memberships.insert(context, {
      assignedScopeNodeIds: [],
      membershipId: "calendar-user-membership",
      permissionIds: ["reserbase.booking.create"],
      principalId,
      roles: ["CUSTOMER"],
      state: "ACTIVE",
    });
    await tenancy.services.insert(context, {
      displayName: "Calendar Reservation",
      serviceId: "calendar-service",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(context, {
      displayName: "Calendar Offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      priceDefinition: null,
      scopeNodeId: "calendar-location",
      serviceId: "calendar-service",
      serviceOfferingId: "calendar-offering",
      state: "ACTIVE",
      visibility: "ORGANIZATION",
    });
    const signingKeys = createOAuthSigningKeyService({
      credentialProtectionKey,
      dataSource,
    });
    await signingKeys.rotate({ overlapSeconds: 15 * 60 });
    const credentials = createExchangeCredentialService({
      audience: "http://localhost:3000/api/reserbase/v1",
      credentialProtectionKey,
      issuer: "http://localhost:3000/api/reserbase/auth",
      permissionVersion: async () => 0,
      repository: createTypeOrmExchangeCredentialRepository(dataSource),
      signingKeys,
    });
    const issued = await credentials.createApplicationPassword({
      label: "Stage 4 production protocol",
      organizationId,
      principalId,
    });
    return Object.freeze({
      applicationPassword: issued.secret,
      organizationId,
      principalId,
    });
  } finally {
    await dataSource.destroy();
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
    expect(referenceServerReserbase.caldavRoutes).toBeDefined();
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
      expect(responses.filter((response) => response?.status === 401)).toHaveLength(24);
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

      expect(davResponse.status).toBe(401);
      expect(davResponse.headers.get("www-authenticate")).toContain("Basic");
      expect(davResponse.headers.get("cache-control")).toBe("no-store");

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

  test("runs authenticated CalDAV discovery and booking writes in the production host", async () => {
    const temporaryDirectory = await mkdtemp(join(
      tmpdir(),
      "reserbase-stage-4-production-",
    ));
    const databasePath = join(temporaryDirectory, "stage-4.sqlite");
    try {
      const credentialProtectionKey = Uint8Array.from(
        Buffer.alloc(32, 41),
      );
      const credentials = await seedStage4ProtocolDatabase(
        databasePath,
        credentialProtectionKey,
      );
      const production = await startProductionServer({
        RESERBASE_CREDENTIAL_PROTECTION_KEY: Buffer.from(
          credentialProtectionKey,
        ).toString("base64url"),
        RESERBASE_DATABASE_PATH: databasePath,
      });
      const authorization = `Basic ${Buffer.from(
        `${credentials.organizationId}/${credentials.principalId}:${
          credentials.applicationPassword
        }`,
      ).toString("base64")}`;
      const basePath = "/reserbase/dav";
      const collectionPath = `${basePath}/calendars/${
        credentials.principalId
      }/bookings/`;
      const objectPath = `${collectionPath}stage-4-booking.ics`;
      const calendarObject = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Reserbase Stage 4//EN",
      "BEGIN:VEVENT",
      "UID:stage-4-booking@example.test",
      "DTSTAMP:20260724T000000Z",
      "SEQUENCE:0",
      "DTSTART:20260801T090000Z",
      "DTEND:20260801T100000Z",
      "SUMMARY:Stage 4 production booking",
      "X-RESERBASE-SERVICE-OFFERING-ID:calendar-offering",
      "X-RESERBASE-PARTY-SIZE:1",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");

      try {
        const clientProfiles = [
        {
          name: "Apple Calendar",
          requests: [
            [basePath, "PROPFIND", "0", undefined],
            [`${basePath}/principals/${credentials.principalId}/`, "PROPFIND", "0", undefined],
            [`${basePath}/calendars/${credentials.principalId}/`, "PROPFIND", "1", undefined],
          ],
          userAgent: "Mac OS X/14.5 (23F79) CalendarAgent/967",
        },
        {
          name: "Thunderbird",
          requests: [
            [collectionPath, "PROPFIND", "1", undefined],
            [
              collectionPath,
              "REPORT",
              undefined,
              '<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"/>',
            ],
          ],
          userAgent: "Mozilla/5.0 Thunderbird/128.0",
        },
        {
          name: "DAVx5",
          requests: [
            [
              collectionPath,
              "REPORT",
              undefined,
              '<D:sync-collection xmlns:D="DAV:"><D:sync-token/></D:sync-collection>',
            ],
          ],
          userAgent: "DAVx5/4.4.8-ose",
        },
      ] as const;
      for (const profile of clientProfiles) {
        for (const [path, method, depth, body] of profile.requests) {
          const response = await fetch(`${production.origin}${path}`, {
            method,
            headers: {
              authorization,
              ...(depth === undefined ? {} : { depth }),
              ...(body === undefined
                ? {}
                : { "content-type": "application/xml" }),
              "user-agent": profile.userAgent,
            },
            ...(body === undefined ? {} : { body }),
            signal: AbortSignal.timeout(10_000),
          });
          expect(
            response.status,
            `${profile.name} ${method} ${path}`,
          ).toBe(207);
          expect(await response.text()).toContain("<D:multistatus");
        }
      }

      const created = await fetch(`${production.origin}${objectPath}`, {
        method: "PUT",
        headers: {
          authorization,
          "content-type": "text/calendar; charset=utf-8",
          "if-none-match": "*",
        },
        body: calendarObject,
        signal: AbortSignal.timeout(10_000),
      });
      const createdBody = await created.text();
      const createdEtag = created.headers.get("etag");
      expect(
        created.status,
        `${createdBody}\n${production.output.value}`,
      ).toBe(201);
      expect(createdEtag).toMatch(/^"[A-Za-z0-9_-]{43}"$/u);

      for (const [reportName, reportBody] of [
        [
          "calendar-query",
          '<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"/>',
        ],
        [
          "calendar-multiget",
          '<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" '
            + 'xmlns:D="DAV:"><D:href>'
            + objectPath
            + "</D:href></C:calendar-multiget>",
        ],
      ] as const) {
        const report = await fetch(`${production.origin}${collectionPath}`, {
          method: "REPORT",
          headers: {
            authorization,
            "content-type": "application/xml",
          },
          body: reportBody,
          signal: AbortSignal.timeout(10_000),
        });
        expect(report.status, reportName).toBe(207);
        expect(await report.text(), reportName).toContain(objectPath);
      }

      const stale = await fetch(`${production.origin}${objectPath}`, {
        method: "PUT",
        headers: {
          authorization,
          "content-type": "text/calendar",
          "if-match": "\"stale\"",
        },
        body: calendarObject.replace("SEQUENCE:0", "SEQUENCE:1"),
        signal: AbortSignal.timeout(10_000),
      });
      expect(stale.status).toBe(412);

      const replacement = calendarObject
        .replace("SEQUENCE:0", "SEQUENCE:1")
        .replace("DTSTART:20260801T090000Z", "DTSTART:20260801T110000Z")
        .replace("DTEND:20260801T100000Z", "DTEND:20260801T120000Z");
      const updated = await fetch(`${production.origin}${objectPath}`, {
        method: "PUT",
        headers: {
          authorization,
          "content-type": "text/calendar",
          "if-match": createdEtag!,
        },
        body: replacement,
        signal: AbortSignal.timeout(10_000),
      });
      const updatedEtag = updated.headers.get("etag");
      expect(updated.status).toBe(204);
      expect(updatedEtag).not.toBe(createdEtag);

      const read = await fetch(`${production.origin}${objectPath}`, {
        headers: { authorization },
        signal: AbortSignal.timeout(10_000),
      });
      expect(read.status).toBe(200);
      expect(await read.text()).toBe(replacement);

      const deleted = await fetch(`${production.origin}${objectPath}`, {
        method: "DELETE",
        headers: {
          authorization,
          "if-match": updatedEtag!,
        },
        signal: AbortSignal.timeout(10_000),
      });
      expect(deleted.status).toBe(204);
      expect((await fetch(`${production.origin}${objectPath}`, {
        headers: { authorization },
        signal: AbortSignal.timeout(10_000),
      })).status).toBe(404);

      const sync = await fetch(`${production.origin}${collectionPath}`, {
        method: "REPORT",
        headers: {
          authorization,
          "content-type": "application/xml",
        },
        body: '<D:sync-collection xmlns:D="DAV:"><D:sync-token/></D:sync-collection>',
        signal: AbortSignal.timeout(10_000),
      });
      const syncBody = await sync.text();
      expect(sync.status).toBe(207);
      expect(syncBody).toContain(objectPath);
      expect(syncBody).toContain("HTTP/1.1 404 Not Found");
      } finally {
        await stopProductionServer(production.child, production.exited);
      }

      const inspection = stage4DataSource(databasePath);
      await inspection.initialize();
      try {
        await expect(inspection.getRepository("ReserbaseBooking").find())
          .resolves.toEqual([
            expect.objectContaining({
              createdByPrincipalId: credentials.principalId,
              serviceOfferingId: "calendar-offering",
              startAt: new Date("2026-08-01T11:00:00.000Z"),
              status: "CANCELLED",
            }),
          ]);
        await expect(inspection.getRepository("ReserbaseCalendarObject").count())
          .resolves.toBe(0);
        await expect(inspection.getRepository("ReserbaseCalendarSyncChange").find())
          .resolves.toEqual(expect.arrayContaining([
            expect.objectContaining({
              deleted: true,
              href: objectPath,
            }),
          ]));
      } finally {
        await inspection.destroy();
      }
    } finally {
      await rm(temporaryDirectory, { force: true, recursive: true });
    }
  }, 45_000);
});
