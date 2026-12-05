import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createReserbaseDataSourceConfiguration, createTypeOrmTenancyRepositories } from "@reserbase/typeorm";
import { requireOrganizationContext } from "@reserbase/core";
import { createNextReserbase, createSessionCookie } from "@reserbase/next";
import { describe, expect, test } from "vitest";

import { createExampleProductionHost } from "../src/production-host.js";

describe("shared production example host", () => {
  test("uses a real persisted session and keeps migrations out of runtime access", async () => {
    const origin = "http://127.0.0.1:3101";
    const probeToken = randomBytes(32).toString("base64url");
    const host = createExampleProductionHost({
      scenario: "academy",
      env: {
        RESERBASE_PUBLIC_ORIGIN: origin,
        RESERBASE_OPERATIONAL_PROBE_TOKEN: probeToken,
        RESERBASE_DATABASE_NAMESPACE: "shared_host_",
      },
    });
    const organizationId = "academy-org";
    const principalId = "academy-user";
    const permissionIds = ["reserbase.organization.read", "reserbase.organization.manage"];
    const context = requireOrganizationContext({
      organizationId,
      principal: { kind: "principal", principalId },
      permissions: permissionIds.map((permissionId) => ({ permissionId })),
      requestId: "academy-seed",
      locale: "en",
      timeZone: "UTC",
    });
    const readinessUrl = origin + "/api/reserbase/health/ready";
    const readinessRequest = () => new Request(readinessUrl, {
      headers: { authorization: `Bearer ${probeToken}` },
    });
    try {
      expect((await host.next.GET(new Request(readinessUrl))).status).toBe(404);
      expect((await host.next.GET(readinessRequest())).status).toBe(503);
      expect(await host.dataSource.query(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )).toEqual([]);
      await host.migrateDataSource();
      expect((await host.next.GET(readinessRequest())).status).toBe(200);

      await host.authAdapter.identity.createUser({ principalId });
      const tenancy = createTypeOrmTenancyRepositories(host.dataSource);
      await tenancy.systemOrganizations.insert({
        organizationId, displayName: "Academy", state: "ACTIVE",
      });
      await tenancy.memberships.insert(context, {
        membershipId: "academy-membership",
        principalId,
        assignedScopeNodeIds: [],
        permissionIds,
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      });
      const session = await host.authAdapter.identity.issueSession({
        principalId, organizationId, permissionVersion: 0,
        expiresInSeconds: 600, source: "PASSWORD",
      });
      const cookie = `__Host-reserbase_session=${session.token}`;
      const authorizationPath = origin + "/api/reserbase/v1/organization";
      const authenticated = await host.next.GET(new Request(authorizationPath, {
        headers: { cookie },
      }));
      expect(authenticated.status, await authenticated.clone().text()).toBe(200);
      expect(await authenticated.json()).toMatchObject({ organizationId });
      const nextSessionCookie = createSessionCookie(session.token).split(";", 1)[0]!;
      const authenticatedViaNextCookie = await host.next.GET(new Request(authorizationPath, {
        headers: { cookie: nextSessionCookie },
      }));
      expect(authenticatedViaNextCookie.status).toBe(200);
      expect(await authenticatedViaNextCookie.json()).toMatchObject({ organizationId });

      const sessionProbe = origin + host.publicMountPaths.apiPath + "/browser-session";
      const initialProbe = await host.next.GET(new Request(sessionProbe, { headers: { cookie } }));
      expect(initialProbe.headers.get("cache-control")).toBe("no-store");
      const generation: string = (await initialProbe.json()).generation;
      expect(generation).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      const generationHeader = { "x-reserbase-example-session": generation };
      const currentBrowser = await host.next.GET(new Request(authorizationPath, {
        headers: { ...generationHeader, cookie },
      }));
      expect(currentBrowser.status).toBe(200);
      const replacement = await host.authAdapter.identity.issueSession({
        principalId, organizationId, permissionVersion: 0, expiresInSeconds: 600, source: "PASSWORD",
      });
      const replacementCookie = `__Host-reserbase_session=${replacement.token}`;
      const changed = await host.next.GET(new Request(authorizationPath, {
        headers: { ...generationHeader, cookie: replacementCookie },
      }));
      expect(changed.status).toBe(409);
      expect(await changed.json()).toMatchObject({ code: "BROWSER_SESSION_CHANGED" });
      const replacementProbe = await host.next.GET(new Request(sessionProbe, { headers: { cookie: replacementCookie } }));
      const replacementGeneration = (await replacementProbe.json()).generation;
      expect(replacementGeneration).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(replacementGeneration).not.toBe(generation);

      const password = "Academy-Session-Test-Password-1";
      await host.authAdapter.identity.setPassword({ principalId, password });
      const auth = host.next.authRouteHandlers!;
      const signInUrl = origin + "/api/reserbase/auth/interactions/sign-in";
      const form = await auth.GET(new Request(signInUrl));
      const formCookie = form.headers.getSetCookie()
        .find((value) => value.startsWith("__Host-reserbase_csrf="))!
        .split(";", 1)[0]!;
      const signIn = await auth.POST(new Request(signInUrl, {
        method: "POST",
        headers: { cookie: formCookie, origin },
        body: new URLSearchParams({
          csrfToken: formCookie.slice(formCookie.indexOf("=") + 1),
          organizationId,
          password,
          principalId,
        }),
      }));
      expect(signIn.status).toBe(303);
      const sessionCookies = signIn.headers.getSetCookie().map((value) => value.split(";", 1)[0]!);
      const proof = sessionCookies.find((value) => value.startsWith("__Host-reserbase.csrf="))!;
      const updated = await host.next.PATCH(new Request(authorizationPath, {
        method: "PATCH",
        headers: {
          cookie: sessionCookies.join("; "),
          origin,
          "x-csrf-token": proof.slice(proof.indexOf("=") + 1),
          "content-type": "application/json",
          "idempotency-key": "academy-update-organization",
        },
        body: JSON.stringify({ displayName: "Updated Academy" }),
      }));
      expect(updated.status, await updated.clone().text()).toBe(200);
      expect(await updated.json()).toMatchObject({ displayName: "Updated Academy" });

      const direct = await host.server.handle(new Request(authorizationPath, {
        method: "PATCH",
        headers: {
          cookie: sessionCookies.join("; "),
          origin,
          "content-type": "application/json",
          "idempotency-key": "academy-update-direct",
        },
        body: JSON.stringify({ displayName: "Direct Academy" }),
      }));
      expect(direct.status).toBe(403);
      expect(await direct.json()).toMatchObject({ code: "CSRF_VALIDATION_FAILED" });

      const customNext = createNextReserbase({
        server: host.server,
        requestContext: { csrfCookieName: "custom-proof", csrfHeaderName: "x-custom-proof" },
      });
      const sessionOnly = sessionCookies.find((value) => value.startsWith("__Host-reserbase_session="))!;
      const customUpdated = await customNext.PATCH(new Request(authorizationPath, {
        method: "PATCH",
        headers: {
          cookie: `${sessionOnly}; custom-proof=host-proof`,
          origin,
          "x-custom-proof": "host-proof",
          "content-type": "application/json",
          "idempotency-key": "academy-update-custom-proof",
        },
        body: JSON.stringify({ displayName: "Custom Academy" }),
      }));
      expect(customUpdated.status, await customUpdated.clone().text()).toBe(200);
      expect(await customUpdated.json()).toMatchObject({ displayName: "Custom Academy" });

      const injectedRole = await host.next.GET(new Request(authorizationPath, {
        headers: { "x-example-role": "admin", "x-organization-id": organizationId },
      }));
      expect(injectedRole.status).not.toBe(200);
      const oldCookie = await host.next.GET(new Request(authorizationPath, {
        headers: { cookie: `reserbase_session=${session.token}` },
      }));
      expect(oldCookie.status).not.toBe(200);
      const missingCsrf = await host.next.POST(new Request(origin + "/api/reserbase/v1/bookings", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      }));
      expect(missingCsrf.status).toBe(403);
      const frameworkUrl = "http://localhost:3101/api/reserbase/v1/bookings";
      async function writeWithOrigin(requestOrigin: string) {
        return host.next.POST(new Request(frameworkUrl, {
          method: "POST",
          headers: {
            cookie: `${cookie}; __Host-reserbase.csrf=csrf-token`,
            origin: requestOrigin,
            "x-csrf-token": "csrf-token",
            "content-type": "application/json",
          },
          body: "{}",
        }));
      }
      expect((await writeWithOrigin(origin)).status).toBe(400);
      expect((await writeWithOrigin("http://localhost:3101")).status).toBe(403);
    } finally {
      if (host.dataSource.isInitialized) await host.dataSource.destroy();
    }
  });

  test("rejects acceptance fixture modules on non-isolated hosts", () => {
    expect(() => createExampleProductionHost({
      scenario: "academy",
      env: {
        RESERBASE_PUBLIC_ORIGIN: "https://example.com",
        RESERBASE_DATABASE_NAMESPACE: "example_",
        RESERBASE_EXAMPLE_ACCEPTANCE: "1",
        RESERBASE_EXAMPLE_FIXTURE_MODULE: "/unavailable/setup.mjs",
      },
    })).toThrow("A fixture module requires an isolated example acceptance deployment.");
  });

  test("loads process-owned fixture hooks before opening storage", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-example-host-"));
    const modulePath = join(fixtureRoot, "fixture.mjs");
    try {
      await writeFile(modulePath, `
        export function configureDataSource(dataSource) {
          dataSource.exampleFixtureStage = dataSource.isInitialized ? "wrong" : "storage";
        }
        export function configureHost(host) {
          host.dataSource.exampleFixtureStage += host.server.jobExecution ? ":host" : ":wrong";
        }
      `);
      const host = createExampleProductionHost({
        scenario: "meeting-room",
        env: {
          RESERBASE_PUBLIC_ORIGIN: "http://127.0.0.1:3101",
          RESERBASE_DATABASE_NAMESPACE: "meeting_room_acceptance_",
          RESERBASE_EXAMPLE_ACCEPTANCE: "1",
          RESERBASE_EXAMPLE_FIXTURE_MODULE: modulePath,
        },
      });
      expect(host.dataSource).toHaveProperty("exampleFixtureStage", "storage:host");
      expect(host.dataSource.isInitialized).toBe(false);
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  test("provides one namespace to extension storage and database composition", () => {
    const namespaces: unknown[] = [];
    const host = createExampleProductionHost({
      scenario: "clinic",
      env: { RESERBASE_DATABASE_NAMESPACE: "clinic_acceptance_" },
      extensions(namespace) {
        namespaces.push(namespace);
        return {};
      },
    });
    expect(namespaces).toEqual([host.namespace]);
    expect(host.dataSource.options.migrationsTableName).toBe("clinic_acceptance__migrations");
    expect(host.dataSource.options.synchronize).toBe(false);
    expect(host.dataSource.options.migrations).toHaveLength(
      createReserbaseDataSourceConfiguration(host.namespace).migrations.length,
    );
  });
});
