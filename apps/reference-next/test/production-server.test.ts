import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDefaultIdentityService,
  createOAuthManagementStore,
} from "@reserbase/auth";
import { createAdminPublicClient } from "@reserbase/admin";
import { requireOrganizationContext } from "@reserbase/core";
import { createReserbaseClient } from "../../../packages/sdk/src/index.js";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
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

type ProductionClientRequestFixture = Readonly<{
  bodyFile?: string;
  bodyKey?: string;
  expected: Readonly<{
    bodyIncludes: readonly string[];
    headers: readonly Readonly<{ name: string; pattern: string }>[];
    status: number;
  }>;
  headers: Readonly<Record<string, string>>;
  id: string;
  method: string;
  path: string;
  productionReplay: boolean;
}>;

type ProductionClientProfileManifest = Readonly<{
  profiles: readonly Readonly<{
    clientName: string;
    profileId: string;
    requests: readonly ProductionClientRequestFixture[];
  }>[];
}>;

const clientProfileFixtureRoot = new URL(
  "../../../packages/caldav/test/fixtures/client-profiles/",
  import.meta.url,
);

function substituteClientProfileFixture(
  source: string,
  replacements: Readonly<Record<string, string>>,
) {
  return source.replaceAll(/\{\{([a-zA-Z]+)\}\}/gu, (_, name: string) => {
    const replacement = replacements[name];
    if (replacement === undefined) {
      throw new TypeError(`Unknown client profile placeholder: ${name}`);
    }
    return replacement;
  });
}

async function loadProductionClientProfiles() {
  return JSON.parse(await readFile(
    new URL("manifest.json", clientProfileFixtureRoot),
    "utf8",
  )) as ProductionClientProfileManifest;
}

async function loadProductionClientRequestBody(
  fixture: ProductionClientRequestFixture,
) {
  if (fixture.bodyFile === undefined || fixture.bodyKey === undefined) {
    return undefined;
  }
  const bodies = JSON.parse(await readFile(
    new URL(fixture.bodyFile, clientProfileFixtureRoot),
    "utf8",
  )) as Record<string, unknown>;
  const body = bodies[fixture.bodyKey];
  if (typeof body !== "string" || body.length === 0) {
    throw new TypeError("Client profile request body is invalid.");
  }
  return body;
}

function requireRawSecret(value: string | null, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new TypeError("One-time secret issuance is invalid.");
  }
  return value;
}

