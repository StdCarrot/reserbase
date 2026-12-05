import { createHmac } from "node:crypto";
import type { AuthInteractionViewData } from "@reserbase/auth";
import { describe, expect, test } from "vitest";

import { createExampleProductionHost } from "../src/production-host.js";

const origin = "http://127.0.0.1:3101";
const basePath = "/api/reserbase/auth/interactions";
const organizationId = "academy-org";
const principalId = "academy-administrator";
const initialPassword = "Academy-Initial-Password-1";
const replacementPassword = "Academy-Replacement-Password-2";
const testTimeout = 30_000;

function totp(secret: string) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = Array.from(secret, (character) => alphabet.indexOf(character).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/gu)!.map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest.at(-1)! & 15;
  const value = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(value).padStart(6, "0");
}

async function fixture(requireMfa = false) {
  const host = createExampleProductionHost({
    scenario: "academy",
    env: {
      RESERBASE_DATABASE_NAMESPACE: "identity_controls_",
      RESERBASE_MFA_REQUIRED_ORGANIZATIONS: requireMfa ? organizationId : undefined,
      RESERBASE_PUBLIC_ORIGIN: origin,
    },
    renderer: { render: (view) => Response.json(view) },
  });
  await host.migrateDataSource();
  await host.authAdapter.identity.createUser({ principalId });
  await host.authAdapter.identity.setPassword({ principalId, password: initialPassword });
  await host.dataSource.getRepository("ReserbaseOrganization").insert({
    displayName: "Academy", organizationId, state: "ACTIVE",
  });
  await host.dataSource.getRepository("ReserbaseMembership").insert({
    membershipId: "academy-membership", organizationId, principalId,
    permissionIds: ["reserbase.organization.read"], roles: ["ORG_ADMIN"], state: "ACTIVE",
  });

  const cookies = new Map<string, string>();
  function cookieHeader() {
    return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
  async function interact(path: string, fields?: Record<string, string>) {
    const headers = { cookie: cookieHeader(), origin };
    const handlers = host.next.authRouteHandlers!;
    const url = `${origin}${basePath}/${path}`;
    const response = fields === undefined
      ? await handlers.GET(new Request(url, { headers }))
      : await handlers.POST(new Request(url, {
        body: new URLSearchParams({ csrfToken: cookies.get("__Host-reserbase_csrf")!, ...fields }),
        headers, method: "POST",
      }));
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";", 1)[0]!;
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (value === "") cookies.delete(name);
      else cookies.set(name, value);
    }
    return response;
  }
  async function signIn(verificationCode?: string, selectOrganization = true) {
    await interact("sign-in");
    return interact("sign-in", {
      password: initialPassword, principalId,
      ...(selectOrganization ? { organizationId } : {}),
      ...(verificationCode === undefined ? {} : { verificationCode }),
    });
  }
  return {
    host, interact, signIn, cookieHeader,
    sessionToken: () => cookies.get("__Host-reserbase_session")!,
  };
}

