import {
  createAdminPublicClient,
} from "@reserbase/admin";
import {
  requireOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, test } from "vitest";

import {
  renderReferenceAdministration,
  runtime,
} from "../app/admin/reserbase/[[...path]]/page.js";
import {
  destroyReferenceDataSource,
  initializeReferenceDataSource,
} from "../src/data-source.js";
import {
  referenceNextReserbase,
  referenceReserbase,
} from "../src/reserbase.js";

describe("reference administration mount", () => {
  afterAll(destroyReferenceDataSource);

  test("uses the configured Node.js administration path", async () => {
    const page = renderReferenceAdministration({
      path: [],
      session: {
        authenticated: false,
        locale: "en",
        timeZone: "UTC",
        requestId: "reference-anonymous-administration",
        capabilities: {},
      },
    });
    const html = renderToStaticMarkup(page);

    expect(runtime).toBe("nodejs");
    expect(referenceNextReserbase.publicMountPaths.administrationPath).toBe(
      "/admin/reserbase",
    );
    expect(html).toContain("Reserbase administration");
    expect(html).toContain("No administration sections are available.");
    expect(html).not.toContain("raw permissions");
  });

  test("renders and queries an authorized identity credential section through the public client", async () => {
    const dataSource = await initializeReferenceDataSource();
    const organizationId = "reference-administration-organization";
    const principalId = "reference-administration-user";
    const permissionId = "reserbase.api-credential.read";
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    await tenancy.systemOrganizations.insert({
      displayName: "Reference administration organization",
      organizationId,
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbasePrincipal").insert({
      kind: "principal",
      principalId,
    });
    await tenancy.memberships.insert(requireOrganizationContext({
      principal: { kind: "principal", principalId },
      organizationId,
      locale: "en",
      timeZone: "UTC",
      permissions: [{ permissionId }],
      requestId: "reference-administration-seed",
    } as never), {
      assignedScopeNodeIds: [],
      membershipId: "reference-administration-membership",
      permissionIds: [permissionId],
      principalId,
      roles: ["CUSTOMER"],
      state: "ACTIVE",
    });
    const session = await referenceReserbase.authAdapter.identity.issueSession({
      expiresInSeconds: 300,
      organizationId,
      permissionVersion: 0,
      principalId,
      source: "PASSWORD",
    });
    const page = renderReferenceAdministration({
      path: ["credentials"],
      session: {
        authenticated: true,
        principalId,
        organizationId,
        locale: "en",
        timeZone: "UTC",
        requestId: "reference-administration-page",
        capabilities: { apiCredentialRead: true },
      },
    });
    const html = renderToStaticMarkup(page);
    const client = createAdminPublicClient({
      apiBaseUrl: "https://example.test/api/reserbase/v1",
      organizationId,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        return referenceNextReserbase.GET(new Request(request, {
          headers: new Headers([
            ...request.headers,
            ["cookie", `reserbase_session=${session.token}`],
          ]),
        }));
      },
    });

    expect(html).toContain("API credentials");
    expect(html).toContain("Scoped API credentials and their revocation state.");
    await expect(client.query("apiCredential.list")).resolves.toEqual([]);
  });
});
