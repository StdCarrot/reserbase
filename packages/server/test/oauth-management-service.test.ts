import {
  createApplicationResult,
  createPublicCursorQuery,
  createSystemOperationScope,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import {
  createOAuthManagementOperationServices,
} from "../src/index.js";

const scope = createSystemOperationScope({
  principal: { kind: "principal", principalId: "system-admin" },
  requestId: "oauth-management-request",
});

describe("OAuth management operation services", () => {
  test("binds OAuth clients, signing keys, and external identities to system mutations", async () => {
    const oauthClients = {
      list: vi.fn(async () => ({
        items: [{ clientId: "public-client" }],
        nextCursor: null,
      })),
      register: vi.fn(async () => ({
        clientId: "created-client",
        clientType: "CONFIDENTIAL",
        redirectUris: Object.freeze(["https://client.example/callback"]),
        grantTypes: Object.freeze(["client_credentials"]),
        scopes: Object.freeze(["api:read"]),
        clientSecret: "raw-oauth-client-secret",
      })),
      revoke: vi.fn(async () => true),
    };
    const signingKeys = {
      list: vi.fn(async () => ({
        items: [{ keyId: "key-active" }],
        nextCursor: null,
      })),
      rotate: vi.fn(async () => ({ keyId: "key-created" })),
      revoke: vi.fn(async () => true),
    };
    const externalIdentities = {
      list: vi.fn(async () => ({
        items: [{
          externalIdentityId: "external-identity-1",
          issuer: "https://issuer.example",
          principalId: "principal-1",
          createdAt: "2026-08-01T00:00:00.000Z",
          revokedAt: null,
        }],
        nextCursor: null,
      })),
      link: vi.fn(async () => ({
        externalIdentityId: "external-identity-created",
        issuer: "https://issuer.example",
        principalId: "principal-2",
        createdAt: "2026-08-01T00:00:00.000Z",
        revokedAt: null,
      })),
      revoke: vi.fn(async () => true),
    };
    const audit = { append: vi.fn(async () => ({ auditEntryId: "audit-1" })) };
    const mutationExecutor = {
      execute: vi.fn(async (_scope, execution) => (
        createApplicationResult(await execution.run())
      )),
    };
    const services = createOAuthManagementOperationServices({
      audit: audit as never,
      externalIdentities,
      mutationExecutor,
      oauthClients,
      signingKeys,
    });
    const query = createPublicCursorQuery({ limit: 25 });

    await expect(services.oauthClient.list(scope, query)).resolves.toMatchObject({
      category: "VALUE",
      payload: {
        items: [{ clientId: "public-client" }],
        nextCursor: null,
      },
    });
    await expect(services.oauthClient.create(scope, {
      clientId: "created-client",
      clientType: "CONFIDENTIAL",
      redirectUris: ["https://client.example/callback"],
      grantTypes: ["client_credentials"],
      scopes: ["api:read"],
    })).resolves.toEqual({
      resource: {
        clientId: "created-client",
        clientType: "CONFIDENTIAL",
        redirectUris: ["https://client.example/callback"],
        grantTypes: ["client_credentials"],
        scopes: ["api:read"],
      },
      secret: "raw-oauth-client-secret",
    });
    await services.oauthClient.revoke(scope, {
      clientId: "created-client",
      idempotencyKey: "oauth-client-revoke",
    });

    await expect(services.signingKey.list(scope, query)).resolves.toMatchObject({
      payload: {
        items: [{ keyId: "key-active" }],
        nextCursor: null,
      },
    });
    await expect(services.signingKey.rotate(scope, {
      overlapSeconds: 900,
      idempotencyKey: "signing-key-rotate",
    })).resolves.toMatchObject({
      category: "CREATED",
      payload: { keyId: "key-created" },
    });
    await services.signingKey.revoke(scope, {
      keyId: "key-created",
      idempotencyKey: "signing-key-revoke",
    });

    await expect(
      services.externalIdentity.list(scope, query),
    ).resolves.toMatchObject({
      payload: {
        items: [{ externalIdentityId: "external-identity-1" }],
        nextCursor: null,
      },
    });
    await expect(services.externalIdentity.link(scope, {
      issuer: "https://issuer.example",
      subject: "external-subject",
      principalId: "principal-2",
      idempotencyKey: "external-identity-link",
    })).resolves.toMatchObject({
      category: "CREATED",
      payload: { externalIdentityId: "external-identity-created" },
    });
    await services.externalIdentity.revoke(scope, {
      externalIdentityId: "external-identity-created",
      idempotencyKey: "external-identity-revoke",
    });

    expect(oauthClients.register).toHaveBeenCalledWith({
      clientId: "created-client",
      clientType: "CONFIDENTIAL",
      redirectUris: ["https://client.example/callback"],
      grantTypes: ["client_credentials"],
      scopes: ["api:read"],
    });
    expect(signingKeys.rotate).toHaveBeenCalledWith({ overlapSeconds: 900 });
    expect(externalIdentities.link).toHaveBeenCalledWith({
      issuer: "https://issuer.example",
      subject: "external-subject",
      principalId: "principal-2",
    });
    expect(mutationExecutor.execute).toHaveBeenCalledTimes(5);
    expect(audit.append).toHaveBeenCalledTimes(6);
    expect(JSON.stringify(mutationExecutor.execute.mock.calls))
      .not.toContain("raw-oauth-client-secret");
    expect(JSON.stringify(audit.append.mock.calls))
      .not.toContain("raw-oauth-client-secret");
  });

  test("returns null for public clients and rejects keyed issuance before mutation", async () => {
    const register = vi.fn(async (input: Readonly<{
      clientId: string;
      clientType: "PUBLIC" | "CONFIDENTIAL";
      redirectUris: readonly string[];
      grantTypes: readonly string[];
      scopes: readonly string[];
    }>) => Object.freeze({
      ...input,
      redirectUris: Object.freeze([...input.redirectUris]),
      grantTypes: Object.freeze([...input.grantTypes]),
      scopes: Object.freeze([...input.scopes]),
    }));
    const audit = { append: vi.fn(async () => ({ auditEntryId: "audit-1" })) };
    const mutationExecutor = {
      execute: vi.fn(async (_scope, execution) => (
        createApplicationResult(await execution.run())
      )),
    };
    const services = createOAuthManagementOperationServices({
      audit: audit as never,
      externalIdentities: {
        async list() { return { items: [], nextCursor: null }; },
        async link() { throw new Error("not used"); },
        async revoke() { return false; },
      },
      mutationExecutor,
      oauthClients: {
        async list() { return { items: [], nextCursor: null }; },
        register,
        async revoke() { return false; },
      },
      signingKeys: {
        async list() { return { items: [], nextCursor: null }; },
        async rotate() { throw new Error("not used"); },
        async revoke() { return false; },
      },
    });
    const command = {
      clientId: "browser-client",
      clientType: "PUBLIC" as const,
      redirectUris: ["https://client.example/callback"],
      grantTypes: ["authorization_code"],
      scopes: ["openid"],
    };

    await expect(services.oauthClient.create(scope, command)).resolves.toEqual({
      resource: {
        ...command,
        redirectUris: ["https://client.example/callback"],
        grantTypes: ["authorization_code"],
        scopes: ["openid"],
      },
      secret: null,
    });
    expect(audit.append).toHaveBeenCalledOnce();

    await expect(services.oauthClient.create(scope, {
      ...command,
      clientId: "blocked-client",
      idempotencyKey: "unsupported-key",
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_NOT_SUPPORTED" });
    expect(register).toHaveBeenCalledTimes(1);
    expect(audit.append).toHaveBeenCalledTimes(1);
    expect(mutationExecutor.execute).not.toHaveBeenCalled();
  });

  test("passes bounded pages through and rejects absent revocations without success audits", async () => {
    const query = createPublicCursorQuery({
      cursor: Buffer.from("record-one").toString("base64url"),
      limit: 2,
    });
    const oauthList = vi.fn(async () => Object.freeze({
      items: Object.freeze([{ clientId: "record-two" }]),
      nextCursor: "cmVjb3JkLXR3bw",
    }));
    const signingList = vi.fn(async () => Object.freeze({
      items: Object.freeze([{ keyId: "record-two" }]),
      nextCursor: "cmVjb3JkLXR3bw",
    }));
    const externalList = vi.fn(async () => Object.freeze({
      items: Object.freeze([{
        externalIdentityId: "record-two",
        issuer: "https://issuer.example.test",
        principalId: "principal-two",
        createdAt: "2026-08-01T00:00:00.000Z",
        revokedAt: null,
      }]),
      nextCursor: "cmVjb3JkLXR3bw",
    }));
    const audit = { append: vi.fn(async () => ({ auditEntryId: "audit-1" })) };
    const mutationExecutor = {
      execute: vi.fn(async (_scope, execution) => (
        createApplicationResult(await execution.run())
      )),
    };
    const services = createOAuthManagementOperationServices({
      audit: audit as never,
      mutationExecutor,
      oauthClients: {
        list: oauthList,
        async register() { throw new Error("not used"); },
        async revoke() { return false; },
      },
      signingKeys: {
        list: signingList,
        async rotate() { throw new Error("not used"); },
        async revoke() { return false; },
      },
      externalIdentities: {
        list: externalList,
        async link() { throw new Error("not used"); },
        async revoke() { return false; },
      },
    });

    for (const list of [
      services.oauthClient.list,
      services.signingKey.list,
      services.externalIdentity.list,
    ]) {
      await expect(list(scope, query)).resolves.toMatchObject({
        category: "VALUE",
        payload: {
          items: [expect.any(Object)],
          nextCursor: "cmVjb3JkLXR3bw",
        },
      });
    }
    expect(oauthList).toHaveBeenCalledWith(query);
    expect(signingList).toHaveBeenCalledWith(query);
    expect(externalList).toHaveBeenCalledWith(query);

    await expect(services.oauthClient.revoke(scope, {
      clientId: "missing-client",
    })).rejects.toMatchObject({ code: "SYSTEM_RECORD_NOT_FOUND" });
    await expect(services.signingKey.revoke(scope, {
      keyId: "missing-key",
    })).rejects.toMatchObject({ code: "SYSTEM_RECORD_NOT_FOUND" });
    await expect(services.externalIdentity.revoke(scope, {
      externalIdentityId: "missing-external",
    })).rejects.toMatchObject({ code: "SYSTEM_RECORD_NOT_FOUND" });
    expect(audit.append).not.toHaveBeenCalled();
  });
});
