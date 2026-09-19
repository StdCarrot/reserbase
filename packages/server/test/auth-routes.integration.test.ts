import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmRateLimitRepository,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  createAuthProtocolRoutes,
  createCredentialExchangeRoutes,
} from "../src/index.js";

describe("OAuth protocol routes", () => {
  let dataSource: DataSource;

  beforeEach(async () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({
        dialect: "sqlite",
        tablePrefix: "oauth_route_",
      }),
    );
    dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      ...configuration,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
  });

  afterEach(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  test("shares rate limits across route instances without reflecting secrets", async () => {
    const context = Object.freeze({
      principal: Object.freeze({ kind: "anonymous" as const }),
      locale: "en",
      timeZone: "UTC",
      permissions: Object.freeze([]),
      requestId: "oauth-route-request",
    });
    const createRoutes = () => createAuthProtocolRoutes({
      config: {
        issuerPath: "/api/reserbase/auth",
        async handle() {
          return Response.json({ status: "ok" });
        },
      },
      initializeDataSource: async () => {},
      rateLimit: {
        key: () => "shared-anonymous-client",
        limit: 1,
        store: createTypeOrmRateLimitRepository(dataSource),
        windowSeconds: 60,
      },
      resolveRequestContext: async () => context,
    });
    const first = createRoutes();
    const second = createRoutes();
    const credentialMarker = "raw-client-secret-marker";

    const allowed = await first.handle(new Request(
      "https://example.test/api/reserbase/auth/token",
      {
        method: "POST",
        body: credentialMarker,
      },
    ));
    const denied = await second.handle(new Request(
      "https://example.test/api/reserbase/auth/token",
      {
        method: "POST",
        body: credentialMarker,
      },
    ));

    expect(allowed?.status).toBe(200);
    expect(denied?.status).toBe(429);
    expect(await denied?.text()).not.toContain(credentialMarker);
    expect(denied?.headers.get("retry-after")).toMatch(/^[0-9]+$/u);
  });
});

describe("credential exchange routes", () => {
  let dataSource: DataSource;

  beforeEach(async () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({
        dialect: "sqlite",
        tablePrefix: "exchange_route_",
      }),
    );
    dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      ...configuration,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();
  });

  afterEach(async () => {
    if (dataSource.isInitialized) await dataSource.destroy();
  });

  test("accepts API credentials only at the exact POST route with no-store CORS and shared rate limiting", async () => {
    const context = Object.freeze({
      principal: Object.freeze({ kind: "anonymous" as const }),
      locale: "en",
      timeZone: "UTC",
      permissions: Object.freeze([]),
      requestId: "exchange-route-request",
    });
    const raw = "rb_api_123e4567-e89b-42d3-a456-426614174000."
      + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const exchange = async (input: Readonly<{
      apiCredential: string;
      organizationId: string;
    }>) => {
      if (
        input.apiCredential !== raw
        || input.organizationId !== "organization-1"
      ) {
        throw new TypeError("invalid");
      }
      return {
        accessToken: "signed.jwt.value",
        expiresIn: 900,
        scope: "booking:read",
        tokenType: "Bearer" as const,
      };
    };
    const createRoutes = () => createCredentialExchangeRoutes({
      config: {
        allowedOrigins: ["https://client.example.test"],
        path: "/api/reserbase/auth/exchange",
        exchange,
      },
      initializeDataSource: async () => {},
      rateLimit: {
        key: () => "shared-exchange-client",
        limit: 1,
        store: createTypeOrmRateLimitRepository(dataSource),
        windowSeconds: 60,
      },
      resolveRequestContext: async () => context,
    });
    const first = createRoutes();
    const second = createRoutes();
    await expect(first.handle(new Request(
      "https://example.test/api/reserbase/v1/bookings",
      {
        method: "POST",
        headers: { authorization: `Bearer ${raw}` },
      },
    ))).resolves.toBeNull();

    const allowed = await first.handle(new Request(
      "https://example.test/api/reserbase/auth/exchange",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://client.example.test",
        },
        body: JSON.stringify({
          apiCredential: raw,
          organizationId: "organization-1",
        }),
      },
    ));
    expect(allowed?.status).toBe(200);
    expect(allowed?.headers.get("cache-control")).toBe("no-store");
    expect(allowed?.headers.get("pragma")).toBe("no-cache");
    expect(allowed?.headers.get("access-control-allow-origin"))
      .toBe("https://client.example.test");
    await expect(allowed?.json()).resolves.toEqual({
      access_token: "signed.jwt.value",
      expires_in: 900,
      scope: "booking:read",
      token_type: "Bearer",
    });

    const limited = await second.handle(new Request(
      "https://example.test/api/reserbase/auth/exchange",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          apiCredential: raw,
          organizationId: "organization-1",
        }),
      },
    ));
    expect(limited?.status).toBe(429);
    expect(await limited?.text()).not.toContain(raw);
  });

  test("rejects disallowed origins, methods, and application passwords without reflecting secrets", async () => {
    const routes = createCredentialExchangeRoutes({
      config: {
        allowedOrigins: ["https://client.example.test"],
        path: "/api/reserbase/auth/exchange",
        async exchange() {
          throw new TypeError("invalid");
        },
      },
      initializeDataSource: async () => {},
      rateLimit: {
        key: () => "invalid-exchange-client",
        limit: 20,
        store: createTypeOrmRateLimitRepository(dataSource),
        windowSeconds: 60,
      },
      resolveRequestContext: async () => ({
        principal: { kind: "anonymous" },
        locale: "en",
        timeZone: "UTC",
        permissions: [],
        requestId: "invalid-exchange",
      }),
    });
    const disallowed = await routes.handle(new Request(
      "https://example.test/api/reserbase/auth/exchange",
      { method: "POST", headers: { origin: "https://evil.example.test" } },
    ));
    expect(disallowed?.status).toBe(403);

    const method = await routes.handle(new Request(
      "https://example.test/api/reserbase/auth/exchange",
      { method: "GET" },
    ));
    expect(method?.status).toBe(405);
    expect(method?.headers.get("allow")).toBe("POST, OPTIONS");

    const applicationPassword = "rb_cal_secret-marker";
    const invalid = await routes.handle(new Request(
      "https://example.test/api/reserbase/auth/exchange",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          apiCredential: applicationPassword,
          organizationId: "organization-1",
        }),
      },
    ));
    expect(invalid?.status).toBe(401);
    expect(await invalid?.text()).not.toContain(applicationPassword);
  });
});
