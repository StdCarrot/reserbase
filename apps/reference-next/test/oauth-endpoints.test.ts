import { afterEach, describe, expect, test } from "vitest";

import {
  destroyReferenceDataSource,
} from "../src/data-source.js";
import { referenceNextReserbase } from "../src/reserbase.js";

describe("reference OAuth endpoints", () => {
  afterEach(async () => {
    await destroyReferenceDataSource();
  });

  test("serves discovery through the shared standard Request handler", async () => {
    const handlers = referenceNextReserbase.authRouteHandlers;
    expect(handlers).toBeDefined();

    const response = await handlers!.GET(new Request(
      "http://localhost:3000/api/reserbase/auth/"
        + ".well-known/openid-configuration",
    ));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      authorization_endpoint:
        "http://localhost:3000/api/reserbase/auth/auth",
      issuer: "http://localhost:3000/api/reserbase/auth",
      jwks_uri: "http://localhost:3000/api/reserbase/auth/jwks",
      token_endpoint: "http://localhost:3000/api/reserbase/auth/token",
      userinfo_endpoint: "http://localhost:3000/api/reserbase/auth/me",
    });
  });

  test("rejects unconfigured cross-origin protocol requests", async () => {
    const response = await referenceNextReserbase.authRouteHandlers!.POST(
      new Request("http://localhost:3000/api/reserbase/auth/token", {
        method: "POST",
        headers: { origin: "https://untrusted.example.test" },
      }),
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    await expect(response.json()).resolves.toMatchObject({
      error: "access_denied",
    });
  });
});
