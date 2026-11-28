import {
  createBookingLifecyclePolicySnapshot,
  requireOrganizationContext,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import { createDatabaseFixture, type DatabaseFixture } from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmPublicBookingQueryRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import { createPublicAuthorizationService } from "../src/authorization/authorization-service.js";
import { createMemoryRateLimitStore } from "../src/http/rate-limit.js";
import { createRestRouter } from "../src/http/rest-router.js";
import { bindAuthorizedCoreOperation } from "../src/operations/bind-authorized-core-operation.js";
import { createBookingQueryService } from "../src/operations/booking-query-service.js";
import { createPublicMountPaths } from "../src/public-mount-paths.js";

const targets = [
  { dialect: "postgres", namespace: "postgres-schema" },
  { dialect: "mysql", namespace: "mysql-database" },
  { dialect: "mysql", namespace: "mysql-prefix" },
  { dialect: "sqlite", namespace: "sqlite-prefix" },
] as const;
const enabledDialects = new Set(
  (process.env.RESERBASE_BOOKING_LIST_DIALECTS ?? "sqlite").split(",").map((dialect) => dialect.trim()),
);
const enabledTargets = targets.filter(({ dialect }) => enabledDialects.has(dialect));

const organizationId = "booking-list-main";
const anotherOrganizationId = "booking-list-other";
const applicants = [
  { principalId: "customer", role: "CUSTOMER", scopes: [], permissionId: "reserbase.booking.read" },
  { principalId: "manager", role: "MANAGER", scopes: ["managed-root"], permissionId: "reserbase.booking.manage" },
  { principalId: "employee", role: "EMPLOYEE", scopes: ["employee-scope"], permissionId: "reserbase.booking.manage" },
  { principalId: "admin", role: "ORG_ADMIN", scopes: [], permissionId: "reserbase.booking.manage" },
] as const;

function namespaceFor(target: typeof targets[number], fixture: DatabaseFixture) {
  if (target.namespace === "postgres-schema") {
    return createDatabaseNamespace({ dialect: "postgres", schema: "booking_list" });
  }
  if (target.namespace === "mysql-database") {
    return createDatabaseNamespace({ dialect: "mysql", database: fixture.namespaceDatabaseName });
  }
  return createDatabaseNamespace({ dialect: target.dialect, tablePrefix: "booking_list_" });
}

function requestContext(
  tenant: string,
  principalId: string,
  permissionId?: string,
): ReserbaseRequestContext {
  return {
    organizationId: tenant,
    principal: { kind: "principal", principalId },
    requestId: "booking-list-matrix",
    permissions: permissionId === undefined ? [] : [{ permissionId }],
    locale: "en",
    timeZone: "UTC",
  };
}

async function seed(dataSource: DataSource) {
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await dataSource.getRepository("ReserbasePrincipal").insert(
    ["customer-other", ...applicants.map(({ principalId }) => principalId)]
      .map((principalId) => ({ principalId, kind: "principal" })),
  );
  for (const tenant of [organizationId, anotherOrganizationId]) {
    const context = requireOrganizationContext(requestContext(tenant, "admin"));
    await tenancy.systemOrganizations.insert({
      organizationId: tenant, displayName: tenant, state: "ACTIVE",
    });
    const scopes = [
      { scopeNodeId: "managed-root", parentScopeNodeId: null },
      { scopeNodeId: "inside", parentScopeNodeId: "managed-root" },
      { scopeNodeId: "outside", parentScopeNodeId: null },
      { scopeNodeId: "employee-scope", parentScopeNodeId: "outside" },
    ] as const;
    for (const scope of scopes) {
      await tenancy.scopeHierarchy.createScope(context, {
        ...scope, displayName: scope.scopeNodeId, kind: "REGION", state: "ACTIVE",
      });
    }
    for (const applicant of applicants) {
      await tenancy.memberships.insert(context, {
        membershipId: applicant.principalId,
        principalId: applicant.principalId,
        roles: [applicant.role],
        assignedScopeNodeIds: applicant.scopes,
        permissionIds: [applicant.permissionId],
        state: "ACTIVE",
      });
    }
    await tenancy.services.insert(context, { serviceId: "service", displayName: "Service", state: "ACTIVE" });
    for (const scopeNodeId of ["inside", "outside"]) {
      await tenancy.serviceOfferings.insert(context, {
        serviceOfferingId: scopeNodeId, serviceId: "service", scopeNodeId,
        displayName: scopeNodeId, inventoryMode: "ON_DEMAND", ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION", priceDefinition: null, state: "ACTIVE",
      });
    }
    for (const resourceId of ["owned", "assigned", "unrelated"]) {
      await tenancy.resources.insert(context, {
        resourceId, displayName: resourceId, primaryScopeNodeId: "outside",
        additionalScopeNodeIds: resourceId === "assigned" ? ["employee-scope"] : [],
        ownership: resourceId === "owned"
          ? { kind: "PRINCIPAL", principalId: "employee" }
          : { kind: "ORGANIZATION" },
        capacity: { state: "VALUE", value: 1 }, state: "ACTIVE",
      });
    }
  }

  const startAt = new Date("2030-01-01T10:00:00.000Z");
  const endAt = new Date("2030-01-01T11:00:00.000Z");
  const policy = createBookingLifecyclePolicySnapshot({
    approvalRequirementId: null, paymentRequirementId: null, paymentTiming: null,
    assignmentRequirementIds: [], cancellationCutoffMinutes: null,
    reschedulingCutoffMinutes: null, refundPolicy: { mode: "NONE" },
  });
  const bookings = [
    { bookingId: "00-foreign", tenant: anotherOrganizationId, scope: "inside", participant: "customer", resource: "owned" },
    { bookingId: "01-hidden", tenant: organizationId, scope: "outside", participant: "customer-other", resource: "unrelated" },
    { bookingId: "02-owned", tenant: organizationId, scope: "inside", creator: "customer", resource: "owned" },
    { bookingId: "03-managed", tenant: organizationId, scope: "inside", participant: "customer-other", resource: "unrelated" },
    { bookingId: "04-participant", tenant: organizationId, scope: "outside", participant: "customer", resource: "assigned" },
    { bookingId: "03-managed", tenant: anotherOrganizationId, scope: "inside", participant: "customer", resource: "owned" },
    { bookingId: "05-unassigned", tenant: organizationId, scope: "outside" },
  ];
  for (const entry of bookings) {
    await dataSource.getRepository("ReserbaseBooking").insert({
      organizationId: entry.tenant, bookingId: entry.bookingId, serviceOfferingId: entry.scope,
      scopeNodeId: entry.scope, createdByPrincipalId: entry.creator ?? "customer-other",
      startAt, endAt, timeZone: "UTC", partySize: 1, status: "CONFIRMED",
      participantIds: JSON.stringify(entry.participant === undefined ? [] : [entry.participant]),
      policySnapshot: JSON.stringify(policy), priceSnapshot: "null", unmetRequirements: "[]",
      externalIdentifiers: "{}", metadata: "{}", createdAt: startAt, updatedAt: startAt,
    });
    if (entry.resource === undefined) continue;
    await dataSource.getRepository("ReserbaseBookingAllocation").insert({
      organizationId: entry.tenant, bookingAllocationId: entry.bookingId, bookingId: entry.bookingId,
      targetKind: "RESOURCE", targetId: entry.resource, quantity: 1,
      allocationStartAt: startAt, allocationEndAt: endAt, timeZone: "UTC",
    });
  }
}

describe("booking list database visibility matrix", () => {
  test.each(enabledTargets)("filters ordered cursor pages on $namespace", async (target) => {
    const fixture = await createDatabaseFixture(target.dialect);
    let dataSource: DataSource | undefined;
    try {
      const configuration = createReserbaseDataSourceConfiguration(namespaceFor(target, fixture));
      dataSource = fixture.createDataSource(configuration);
      await dataSource.initialize();
      await dataSource.runMigrations();
      await seed(dataSource);
      const repository = createTypeOrmPublicBookingQueryRepository(dataSource);
      const authorization = createPublicAuthorizationService({
        state: createTypeOrmPublicAuthorizationStateRepository(dataSource),
      });
      const publicMountPaths = createPublicMountPaths();
      const router = createRestRouter({
        core: {
          async resolveRequestContext(request) {
            const role = applicants.find(({ principalId }) => principalId === request.headers.get("x-test-principal"));
            if (role === undefined) throw new Error("Unknown booking list test principal.");
            return requestContext(organizationId, role.principalId, role.permissionId);
          },
        },
        operations: {
          "booking.list": bindAuthorizedCoreOperation(
            authorization, "booking.list", createBookingQueryService({ repository }).list,
          ),
        },
        publicMountPaths,
        cors: { allowedOrigins: [] },
        rateLimit: { key: () => "matrix", store: createMemoryRateLimitStore(), limit: 100, windowSeconds: 60 },
        async initializeDataSource() {},
      });
      const expected = {
        customer: ["02-owned", "04-participant"],
        manager: ["02-owned", "03-managed"],
        employee: ["02-owned", "04-participant"],
        admin: ["01-hidden", "02-owned", "03-managed", "04-participant", "05-unassigned"],
      };
      for (const { principalId } of applicants) {
        let cursor: string | null = null;
        const expectedIds = expected[principalId];
        for (const [index, bookingId] of expectedIds.entries()) {
          const query = new URLSearchParams({ limit: "1", ...(cursor === null ? {} : { cursor }) });
          const response = await router.handle(new Request(
            `https://example.test${publicMountPaths.apiPath}/bookings?${query}`,
            { headers: { "x-test-principal": principalId } },
          ));
          const body = await response?.json();
          expect(response?.status, JSON.stringify(body)).toBe(200);
          expect(body.items).toHaveLength(1);
          expect(body.items[0]).toMatchObject({ bookingId, organizationId });
          cursor = body.nextCursor;
          if (index + 1 === expectedIds.length) expect(cursor).toBeNull();
          else expect(cursor).toEqual(expect.any(String));
        }
      }
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 60_000);
});
