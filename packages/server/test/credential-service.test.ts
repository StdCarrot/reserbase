import {
  createApplicationResult,
  requireOrganizationContext,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import {
  createCredentialOperationServices,
  type OrganizationMutationInput,
  type OrganizationMutationSupport,
} from "../src/index.js";

const context = requireOrganizationContext({
  organizationId: "organization-1",
  principal: { kind: "principal", principalId: "principal-1" },
  permissions: [],
  requestId: "credential-service-test",
} as never);

function mutationSupport(): OrganizationMutationSupport {
  return {
    execute: vi.fn(async (_context, input: OrganizationMutationInput) => {
      return createApplicationResult({
        category: input.category,
        payload: await input.run(),
      });
    }),
  };
}

describe("credential operation services", () => {
  test("returns an API credential secret once after metadata-only audit", async () => {
    const audit = { append: vi.fn(async () => ({ auditEntryId: "audit-1" })) };
    const createApiCredential = vi.fn(async () => ({
      credential: Object.freeze({
        credentialId: "credential-1",
        organizationId: "organization-1",
        principalId: "principal-1",
        scopes: Object.freeze(["booking:read"]),
      }),
      secret: "raw-api-secret-marker",
    }));
    const mutations = mutationSupport();
    const services = createCredentialOperationServices({
      audit: audit as never,
      credentials: {
        createApiCredential,
        async listApiCredentials() {
          return [{
            credentialId: "credential-1",
            organizationId: "organization-1",
            principalId: "principal-1",
          }];
        },
        async revokeApiCredential() {
          return true;
        },
        async createApplicationPassword() {
          throw new Error("not used");
        },
        async listApplicationPasswords() {
          return [];
        },
        async revokeApplicationPassword() {
          return true;
        },
      },
      mutations,
    });

    await expect(services.apiCredential.create(context, {
      expiresAt: "2027-07-23T00:00:00.000Z",
      label: "Automation",
      organizationId: "attacker-organization",
      principalId: "attacker-principal",
      scopes: ["booking:read"],
      subjectKind: "USER",
    })).resolves.toEqual({
      resource: {
        credentialId: "credential-1",
        organizationId: "organization-1",
        principalId: "principal-1",
        scopes: ["booking:read"],
      },
      secret: "raw-api-secret-marker",
    });
    expect(createApiCredential).toHaveBeenCalledWith({
      expiresAt: new Date("2027-07-23T00:00:00.000Z"),
      label: "Automation",
      organizationId: "organization-1",
      principalId: "principal-1",
      scopes: ["booking:read"],
      subjectKind: "USER",
    });
    expect(audit.append).toHaveBeenCalledOnce();
    expect(JSON.stringify(audit.append.mock.calls))
      .not.toContain("raw-api-secret-marker");
    expect(
      mutations.execute as ReturnType<typeof vi.fn>,
    ).not.toHaveBeenCalled();
  });

  test("returns an application password once and scopes list and revoke to the actor", async () => {
    const audit = { append: vi.fn(async () => ({ auditEntryId: "audit-1" })) };
    const listApplicationPasswords = vi.fn(async () => [{
      applicationPasswordId: "application-password-1",
      label: "Phone",
      organizationId: "organization-1",
      principalId: "principal-1",
    }]);
    const revokeApplicationPassword = vi.fn(async () => true);
    const services = createCredentialOperationServices({
      audit: audit as never,
      credentials: {
        async createApiCredential() {
          throw new Error("not used");
        },
        async listApiCredentials() {
          return [];
        },
        async revokeApiCredential() {
          return true;
        },
        async createApplicationPassword() {
          return {
            credential: Object.freeze({
              applicationPasswordId: "application-password-1",
              label: "Phone",
            }),
            secret: "raw-caldav-secret-marker",
          };
        },
        listApplicationPasswords,
        revokeApplicationPassword,
      },
      mutations: mutationSupport(),
    });

    await expect(services.applicationPassword.create(context, {
      label: "Phone",
    })).resolves.toEqual({
      resource: {
        applicationPasswordId: "application-password-1",
        label: "Phone",
      },
      secret: "raw-caldav-secret-marker",
    });
    await services.applicationPassword.list(context);
    await services.applicationPassword.revoke(context, {
      applicationPasswordId: "application-password-1",
      idempotencyKey: "revoke-caldav",
    });
    expect(listApplicationPasswords).toHaveBeenCalledWith({
      organizationId: "organization-1",
      principalId: "principal-1",
    });
    expect(revokeApplicationPassword).toHaveBeenCalledWith({
      applicationPasswordId: "application-password-1",
      organizationId: "organization-1",
      principalId: "principal-1",
    });
    expect(JSON.stringify(audit.append.mock.calls))
      .not.toContain("raw-caldav-secret-marker");
  });

  test.each([
    "apiCredential",
    "applicationPassword",
  ] as const)("rejects keyed %s issuance before mutation or audit", async (
    family,
  ) => {
    const audit = { append: vi.fn(async () => ({ auditEntryId: "audit-1" })) };
    const createApiCredential = vi.fn(async () => {
      throw new Error("must not create");
    });
    const createApplicationPassword = vi.fn(async () => {
      throw new Error("must not create");
    });
    const mutations = mutationSupport();
    const services = createCredentialOperationServices({
      audit: audit as never,
      credentials: {
        createApiCredential,
        async listApiCredentials() { return []; },
        async revokeApiCredential() { return true; },
        createApplicationPassword,
        async listApplicationPasswords() { return []; },
        async revokeApplicationPassword() { return true; },
      },
      mutations,
    });

    const promise = family === "apiCredential"
      ? services.apiCredential.create(context, {
          idempotencyKey: "unsupported-key",
          label: "Automation",
          scopes: ["booking:read"],
          subjectKind: "USER",
        })
      : services.applicationPassword.create(context, {
          idempotencyKey: "unsupported-key",
          label: "Phone",
        });

    await expect(promise).rejects.toMatchObject({
      code: "IDEMPOTENCY_NOT_SUPPORTED",
    });
    expect(createApiCredential).not.toHaveBeenCalled();
    expect(createApplicationPassword).not.toHaveBeenCalled();
    expect(audit.append).not.toHaveBeenCalled();
    expect(
      mutations.execute as ReturnType<typeof vi.fn>,
    ).not.toHaveBeenCalled();
  });
});
