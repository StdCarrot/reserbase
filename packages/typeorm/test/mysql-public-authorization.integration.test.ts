import { createAuditAppendInput, createOrganizationOperationScope, requireOrganizationContext } from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import { expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmAuditRepository,
  createTypeOrmPublicAuditQueryRepository,
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmPublicReservationRepositories,
  createTypeOrmPublicTenancyRepositories,
  createTypeOrmTenancyRepositories,
} from "../src/index.js";

const permissionIds = [
  "reserbase.audit.read", "reserbase.booking.manage", "reserbase.booking.read",
  "reserbase.membership.manage", "reserbase.scope.read",
];

function context(principalId: string, organizationId = "Tenant") {
  return requireOrganizationContext({
    organizationId,
    principal: { kind: "principal", principalId },
    permissions: permissionIds.map((permissionId) => ({ permissionId })),
    locale: "en",
    timeZone: "UTC",
    requestId: "legacy-mysql-identifiers",
  });
}

test("legacy MySQL identifier collation cannot extend live membership, subtree or booking page access", async () => {
  const fixture = await createDatabaseFixture("mysql");
  const namespace = createDatabaseNamespace({ dialect: "mysql", tablePrefix: "exact_access_" });
  const dataSource = fixture.createDataSource(createReserbaseDataSourceConfiguration(namespace));
  try {
    await dataSource.initialize();
    await dataSource.query(`ALTER DATABASE \`${fixture.databaseName}\` COLLATE utf8mb4_unicode_ci`);
    await dataSource.runMigrations();

    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    const queries = createTypeOrmPublicTenancyRepositories(dataSource);
    const authorization = createTypeOrmPublicAuthorizationStateRepository(dataSource);
    const { bookings, occurrences } = createTypeOrmPublicReservationRepositories(dataSource);
    const scope = createOrganizationOperationScope(context("Manager"), {
      kind: "MANAGER_SUBTREE", permissionId: "reserbase.scope.read",
    });
    const admin = context("Administrator");
    await tenancy.systemOrganizations.insert({ organizationId: "Tenant", displayName: "Tenant", state: "ACTIVE" });
    for (const principalId of ["Administrator", "Manager", "Viewer"]) {
      await dataSource.getRepository("ReserbasePrincipal").insert({ principalId, kind: "principal" });
    }
    for (const scopeNodeId of ["Café", "Outside"]) {
      await tenancy.scopeHierarchy.createScope(admin, {
        scopeNodeId, displayName: scopeNodeId, kind: "LOCATION", parentScopeNodeId: null, state: "ACTIVE",
      });
    }
    await tenancy.memberships.insert(admin, {
      membershipId: "AdministratorGrant", principalId: "Administrator", roles: ["ORG_ADMIN"],
      assignedScopeNodeIds: [], state: "ACTIVE", permissionIds,
    });
    await tenancy.memberships.insert(admin, {
      membershipId: "ManagerGrant", principalId: "Manager", roles: ["MANAGER", "EMPLOYEE"],
      assignedScopeNodeIds: ["Café"], state: "ACTIVE", permissionIds,
    });
    const viewer = { roles: ["CUSTOMER"], assignedScopeNodeIds: ["Café"], permissionIds: [] } as const;
    await tenancy.memberships.insert(admin, {
      membershipId: "ViewerGrant", principalId: "Viewer", state: "ACTIVE", ...viewer,
    });
    await tenancy.services.insert(admin, { serviceId: "Service", displayName: "Service", state: "ACTIVE" });
    await tenancy.serviceOfferings.insert(admin, {
      serviceOfferingId: "Offering", serviceId: "Service", scopeNodeId: "Café", displayName: "Offering",
      inventoryMode: "FIXED_OCCURRENCE", ownership: { kind: "ORGANIZATION" },
      visibility: "PUBLIC", priceDefinition: null, state: "ACTIVE",
    });
    for (const [occurrenceId, serviceOfferingId] of [["Session", "Offering"], ["OtherSession", "offering"]]) {
      await dataSource.getRepository("ReserbaseOccurrence").insert({
        organizationId: "Tenant", occurrenceId, serviceOfferingId, scopeNodeId: "Café",
        startAt: new Date("2026-07-22T10:00:00.000Z"), endAt: new Date("2026-07-22T11:00:00.000Z"),
        timeZone: "UTC", state: "PUBLISHED", capacityState: "UNLIMITED", capacity: null, reservedQuantity: null,
      });
    }
    for (const [resourceId, primaryScopeNodeId, ownerPrincipalId] of [
      ["Shared", "Café", null], ["Owned", "Outside", "Manager"], ["FoldedOwner", "Outside", "Manager "],
    ] as const) {
      await dataSource.getRepository("ReserbaseResource").insert({
        organizationId: "Tenant", resourceId, primaryScopeNodeId, displayName: resourceId,
        capacityState: "UNLIMITED", capacityValue: null,
        ownerKind: ownerPrincipalId === null ? "ORGANIZATION" : "PRINCIPAL",
        ownerPrincipalId, state: "ACTIVE",
      });
    }

    for (const [bookingId, scopeNodeId, createdByPrincipalId, participantIds] of [
      ["a-folded-scope", "Cafe", "Administrator", "[]"],
      ["b-folded-owner", "Outside", "Manager ", "[]"],
      ["c-folded-participant", "Outside", "Administrator", '["manager"]'],
      ["d-managed", "Café", "Administrator", "[]"],
      ["e-owned", "Outside", "Manager", "[]"],
      ["f-participant", "Outside", "Administrator", '["Manager"]'],
      ["g-managed-resource", "Café", "Administrator", "[]"],
      ["h-folded-resource", "Café", "Administrator", "[]"],
      ["i-assigned-resource", "Outside", "Administrator", "[]"],
      ["j-owned-resource", "Outside", "Administrator", "[]"],
      ["k-folded-resource-owner", "Outside", "Administrator", "[]"],
    ] as const) {
      const now = new Date("2026-07-21T00:00:00.000Z");
      await dataSource.getRepository("ReserbaseBooking").insert({
        organizationId: "Tenant", bookingId, serviceOfferingId: "Offering", scopeNodeId, createdByPrincipalId,
        startAt: new Date("2026-07-22T10:00:00.000Z"), endAt: new Date("2026-07-22T11:00:00.000Z"),
        timeZone: "UTC", partySize: 1, participantIds, status: "CONFIRMED",
        policySnapshot: JSON.stringify({
          approvalRequirementId: null, paymentRequirementId: null, paymentTiming: null,
          assignmentRequirementIds: [], cancellationCutoffMinutes: null, reschedulingCutoffMinutes: null,
        }),
        priceSnapshot: "{}", unmetRequirements: "[]", externalIdentifiers: "{}", metadata: "{}",
        createdAt: now, updatedAt: now,
      });
    }
    for (const [bookingId, targetId] of [
      ["g-managed-resource", "Shared"], ["h-folded-resource", "shared"], ["i-assigned-resource", "Shared"],
      ["j-owned-resource", "Owned"], ["k-folded-resource-owner", "FoldedOwner"],
    ] as const) {
      await dataSource.getRepository("ReserbaseBookingAllocation").insert({
        organizationId: "Tenant", bookingId, bookingAllocationId: bookingId, targetKind: "RESOURCE", targetId,
        quantity: 1, allocationStartAt: new Date("2026-07-22T10:00:00.000Z"),
        allocationEndAt: new Date("2026-07-22T11:00:00.000Z"), timeZone: "UTC",
      });
    }
    const paymentTime = new Date("2026-07-21T00:00:00.000Z");
    for (const [paymentIntentId, bookingId] of [["Payment", "d-managed"], ["Unresolved", "E-owned"]]) {
      await dataSource.getRepository("ReserbasePaymentIntent").insert({
        organizationId: "Tenant", paymentIntentId, bookingId, amountMinor: 100, currency: "USD",
        paymentRequirementId: "requirement", refundPolicy: "FULL_ONLY", state: "DISPATCH_PENDING",
        providerReference: null, lastProviderSequence: 0, lastProviderEventId: null,
        createdAt: paymentTime, updatedAt: paymentTime, capturedAt: null, cancelledAt: null, failedAt: null,
      });
    }
    await dataSource.getRepository("ReserbaseRefundIntent").insert({
      organizationId: "Tenant", refundIntentId: "Refund", paymentIntentId: "Payment", bookingId: "d-managed",
      amountMinor: 100, currency: "USD", mode: "FULL", state: "DISPATCH_PENDING",
      providerReference: null, lastProviderSequence: 0, lastProviderEventId: null,
      createdAt: paymentTime, updatedAt: paymentTime, succeededAt: null, failedAt: null,
    });
    const listScopes = async () => (await queries.scopes.list(scope, { cursor: null, limit: 20 }))
      .items.map(({ scopeNodeId }) => scopeNodeId);
    const listBookings = async () => (await bookings.list(scope, { cursor: null, limit: 20 }, { own: true, managed: true }))
      .items.map(({ bookingId }) => bookingId);

    await expect(authorization.findMembership(scope, "Manager")).resolves.toMatchObject({ membershipId: "ManagerGrant" });
    await expect(authorization.findMembership(scope, "Mánager")).resolves.toBeNull();
    await expect(authorization.isCatalogTargetOwnedBy(scope, "Manager", { kind: "RESOURCE", targetId: "Owned" })).resolves.toBe(true);
    await expect(authorization.isCatalogTargetOwnedBy(scope, "Manager", { kind: "RESOURCE", targetId: "owned" })).resolves.toBe(false);
    await expect(authorization.isCatalogTargetOwnedBy(scope, "Manager", { kind: "RESOURCE", targetId: "FoldedOwner" })).resolves.toBe(false);
    await expect(authorization.hasActiveOrganization(createOrganizationOperationScope(context("Manager", "tenant"))))
      .resolves.toBe(false);
    await expect(listScopes()).resolves.toEqual(["Café"]);
    await expect(listBookings()).resolves.toEqual([
      "d-managed", "e-owned", "f-participant", "g-managed-resource", "i-assigned-resource", "j-owned-resource",
    ]);
    const managedAdminBookings = await bookings.list(createOrganizationOperationScope(admin), { cursor: null, limit: 20 }, {
      own: false, managed: true,
    });
    expect(managedAdminBookings.items.map(({ bookingId }) => bookingId)).toEqual([
      "b-folded-owner", "c-folded-participant", "d-managed", "e-owned", "f-participant", "g-managed-resource",
      "i-assigned-resource", "j-owned-resource", "k-folded-resource-owner",
    ]);
    const audienceScope = createOrganizationOperationScope(context("Manager"), {
      kind: "OFFERING_AUDIENCE", serviceOfferingId: "Offering",
    });
    await expect(occurrences.list(audienceScope, { cursor: null, limit: 20 })).resolves.toMatchObject({
      items: [{ occurrenceId: "Session" }],
    });
    await expect(authorization.findOccurrenceScope!(scope, "Session")).resolves.toBe("Café");
    await expect(authorization.findOccurrenceScope!(scope, "session")).resolves.toBeNull();
    await expect(occurrences.findById(audienceScope, "session")).resolves.toBeNull();
    await expect(authorization.findPaymentBookingId!(scope, "Payment")).resolves.toBe("d-managed");
    await expect(authorization.findPaymentBookingId!(scope, "payment")).resolves.toBeNull();
    await expect(authorization.findPaymentBookingId!(scope, "Unresolved")).resolves.toBeNull();
    await expect(authorization.findRecordScopeIds!(scope, { kind: "PAYMENT_INTENT", id: "Unresolved" })).resolves.toBeNull();
    await expect(authorization.findRecordScopeIds!(scope, { kind: "REFUND_INTENT", id: "Refund" })).resolves.toEqual(["Café"]);
    await expect(authorization.findRecordScopeIds!(scope, { kind: "REFUND_INTENT", id: "refund" })).resolves.toBeNull();
    const auditStore = createTypeOrmAuditRepository(dataSource);
    for (const [auditEntryId, type] of [["known-type", "scope"], ["custom-type", "Scope"]]) {
      await auditStore.append(admin, createAuditAppendInput({
        auditEntryId, action: "fixture.recorded", target: { type, id: "Café" }, changeSummary: {},
      }));
    }
    const auditQueries = createTypeOrmPublicAuditQueryRepository(dataSource);
    const auditScope = createOrganizationOperationScope(context("Manager"), {
      kind: "MANAGER_SUBTREE", permissionId: "reserbase.audit.read",
    });
    await expect(auditQueries.list(auditScope, { cursor: null, limit: 1 })).resolves.toMatchObject({
      items: [{ auditEntryId: "known-type" }], nextCursor: null,
    });
    await expect(auditQueries.findById(auditScope, "custom-type")).resolves.toBeNull();
    await expect(tenancy.memberships.update(context("Manager"), "ViewerGrant", viewer, true)).resolves.toMatchObject(viewer);
    await expect(tenancy.memberships.update(context("Mánager"), "ViewerGrant", viewer, true))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(tenancy.memberships.deactivate(admin, "viewergrant", true))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(tenancy.memberships.findById(admin, "ViewerGrant")).resolves.toMatchObject({ state: "ACTIVE" });
    await expect(tenancy.memberships.update(admin, "ViewerGrant", { ...viewer, assignedScopeNodeIds: ["Cafe"] }, true))
      .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });

    await dataSource.getRepository("ReserbaseMembershipScopeAssignment")
      .update({ organizationId: "Tenant", membershipId: "ManagerGrant", scopeNodeId: "Café" }, { scopeNodeId: "Cafe" });
    await expect(listScopes()).resolves.toEqual([]);
    await expect(listBookings()).resolves.toEqual(["e-owned", "f-participant", "j-owned-resource"]);
    await expect(tenancy.memberships.update(context("Manager"), "ViewerGrant", viewer, true))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });

    await dataSource.getRepository("ReserbaseMembership")
      .update({ organizationId: "Tenant", membershipId: "ManagerGrant" }, { principalId: "MANAGER" });
    await expect(authorization.findMembership(scope, "Manager")).resolves.toBeNull();
    await expect(authorization.findMembership(scope, "MANAGER")).resolves.toBeNull();
    await expect(listBookings()).resolves.toEqual([]);
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
    await fixture.dispose();
  }
}, 120_000);
