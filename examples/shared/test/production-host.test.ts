import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createExternalIdentityService } from "@reserbase/auth";
import { createDatabaseNamespace, createReserbaseDataSourceConfiguration, createTypeOrmTenancyRepositories } from "@reserbase/typeorm";
import { requireOrganizationContext } from "@reserbase/core";
import { createNextReserbase, createSessionCookie } from "@reserbase/next";
import { createMemoryRateLimitStore, type RateLimitStore } from "@reserbase/server";
import { DataSource } from "typeorm";
import { describe, expect, test, vi } from "vitest";

import { CUSTOMER_SESSION_HEADER, CUSTOMER_SESSION_PATH } from "../src/browser-session.js";
import { createReferenceReserbase } from "../src/create-reference-reserbase.js";
import { createExampleProductionHost } from "../src/production-host.js";
import { resolveReferenceIdentityConfiguration } from "../src/public-origin.js";

describe("shared production example host", () => {
  test("admits each browser session request once before resolving its identity", async () => {
    const origin = "http://127.0.0.1:3101";
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      ...createReserbaseDataSourceConfiguration(createDatabaseNamespace({ dialect: "sqlite" })),
    });
    const initializeDataSource = vi.fn(async () => (
      dataSource.isInitialized ? dataSource : dataSource.initialize()
    ));
    let allow = false;
    const admission = vi.fn<RateLimitStore["consume"]>(async ({ limit }) => ({
      allowed: allow,
      limit,
      remaining: allow ? limit - 1 : 0,
      resetAt: new Date(Date.now() + 60_000).toISOString(),
    }));
    const rateStore = createMemoryRateLimitStore();
    const contextual = vi.fn(rateStore.consume);
    const host = createReferenceReserbase({
      browserSession: true,
      dataSource,
      initializeDataSource,
      checkReadiness: async () => ({ components: [] }),
      credentialProtectionKey: randomBytes(32),
      identityConfiguration: resolveReferenceIdentityConfiguration({ RESERBASE_PUBLIC_ORIGIN: origin }),
      rateLimit: { admission: { store: { consume: admission } }, store: { consume: contextual } },
    });
    const base = origin + host.publicMountPaths.apiPath;
    const probe = base + CUSTOMER_SESSION_PATH;
    try {
      for (const path of [probe, `${base}/organization`]) {
        const response = await host.next.GET(new Request(path, {
          headers: {
            cookie: "__Host-reserbase_session=fixture-session",
            [CUSTOMER_SESSION_HEADER]: "anonymous",
          },
        }));
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBeTruthy();
      }
      expect(admission).toHaveBeenCalledTimes(2);
      expect(contextual).not.toHaveBeenCalled();
      expect(initializeDataSource).not.toHaveBeenCalled();

      allow = true;
      await dataSource.initialize();
      await dataSource.runMigrations();
      const organizationId = "academy-admission";
      const principalId = "academy-session";
      await host.authAdapter.identity.createUser({ principalId });
      await dataSource.getRepository("ReserbaseOrganization").insert({
        organizationId, displayName: "Academy", state: "ACTIVE",
      });
      await dataSource.getRepository("ReserbaseMembership").insert({
        membershipId: "academy-admission-membership", organizationId, principalId,
        permissionIds: ["reserbase.organization.read"], roles: ["CUSTOMER"], state: "ACTIVE",
      });
      const session = await host.authAdapter.identity.issueSession({
        principalId, organizationId, permissionVersion: 0, expiresInSeconds: 600, source: "PASSWORD",
      });
      const cookie = createSessionCookie(session.token).split(";", 1)[0]!;
      const current = await host.next.GET(new Request(probe, { headers: { cookie } }));
      expect(current.status).toBe(200);
      const { generation } = await current.json();
      expect(generation).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect((await host.next.GET(new Request(`${base}/organization`, {
        headers: { cookie, [CUSTOMER_SESSION_HEADER]: generation },
      }))).status).toBe(200);
      const mismatched = await host.next.GET(new Request(`${base}/organization`, {
        headers: { cookie, [CUSTOMER_SESSION_HEADER]: "anonymous" },
      }));
      expect(mismatched.status).toBe(409);
      expect(mismatched.headers.get(CUSTOMER_SESSION_HEADER)).toBe("changed");

      const preflight = await host.next.OPTIONS(new Request(`${base}/organization`, {
        method: "OPTIONS",
        headers: { [CUSTOMER_SESSION_HEADER]: "anonymous" },
      }));
      expect(preflight.status).toBe(204);
      const missing = await host.next.GET(new Request(`${base}/missing`, {
        headers: { cookie, [CUSTOMER_SESSION_HEADER]: "anonymous" },
      }));
      expect(missing.status).toBe(404);
      const foreignOrigin = await host.next.GET(new Request(probe, {
        headers: { cookie, origin: "https://different.example.test" },
      }));
      expect(foreignOrigin.status).toBe(403);
      expect(admission).toHaveBeenCalledTimes(5);
      expect(contextual).toHaveBeenCalledTimes(3);
    } finally {
      if (dataSource.isInitialized) await dataSource.destroy();
    }
  });

  test("keeps external sign-in disabled without configured providers", async () => {
    const origin = "http://127.0.0.1:3101";
    const providerId = "fixture-provider";
    const redirectUri = `${origin}/auth/external/callback`;
    const dataSource = new DataSource({ type: "better-sqlite3", database: ":memory:" });
    const initializeDataSource = vi.fn(async () => dataSource.initialize());
    const host = createReferenceReserbase({
      checkReadiness: async () => ({ components: [] }),
      credentialProtectionKey: randomBytes(32),
      dataSource,
      identityConfiguration: resolveReferenceIdentityConfiguration({ RESERBASE_PUBLIC_ORIGIN: origin }),
      initializeDataSource,
    });
    const verifier = vi.fn(async () => ({ issuer: "https://identity.example.test", subject: "subject", nonce: "nonce" }));
    try {
      await expect(host.externalSignIn.begin({ providerId, redirectUri }))
        .rejects.toThrow("External identity transaction is invalid.");
      await expect(host.externalSignIn.complete({
        authorize: async () => ({}),
        providerId,
        redirectUri,
        state: randomBytes(32).toString("base64url"),
        verifier,
      })).rejects.toThrow("External identity transaction is invalid.");
      expect(initializeDataSource).not.toHaveBeenCalled();
      expect(verifier).not.toHaveBeenCalled();
    } finally {
      if (dataSource.isInitialized) await dataSource.destroy();
    }
  });

  test("accepts a linked external identity through the host verification boundary", async () => {
    const origin = "http://127.0.0.1:3101";
    const providerId = "fixture-provider";
    const issuer = "https://identity.example.test";
    const subject = "fixture-subject";
    const principalId = "external-principal";
    const organizationId = "external-organization";
    const credentialProtectionKey = randomBytes(32);
    let version: number | undefined = 3;
    const host = createExampleProductionHost({
      scenario: "meeting-room",
      env: {
        RESERBASE_PUBLIC_ORIGIN: origin,
        RESERBASE_CREDENTIAL_PROTECTION_KEY: credentialProtectionKey.toString("base64url"),
        RESERBASE_MFA_REQUIRED_ORGANIZATIONS: organizationId,
      },
      externalProviders: [{ id: providerId, label: "Fixture provider", href: "/auth/external/start" }],
      permissionVersion: async () => {
        if (version === undefined) throw new Error("The permission version source is unavailable.");
        return version;
      },
    });
    try {
      await host.migrateDataSource();
      await host.authAdapter.identity.createUser({ principalId });
      await host.dataSource.getRepository("ReserbaseOrganization").insert({
        displayName: "External organization",
        organizationId,
        state: "ACTIVE",
      });
      await host.dataSource.getRepository("ReserbaseMembership").insert({
        membershipId: "external-membership",
        organizationId,
        permissionIds: ["reserbase.organization.read"],
        principalId,
        roles: ["CUSTOMER"],
        state: "ACTIVE",
      });
      const externalIdentities = createExternalIdentityService({
        credentialProtectionKey,
        dataSource: host.dataSource,
      });
      const link = await externalIdentities.link({ issuer, subject, principalId });
      const signIn = await host.next.authRouteHandlers!.GET(new Request(`${origin}/api/reserbase/auth/interactions/sign-in`));
      expect(signIn.status).toBe(200);
      expect(await signIn.text()).toContain('href="/auth/external/start">Fixture provider</a>');

      const redirectUri = `${origin}/auth/external/callback`;
      const transactions = host.dataSource.getRepository("ReserbaseExternalIdentityTransaction");
      await expect(host.externalSignIn.begin({ providerId: "different-provider", redirectUri }))
        .rejects.toThrow("External identity transaction is invalid.");
      expect(await transactions.count()).toBe(0);
      const start = () => host.externalSignIn.begin({ providerId, redirectUri });
      const { state, nonce } = await start();
      const complete = (returnedNonce: string, expected: { providerId?: string; redirectUri?: string; issuer?: string } = {}) => host.externalSignIn.complete({
        async authorize(linked) {
          expect(linked.principalId).toBe(principalId);
          return { organizationId };
        },
        providerId: expected.providerId ?? providerId,
        redirectUri: expected.redirectUri ?? redirectUri,
        state,
        verifier: async () => ({ issuer: expected.issuer ?? issuer, subject, nonce: returnedNonce }),
      });
      await expect(complete(nonce, { providerId: "different-provider" })).rejects.toThrow("External identity transaction is invalid.");
      await expect(complete(nonce, { redirectUri: `${redirectUri}/different` })).rejects.toThrow("External identity transaction is invalid.");
      await expect(complete(nonce, { issuer: "https://other-identity.example.test" })).rejects.toThrow("External identity is not linked.");
      await expect(complete("wrong-nonce")).rejects.toThrow("External identity transaction is invalid.");
      expect(await transactions.find()).toEqual([expect.objectContaining({ consumedAt: null })]);
      const session = await complete(nonce);
      await expect(complete(nonce)).rejects.toThrow("External identity transaction is invalid.");
      const requestOrganization = () => host.next.GET(new Request(`${origin}/api/reserbase/v1/organization`, {
        headers: { cookie: `__Host-reserbase_session=${session.token}` },
      }));
      const authenticated = await requestOrganization();
      expect(authenticated.status).toBe(200);
      expect(await authenticated.json()).toMatchObject({ organizationId });
      version = 4;
      expect((await requestOrganization()).ok).toBe(false);

      const completeNew = async (authorize: Parameters<typeof host.externalSignIn.complete>[0]["authorize"]) => {
        const transaction = await start();
        return host.externalSignIn.complete({
          authorize,
          providerId,
          redirectUri,
          state: transaction.state,
          verifier: async () => ({ issuer, subject, nonce: transaction.nonce }),
        });
      };
      await expect(completeNew(async () => undefined)).rejects.toThrow("The external identity cannot sign in.");
      await expect(completeNew(async () => ({ organizationId: "another-organization" })))
        .rejects.toThrow("The external identity has no active membership in this organization.");
      const sessions = host.dataSource.getRepository("ReserbaseAuthSession");
      const sessionCount = await sessions.countBy({ principalId });
      version = undefined;
      await expect(completeNew(async () => ({ organizationId })))
        .rejects.toThrow("The permission version source is unavailable.");
      expect(await sessions.countBy({ principalId })).toBe(sessionCount);
      version = 3;
      await host.dataSource.getRepository("ReserbaseMembership").update({
        membershipId: "external-membership",
      }, { roles: ["ORG_ADMIN"] });
      await expect(completeNew(async () => ({ organizationId })))
        .rejects.toThrow("The account requires local multi-factor authentication.");
      expect((await requestOrganization()).ok).toBe(false);

      await externalIdentities.revoke(link.externalIdentityId);
      await expect(completeNew(async () => ({ organizationId }))).rejects.toThrow("External identity is not linked.");
    } finally {
      if (host.dataSource.isInitialized) await host.dataSource.destroy();
    }
  });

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
      for (const legacyName of ["reserbase_session", "reserbase_session "]) {
        const oldCookie = await host.next.GET(new Request(authorizationPath, {
          headers: { cookie: `${legacyName}=${session.token}` },
        }));
        expect(oldCookie.status).not.toBe(200);
      }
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