describe("reference identity controls", () => {
  test("persists a bounded audit entry for a public password reset", async () => {
    const { host, signIn, interact } = await fixture();
    try {
      expect((await signIn()).status).toBe(303);
      await interact("password-reset");
      expect((await interact("password-reset", { password: replacementPassword })).status).toBe(303);
      const rows = await host.dataSource.getRepository("ReserbaseSystemAuditEntry")
        .findBy({ action: "auth.password.reset" });
      expect(rows).toEqual([expect.objectContaining({
        actorPrincipalId: principalId,
        requestId: expect.stringMatching(/^[a-f0-9-]{36}$/u),
        targetId: principalId,
        targetType: "principal",
        timestamp: expect.any(Date),
      })]);
      expect(JSON.parse(rows[0]!.changeSummary)).toEqual({ credentialId: expect.stringMatching(/^[a-f0-9-]{36}$/u) });
    } finally {
      await host.dataSource.destroy();
    }
  }, testTimeout);

  test("keeps the password and session intact when its audit cannot be written", async () => {
    const { host, signIn, interact } = await fixture();
    try {
      expect((await signIn()).status).toBe(303);
      const auditTable = host.dataSource.getMetadata("ReserbaseSystemAuditEntry").tableName;
      await host.dataSource.query(`CREATE TRIGGER reject_password_audit BEFORE INSERT ON "${auditTable}"
        WHEN NEW.action = 'auth.password.reset' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
      await interact("password-reset");
      const failed = await interact("password-reset", { password: replacementPassword });
      expect(await failed.json()).toMatchObject({ errorCode: "INTERACTION_FAILED" });
      const identity = host.authAdapter.identity;
      await expect(identity.verifyPassword({ principalId, password: initialPassword, rateLimitKey: "fixture" }))
        .resolves.toBe(true);
      await expect(identity.verifyPassword({ principalId, password: replacementPassword, rateLimitKey: "fixture" }))
        .resolves.toBe(false);
      await host.dataSource.query("DROP TRIGGER reject_password_audit");
      expect((await interact("password-reset", { password: replacementPassword })).status).toBe(303);
    } finally {
      await host.dataSource.destroy();
    }
  }, testTimeout);

  test("requires organization administrators to complete enrollment before opening an ordinary session", async () => {
    const { host, interact, signIn, cookieHeader, sessionToken } = await fixture(true);
    try {
      const organizationRequest = () => host.next.GET(new Request(`${origin}/api/reserbase/v1/organization`, {
        headers: { cookie: cookieHeader() },
      }));
      const authentication = () => host.authAdapter.resolve(new Request(origin, {
        headers: { cookie: cookieHeader() },
      }));
      const limited = await signIn();
      expect(limited.status).toBe(303);
      expect(limited.headers.get("location")).toBe(`${basePath}/totp`);
      expect(await authentication()).toMatchObject({ principal: { kind: "anonymous" } });
      expect((await organizationRequest()).ok).toBe(false);
      await expect(host.authInteractionService.resolveInteractiveSession({
        kind: "OAUTH_CONSENT", token: sessionToken(),
      })).resolves.toBeUndefined();
      const dav = await host.server.handle(new Request(`${origin}${host.publicMountPaths.caldavPath}`, {
        headers: { cookie: cookieHeader() }, method: "PROPFIND",
      }));
      expect(dav.status).toBe(401);

      await interact("totp");
      const begin = await interact("totp", { intent: "begin" });
      const { enrollment } = await begin.json() as AuthInteractionViewData;
      expect(enrollment?.challenge).toBeDefined();
      const confirmed = await interact("totp", {
        challenge: enrollment!.challenge!, code: totp(enrollment!.secret), intent: "confirm",
      });
      const { recoveryCodes } = await confirmed.json() as AuthInteractionViewData;
      expect(recoveryCodes).toHaveLength(10);
      expect(await authentication()).toMatchObject({ principal: { kind: "anonymous" } });
      expect((await organizationRequest()).ok).toBe(false);
      expect((await signIn()).status).toBe(200);
      expect((await signIn(recoveryCodes![0])).status).toBe(303);
      expect((await organizationRequest()).status).toBe(200);
      await expect(host.authInteractionService.resolveInteractiveSession({
        kind: "OAUTH_CONSENT", token: sessionToken(),
      })).resolves.toMatchObject({ principalId, organizationId, source: "PASSWORD" });

      const audit = host.dataSource.getRepository("ReserbaseSystemAuditEntry");
      const enrolled = await audit.findBy({ action: "auth.totp.enrolled" });
      expect(enrolled).toHaveLength(1);
      expect(await audit.findBy({ action: "auth.recovery.issued" })).toEqual([
        expect.objectContaining({ actorPrincipalId: principalId, requestId: enrolled[0]!.requestId }),
      ]);
      expect(await audit.findBy({ action: "auth.recovery.used" })).toHaveLength(1);
    } finally {
      await host.dataSource.destroy();
    }
  }, testTimeout);

  test("uses current administrator assignments for existing sessions and organization-free sign-in", async () => {
    const { host, signIn, cookieHeader } = await fixture(true);
    try {
      const memberships = host.dataSource.getRepository("ReserbaseMembership");
      await memberships.update({ organizationId, principalId }, { roles: ["CUSTOMER"] });
      const authentication = () => host.authAdapter.resolve(new Request(origin, {
        headers: { cookie: cookieHeader() },
      }));
      expect((await signIn()).headers.get("location")).toBe("/");
      expect(await authentication()).toMatchObject({ principal: { kind: "principal", principalId } });

      await memberships.update({ organizationId, principalId }, { roles: ["ORG_ADMIN"] });
      expect(await authentication()).toMatchObject({ principal: { kind: "anonymous" } });
      expect((await signIn(undefined, false)).headers.get("location")).toBe(`${basePath}/totp`);
    } finally {
      await host.dataSource.destroy();
    }
  }, testTimeout);
});