function expectNoRawSecretExposure(
  surface: unknown,
  rawSecrets: readonly string[],
): void {
  const serialized = typeof surface === "string"
    ? surface
    : JSON.stringify(surface) ?? "";
  expect(
    rawSecrets.some((secret) => serialized.includes(secret)),
    "A serialized management surface exposed a raw one-time secret.",
  ).toBe(false);
}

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
  const reservation = createNetServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const address = reservation.address();
  await new Promise<void>((resolve, reject) => reservation.close((error) => (
    error === undefined ? resolve() : reject(error)
  )));
  if (address === null || typeof address === "string") {
    throw new TypeError("Production server port reservation failed.");
  }
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(
    "pnpm",
    ["start", "--hostname", "127.0.0.1", "--port", String(address.port)],
    {
      cwd: new URL("..", import.meta.url),
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        ...environment,
        NEXT_TELEMETRY_DISABLED: "1",
        RESERBASE_PUBLIC_ORIGIN: origin,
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
    const listeningOrigin = await waitForOrigin(child, exited, output);
    if (listeningOrigin !== origin) {
      throw new Error("Next.js listening origin did not match its reservation.");
    }
    const readiness = await fetch(`${origin}/api/reserbase/health`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!readiness.ok) {
      await readiness.body?.cancel();
      throw new Error(
        `Reference readiness returned HTTP ${readiness.status}.\n${output.value}`,
      );
    }
    await readiness.body?.cancel();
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
    const permissionIds = Object.freeze([
      "reserbase.api-credential.manage",
      "reserbase.api-credential.read",
      "reserbase.application-password.manage",
      "reserbase.application-password.read",
      "reserbase.audit.read",
      "reserbase.booking.create",
      "reserbase.oauth-client.manage",
      "reserbase.oauth-client.read",
      "reserbase.organization.read",
    ]);
    const context = requireOrganizationContext(Object.freeze({
      locale: "en",
      organizationId,
      permissions: Object.freeze(permissionIds.map((permissionId) => (
        Object.freeze({ permissionId })
      ))),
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
    await dataSource.getRepository("ReserbasePrincipalSystemRole").insert({
      principalId,
      role: "SYSTEM_ADMIN",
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
      permissionIds,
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
    const oauthManagement = createOAuthManagementStore({
      credentialProtectionKey,
      dataSource,
    });
    await oauthManagement.signingKeys.rotate({ overlapSeconds: 15 * 60 });
    const identity = createDefaultIdentityService({
      credentialProtectionKey,
      dataSource,
    });
    const session = await identity.issueSession({
      expiresInSeconds: 300,
      organizationId,
      permissionVersion: 0,
      principalId,
      source: "PASSWORD",
    });
    return Object.freeze({
      organizationId,
      principalId,
      sessionToken: session.token,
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
  test("derives discovery, PKCE, audience, and redirect from its assigned origin", async () => {
    const production = await startProductionServer();
    const issuer = `${production.origin}/api/reserbase/auth`;
    const audience = `${production.origin}/api/reserbase/v1`;
    const redirectUri = `${production.origin}/auth/callback`;

    try {
      const discoveryResponse = await fetch(
        `${issuer}/.well-known/openid-configuration`,
        { signal: AbortSignal.timeout(10_000) },
      );
      const discoveryBody = await discoveryResponse.text();
      expect(
        discoveryResponse.status,
        `${discoveryBody}\n${production.output.value}`,
      ).toBe(200);
      expect(JSON.parse(discoveryBody)).toMatchObject({
        authorization_endpoint: `${issuer}/auth`,
        issuer,
        jwks_uri: `${issuer}/jwks`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/me`,
      });

      const authorization = new URL(`${issuer}/auth`);
      authorization.searchParams.set(
        "client_id",
        "reserbase-reference-public",
      );
      authorization.searchParams.set("code_challenge", "A".repeat(43));
      authorization.searchParams.set("code_challenge_method", "S256");
      authorization.searchParams.set("redirect_uri", redirectUri);
      authorization.searchParams.set("resource", audience);
      authorization.searchParams.set("response_type", "code");
      authorization.searchParams.set("scope", "openid api:read");
      const authorizationResponse = await fetch(authorization, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      expect(
        authorizationResponse.status,
        await authorizationResponse.text(),
      ).toBe(303);
      const interactionLocation = authorizationResponse.headers.get("location");
      expect(interactionLocation === null
        ? null
        : new URL(interactionLocation, issuer).href).toMatch(
        new RegExp(
          `^${issuer.replaceAll(".", "\\.")}/interactions/consent\\?interaction=`,
          "u",
        ),
      );
    } finally {
      await stopProductionServer(production.child, production.exited);
    }
  }, 45_000);

  test("fails startup when an explicit issuer disagrees with the public origin", async () => {
    const failure = await startProductionServer({
      RESERBASE_AUTH_ISSUER:
        "http://127.0.0.1:43118/api/reserbase/auth",
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(
      "Reference readiness returned HTTP 500",
    );
    expect((failure as Error).message).toContain(
      "Failed to prepare server TypeError: An error occurred while loading instrumentation hook",
    );
    expect((failure as Error).message).toContain(
      "REFERENCE_AUTH_ISSUER_MISMATCH: The reference auth issuer must match the configured public origin.",
    );
  }, 45_000);

  test("serves DAV, REST health, and the ordinary page from one embedded host", async () => {
    const production = await startProductionServer();

    try {
      const [
        davResponse,
        healthResponse,
        exchangeResponse,
        managementResponse,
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
        fetch(`${production.origin}/api/reserbase/v1/organization`, {
          headers: { accept: "application/json" },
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
      expect(managementResponse.status).toBe(400);
      await expect(managementResponse.json()).resolves.toMatchObject({
        code: "ORGANIZATION_CONTEXT_REQUIRED",
      });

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
      expect(managementResponse.headers.get(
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
      let issuedRawSecrets: readonly string[] = Object.freeze([]);
      const production = await startProductionServer({
        RESERBASE_CREDENTIAL_PROTECTION_KEY: Buffer.from(
          credentialProtectionKey,
        ).toString("base64url"),
        RESERBASE_DATABASE_PATH: databasePath,
      });
      const authenticatedFetch = async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const request = new Request(input, init);
        return fetch(new Request(request, {
          headers: new Headers([
            ...request.headers,
            ["cookie", `reserbase_session=${credentials.sessionToken}`],
          ]),
        }));
      };
      const client = createAdminPublicClient({
        apiBaseUrl: `${production.origin}/api/reserbase/v1`,
        organizationId: credentials.organizationId,
        fetch: authenticatedFetch,
      });
      await expect(client.query("organization.read")).resolves.toMatchObject({
        organizationId: credentials.organizationId,
        displayName: "Stage 4 Protocol Organization",
      });
      const sdk = createReserbaseClient({
        baseUrl: `${production.origin}/api/reserbase/v1`,
        fetch: authenticatedFetch,
      });
      const lostCredential = await sdk.apiCredentialCreate({
        organizationId: credentials.organizationId,
        body: {
          label: "Possibly orphaned response",
          scopes: ["api:read"],
          subjectKind: "USER",
        },
      });
      const lostSecretMarker = requireRawSecret(
        lostCredential.secret,
        /^rb_api_/u,
      );
      const listedAfterLostResponse = await sdk.apiCredentialList({
        organizationId: credentials.organizationId,
      }) as readonly Readonly<{
        credentialId: string;
        label: string;
      }>[];
      expectNoRawSecretExposure(listedAfterLostResponse, [lostSecretMarker]);
      const orphan = listedAfterLostResponse.find(({ label }) => (
        label === "Possibly orphaned response"
      ));
      expect(orphan).toBeDefined();
      await sdk.apiCredentialRevoke({
        organizationId: credentials.organizationId,
        path: { credentialId: orphan!.credentialId },
        idempotencyKey: "revoke-possibly-orphaned-credential",
      });
      const replacementCredential = await sdk.apiCredentialCreate({
        organizationId: credentials.organizationId,
        body: {
          label: "Usable replacement",
          scopes: ["api:read"],
          subjectKind: "USER",
        },
      });
      const replacementApiSecret = requireRawSecret(
        replacementCredential.secret,
        /^rb_api_/u,
      );
      const exchangeResponse = await fetch(
        `${production.origin}/api/reserbase/auth/exchange`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            apiCredential: replacementApiSecret,
            organizationId: credentials.organizationId,
          }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      expect(exchangeResponse.status).toBe(200);
      await expect(exchangeResponse.json()).resolves.toMatchObject({
        access_token: expect.any(String),
        token_type: "Bearer",
      });
      const applicationPassword = await sdk.applicationPasswordCreate({
        organizationId: credentials.organizationId,
        body: { label: "Stage 4 production protocol" },
      });
      const applicationPasswordSecret = requireRawSecret(
        applicationPassword.secret,
        /^rb_cal_/u,
      );
      const authorization = `Basic ${Buffer.from(
        `${credentials.organizationId}/${credentials.principalId}:${
          applicationPasswordSecret
        }`,
      ).toString("base64")}`;
      const oauthClient = await sdk.oauthClientCreate({
        body: {
          clientId: "stage-4-service-client",
          clientType: "CONFIDENTIAL",
          redirectUris: [],
          grantTypes: ["client_credentials"],
          scopes: ["api:read"],
        },
      });
      const oauthClientSecret = requireRawSecret(
        oauthClient.secret,
        /^[A-Za-z0-9_-]{43}$/u,
      );
      issuedRawSecrets = Object.freeze([
        lostSecretMarker,
        replacementApiSecret,
        applicationPasswordSecret,
        oauthClientSecret,
      ]);
      const managementSurfaces = [
        await sdk.apiCredentialList({
          organizationId: credentials.organizationId,
        }),
        await sdk.applicationPasswordList({
          organizationId: credentials.organizationId,
        }),
        await sdk.oauthClientList(),
        await sdk.auditList({
          organizationId: credentials.organizationId,
          query: { limit: 100 },
        }),
      ];
      expectNoRawSecretExposure(managementSurfaces, issuedRawSecrets);
      const errorResponse = await authenticatedFetch(
        `${production.origin}/api/reserbase/v1/credentials/api/missing-credential`,
        {
          method: "DELETE",
          headers: {
            "idempotency-key": "missing-credential-error-surface",
            "x-organization-id": credentials.organizationId,
          },
          signal: AbortSignal.timeout(10_000),
        },
      );
      expect(errorResponse.status).toBe(404);
      expectNoRawSecretExposure(
        await errorResponse.text(),
        issuedRawSecrets,
      );
      const oauthTokenResponse = await fetch(
        `${production.origin}/api/reserbase/auth/token`,
        {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(
              `${oauthClient.resource.clientId}:${oauthClientSecret}`,
            ).toString("base64")}`,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            grant_type: "client_credentials",
            resource: `${production.origin}/api/reserbase/v1`,
            scope: "api:read",
          }),
          signal: AbortSignal.timeout(5_000),
        },
      );
      const oauthTokenBody = await oauthTokenResponse.text();
      expect(oauthTokenResponse.status, oauthTokenBody).toBe(200);
      expect(JSON.parse(oauthTokenBody)).toMatchObject({
        access_token: expect.any(String),
        token_type: "Bearer",
      });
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
        const profileManifest = await loadProductionClientProfiles();
        const fixtureValues = Object.freeze({
          basePath,
          collectionHref: collectionPath,
          credential: "normalized-application-password",
          homeHref: `${basePath}/calendars/${credentials.principalId}/`,
          objectHref: objectPath,
          origin: production.origin,
          principalHref: `${basePath}/principals/${credentials.principalId}/`,
        });
        for (const profile of profileManifest.profiles) {
          for (const fixture of profile.requests.filter(
            (request) => request.productionReplay,
          )) {
            const fixtureBody = await loadProductionClientRequestBody(fixture);
            const fixtureHeaders = Object.fromEntries(Object.entries(
              fixture.headers,
            ).map(([name, value]) => [
              name,
              substituteClientProfileFixture(value, fixtureValues),
            ]));
            fixtureHeaders.authorization = authorization;
            const path = substituteClientProfileFixture(
              fixture.path,
              fixtureValues,
            );
            const response = await fetch(`${production.origin}${path}`, {
              method: fixture.method,
              headers: fixtureHeaders,
              ...(fixtureBody === undefined
                ? {}
                : {
                    body: substituteClientProfileFixture(
                      fixtureBody,
                      fixtureValues,
                    ),
                  }),
              signal: AbortSignal.timeout(10_000),
            });
            const responseBody = await response.text();
            expect(
              response.status,
              `${profile.clientName} ${fixture.id}`,
            ).toBe(fixture.expected.status);
            for (const header of fixture.expected.headers) {
              expect(
                response.headers.get(header.name),
                `${profile.clientName} ${fixture.id} ${header.name}`,
              ).toMatch(new RegExp(substituteClientProfileFixture(
                header.pattern,
                fixtureValues,
              ), "u"));
            }
            for (const text of fixture.expected.bodyIncludes) {
              expect(responseBody, `${profile.clientName} ${fixture.id}`)
                .toContain(substituteClientProfileFixture(text, fixtureValues));
            }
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
          '<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav" '
            + 'xmlns:D="DAV:"><D:prop><D:getetag/></D:prop>'
            + "</C:calendar-query>",
        ],
        [
          "calendar-multiget",
          '<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" '
            + 'xmlns:D="DAV:"><D:prop><D:getetag/></D:prop><D:href>'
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
        body: '<D:sync-collection xmlns:D="DAV:"><D:sync-token/>'
          + "<D:prop><D:getetag/></D:prop></D:sync-collection>",
        signal: AbortSignal.timeout(10_000),
      });
      const syncBody = await sync.text();
      expect(sync.status).toBe(207);
      expect(syncBody).toContain(objectPath);
      expect(syncBody).toContain("HTTP/1.1 404 Not Found");
      } finally {
        await stopProductionServer(production.child, production.exited);
        expectNoRawSecretExposure(production.output.value, issuedRawSecrets);
      }

      const inspection = stage4DataSource(databasePath);
      await inspection.initialize();
      try {
        const storedSecuritySurfaces = await Promise.all([
          inspection.getRepository("ReserbaseApiCredential").find(),
          inspection.getRepository("ReserbaseApplicationPassword").find(),
          inspection.getRepository("ReserbasePrincipalCredential").find(),
          inspection.getRepository("ReserbaseOAuthClient").find(),
          inspection.getRepository("ReserbaseAuditEntry").find(),
          inspection.getRepository("ReserbaseSystemAuditEntry").find(),
          inspection.getRepository("ReserbaseIdempotencyRecord").find(),
          inspection.getRepository("ReserbaseSystemIdempotencyRecord").find(),
        ]);
        expectNoRawSecretExposure(storedSecuritySurfaces, issuedRawSecrets);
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
