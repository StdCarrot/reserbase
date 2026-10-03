import { afterEach, describe, expect, test } from "vitest";

import {
  destroyReferenceDataSource,
} from "../src/data-source.js";
import {
  resolveReferenceIdentityConfiguration,
} from "../src/public-origin.js";
import { referenceNextReserbase } from "../src/reserbase.js";

describe("reference OAuth endpoints", () => {
  afterEach(async () => {
    await destroyReferenceDataSource();
  });

  test("derives every identity URL from one canonical public origin", () => {
    expect(resolveReferenceIdentityConfiguration({
      RESERBASE_AUTH_ISSUER:
        "http://127.0.0.1:43117/api/reserbase/auth",
      RESERBASE_PUBLIC_ORIGIN: "http://127.0.0.1:43117",
    })).toEqual({
      interactionBasePath: "/api/reserbase/auth/interactions",
      issuer: "http://127.0.0.1:43117/api/reserbase/auth",
      publicClientRedirectUri: "http://127.0.0.1:43117/auth/callback",
      publicOrigin: "http://127.0.0.1:43117",
      resourceAudience: "http://127.0.0.1:43117/api/reserbase/v1",
    });
  });

  test("rejects invalid public origins and explicit issuer mismatches", () => {
    expect(() => resolveReferenceIdentityConfiguration({
      RESERBASE_PUBLIC_ORIGIN: "http://example.test",
    })).toThrow(
      "REFERENCE_PUBLIC_ORIGIN_INVALID: The reference public origin is invalid.",
    );
    expect(() => resolveReferenceIdentityConfiguration({
      RESERBASE_AUTH_ISSUER: "http://127.0.0.1:43118/api/reserbase/auth",
      RESERBASE_PUBLIC_ORIGIN: "http://127.0.0.1:43117",
    })).toThrow(
      "REFERENCE_AUTH_ISSUER_MISMATCH: The reference auth issuer must match the configured public origin.",
    );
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
