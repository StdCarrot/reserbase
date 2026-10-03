import { afterEach, describe, expect, test } from "vitest";
import { randomBytes } from "node:crypto";
import { createDefaultIdentityService } from "@reserbase/auth";

import {
  destroyReferenceDataSource,
  initializeReferenceDataSource,
} from "../src/data-source.js";
import {
  resolveReferenceIdentityConfiguration,
} from "../src/public-origin.js";
import {
  referenceNextReserbase,
  referenceServerReserbase,
} from "../src/reserbase.js";
import {
  resolveStage41BrowserFixture,
  seedStage41BrowserFixture,
  type Stage41BrowserFixture,
} from "../src/stage-4-1-browser-fixture.js";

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

  test("keeps forged browser negatives at the reference HTTP boundary", async () => {
    const origin = "http://localhost:3000";
    const path = "/api/reserbase/auth/interactions/sign-in";
    const view = await referenceServerReserbase.handle(new Request(
      `${origin}${path}`,
    ));
    const csrf = /__Host-reserbase_csrf=([^;]+)/u.exec(
      view?.headers.get("set-cookie") ?? "",
    )?.[1];
    expect(csrf).toEqual(expect.any(String));

    const submit = (requestOrigin: string, cookieToken: string, body: URLSearchParams) => (
      referenceServerReserbase.handle(new Request(`${origin}${path}`, {
        body,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: `__Host-reserbase_csrf=${cookieToken}`,
          origin: requestOrigin,
        },
        method: "POST",
      }))
    );
    const secretMarker = "reference-password-secret-marker";
    const foreign = await submit(
      "https://foreign.example.test",
      csrf!,
      new URLSearchParams({
        csrfToken: csrf!,
        password: secretMarker,
        principalId: "missing-principal",
      }),
    );
    expect(foreign?.status).toBe(403);

    const forged = await submit(
      origin,
      csrf!,
      new URLSearchParams({
        csrfToken: "forged-csrf",
        password: secretMarker,
        principalId: "missing-principal",
      }),
    );
    expect(forged?.status).toBe(403);

    const redirectMismatch = await submit(
      origin,
      csrf!,
      new URLSearchParams({
        csrfToken: csrf!,
        password: secretMarker,
        principalId: "missing-principal",
        returnTo: "https://foreign.example.test/callback",
      }),
    );
    expect(redirectMismatch?.status).toBe(400);
    expect(await redirectMismatch?.text()).not.toContain(secretMarker);

  });

  test("retries browser fixture seeding after a failed initialization", async () => {
    const dataSource = await initializeReferenceDataSource();
    const actualIdentity = createDefaultIdentityService({
      credentialProtectionKey: randomBytes(32),
      dataSource,
    });
    let recoveryAttempts = 0;
    const identity = Object.freeze({
      ...actualIdentity,
      async issueRecoveryCodes(
        input: Parameters<typeof actualIdentity.issueRecoveryCodes>[0],
      ) {
        recoveryAttempts += 1;
        if (recoveryAttempts === 1) {
          throw new Error("transient fixture failure");
        }
        return actualIdentity.issueRecoveryCodes(input);
      },
    });
    const fixture: Stage41BrowserFixture = Object.freeze({
      organizationId: "retry-browser-organization",
      password: "Retry-browser-password-1234",
      principalId: "retry-browser-principal",
      renderer: "default",
    });

    await expect(seedStage41BrowserFixture({
      dataSource,
      fixture,
      identity,
    })).rejects.toThrow("transient fixture failure");
    await expect(seedStage41BrowserFixture({
      dataSource,
      fixture,
      identity,
    })).resolves.toBeUndefined();
    expect(recoveryAttempts).toBe(2);
    await expect(actualIdentity.listUsers()).resolves.toHaveLength(1);
    await expect(actualIdentity.listSessions()).resolves.toHaveLength(2);
  });

  test("accepts only the server-owned fixture values", () => {
    expect(resolveStage41BrowserFixture({
      RESERBASE_STAGE_4_1_BROWSER_FIXTURE: "1",
      RESERBASE_STAGE_4_1_ORGANIZATION_ID: "prepared-organization",
      RESERBASE_STAGE_4_1_PASSWORD: "Prepared-password-1234",
      RESERBASE_STAGE_4_1_PRINCIPAL_ID: "prepared-principal",
      RESERBASE_STAGE_4_1_RENDERER: "default",
    })).toEqual({
      organizationId: "prepared-organization",
      password: "Prepared-password-1234",
      principalId: "prepared-principal",
      renderer: "default",
    });
  });
});
