import {
  createOrganizationOperationScope,
  createPublicCursorQuery,
  requireOrganizationContext,
} from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import { expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOfferingInvitationRepository,
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmPublicCatalogRepository,
  createTypeOrmTenancyRepositories,
} from "../src/index.js";

test("invite-only offering audience follows only active, same-tenant invited memberships", async () => {
  const fixture = await createDatabaseFixture("sqlite");
  const dataSource = fixture.createDataSource(createReserbaseDataSourceConfiguration(
    createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "invite_" }),
  ));
  function context(principalId: string, organizationId = "organization") {
    return requireOrganizationContext({
      principal: { kind: "principal", principalId },
      organizationId, locale: "en", timeZone: "UTC", permissions: [],
      requestId: "invitation-test",
    });
  }

  try {
    await dataSource.initialize();
    await dataSource.runMigrations();
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    const owner = context("publisher");
    for (const organizationId of ["organization", "elsewhere"]) {
      await tenancy.systemOrganizations.insert({ organizationId, displayName: organizationId, state: "ACTIVE" });
    }
    for (const principalId of ["publisher", "invitee", "outsider"]) {
      await dataSource.getRepository("ReserbasePrincipal").insert({ kind: "principal", principalId });
      await tenancy.memberships.insert(owner, {
        principalId, membershipId: principalId, roles: ["CUSTOMER"], assignedScopeNodeIds: [],
        permissionIds: principalId === "publisher" ? ["reserbase.catalog.publish"] : [],
        state: "ACTIVE",
      });
    }
    await tenancy.memberships.insert(context("invitee", "elsewhere"), {
      principalId: "invitee", membershipId: "foreign", roles: ["CUSTOMER"],
      assignedScopeNodeIds: [], permissionIds: [], state: "ACTIVE",
    });
    await tenancy.scopeHierarchy.createScope(owner, {
      scopeNodeId: "room", displayName: "Room", kind: "LOCATION", parentScopeNodeId: null, state: "ACTIVE",
    });
    await tenancy.services.insert(owner, { serviceId: "service", displayName: "Service", state: "ACTIVE" });
    await tenancy.serviceOfferings.insert(owner, {
      serviceOfferingId: "invite-only", serviceId: "service", scopeNodeId: "room",
      displayName: "Invitation", inventoryMode: "ON_DEMAND", state: "ACTIVE",
      ownership: { kind: "PRINCIPAL", principalId: "publisher" }, visibility: "INVITE_ONLY", priceDefinition: null,
    });

    const invites = createTypeOrmOfferingInvitationRepository(dataSource);
    await expect(invites.grant(context("outsider"), "invite-only", "invitee")).rejects.toMatchObject({
      code: "TENANT_RECORD_NOT_FOUND",
    });
    await expect(invites.grant(owner, "invite-only", "foreign")).rejects.toMatchObject({
      code: "TENANT_RECORD_NOT_FOUND",
    });
    await invites.grant(owner, "invite-only", "invitee");
    await invites.grant(owner, "invite-only", "invitee");

    const catalog = createTypeOrmPublicCatalogRepository(dataSource);
    const state = createTypeOrmPublicAuthorizationStateRepository(dataSource);
    for (const [principalId, visible] of [["publisher", true], ["invitee", true], ["outsider", false]] as const) {
      const scope = createOrganizationOperationScope(context(principalId));
      await expect(state.isOfferingVisible(scope, principalId, "invite-only")).resolves.toBe(visible);
      expect(await catalog.findServiceOffering(scope, "invite-only") !== null).toBe(visible);
      expect((await catalog.listServiceOfferings(scope, createPublicCursorQuery({}))).items).toHaveLength(visible ? 1 : 0);
    }
    const anonymous = createOrganizationOperationScope(requireOrganizationContext({
      principal: { kind: "anonymous" },
      organizationId: "organization", locale: "en", timeZone: "UTC", permissions: [],
      requestId: "anonymous-invitation-test",
    }));
    await expect(state.isOfferingVisible(anonymous, null, "invite-only")).resolves.toBe(false);
    await expect(catalog.findServiceOffering(anonymous, "invite-only")).resolves.toBeNull();
    await invites.revoke(owner, "invite-only", "invitee");
    await expect(catalog.findServiceOffering(
      createOrganizationOperationScope(context("invitee")), "invite-only",
    )).resolves.toBeNull();
    await invites.grant(owner, "invite-only", "invitee");
    await tenancy.memberships.deactivate(owner, "invitee");
    await expect(catalog.findServiceOffering(
      createOrganizationOperationScope(context("invitee")), "invite-only",
    )).resolves.toBeNull();
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
    await fixture.dispose();
  }
});
