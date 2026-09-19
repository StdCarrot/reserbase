import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmRateLimitRepository,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  createAuthProtocolRoutes,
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
