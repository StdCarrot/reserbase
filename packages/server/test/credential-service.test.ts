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
    async execute(_context, input: OrganizationMutationInput) {
      return createApplicationResult({
        category: input.category,
        payload: await input.run(),
      });
    },
  };
}

describe("credential operation services", () => {
  test("derives ownership from trusted context and removes one-time API secrets before public persistence", async () => {
    const createApiCredential = vi.fn(async () => ({
      credential: {
        credentialId: "credential-1",
        organizationId: "organization-1",
        principalId: "principal-1",
        scopes: ["booking:read"],
      },
      secret: "raw-api-secret-marker",
    }));
    const services = createCredentialOperationServices({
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
      mutations: mutationSupport(),
    });

    await expect(services.apiCredential.create(context, {
      expiresAt: "2027-07-23T00:00:00.000Z",
      idempotencyKey: "create-api",
      label: "Automation",
      organizationId: "attacker-organization",
      principalId: "attacker-principal",
      scopes: ["booking:read"],
      subjectKind: "USER",
    })).resolves.toEqual({
      category: "CREATED",
      payload: {
        credentialId: "credential-1",
        organizationId: "organization-1",
        principalId: "principal-1",
        scopes: ["booking:read"],
      },
    });
    expect(createApiCredential).toHaveBeenCalledWith({
      expiresAt: new Date("2027-07-23T00:00:00.000Z"),
      label: "Automation",
      organizationId: "organization-1",
      principalId: "principal-1",
      scopes: ["booking:read"],
      subjectKind: "USER",
    });
    expect(JSON.stringify(createApiCredential.mock.calls))
      .not.toContain("raw-api-secret-marker");
  });

  test("strips application-password secrets and scopes list and revoke to the actor", async () => {
    const listApplicationPasswords = vi.fn(async () => [{
      applicationPasswordId: "application-password-1",
      label: "Phone",
      organizationId: "organization-1",
      principalId: "principal-1",
    }]);
    const revokeApplicationPassword = vi.fn(async () => true);
    const services = createCredentialOperationServices({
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
            credential: {
              applicationPasswordId: "application-password-1",
              label: "Phone",
            },
            secret: "raw-caldav-secret-marker",
          };
        },
        listApplicationPasswords,
        revokeApplicationPassword,
      },
      mutations: mutationSupport(),
    });

    await expect(services.applicationPassword.create(context, {
      idempotencyKey: "create-caldav",
      label: "Phone",
    })).resolves.toEqual({
      category: "CREATED",
      payload: {
        applicationPasswordId: "application-password-1",
        label: "Phone",
      },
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
  });
});
