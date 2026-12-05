import {
  createBookingLifecyclePolicySnapshot,
  createAuditAppendInput,
  createOfferingAssignmentPolicy,
  createOnDemandWaitlistTarget,
  createPolicyOwnerReference,
  createResourceRequirement,
  createWaitlistEntry,
  requireOrganizationContext,
  resolveInheritedPolicy,
  type LoadPolicyResolutionInput,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import { createDatabaseFixture, type DatabaseFixture } from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmAuditRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmPublicAuditQueryRepository,
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmPublicBookingQueryRepository,
  createTypeOrmPublicCatalogRepository,
  createTypeOrmPublicOccurrenceRepository,
  createTypeOrmPublicTenancyRepositories,
  createTypeOrmPublicWaitlistQueryRepository,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmTenancyRepositories,
  createTypeOrmWaitlistRepository,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import { createPublicAuthorizationService } from "../src/authorization/authorization-service.js";
import { createMemoryRateLimitStore, resolveRateLimitConfig } from "../src/http/rate-limit.js";
import { createRestRouter } from "../src/http/rest-router.js";
import { bindAuthorizedCoreOperation } from "../src/operations/bind-authorized-core-operation.js";
import { createBookingQueryService } from "../src/operations/booking-query-service.js";
import { createPublicMountPaths } from "../src/public-mount-paths.js";
import {
  createAuditQueryService, createCatalogService, createIdempotencyService, createMembershipService,
  createOccurrenceService, createOrganizationMutationSupport, createPublicMutationExecutor, createScopeService,
  operationResult, organizationScope,
} from "../src/index.js";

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
    for (const resourceId of ["owned", "assigned", "unrelated", "managed"]) {
      await tenancy.resources.insert(context, {
        resourceId, displayName: resourceId, primaryScopeNodeId: resourceId === "managed" ? "inside" : "outside",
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
    { bookingId: "03-managed", tenant: organizationId, scope: "inside", participant: "customer-other", resource: "managed" },
    { bookingId: "04-participant", tenant: organizationId, scope: "outside", participant: "customer", resource: "assigned" },
    { bookingId: "03-managed", tenant: anotherOrganizationId, scope: "inside", participant: "customer", resource: "owned" },
    { bookingId: "05-unassigned", tenant: organizationId, scope: "outside" },
    { bookingId: "06-unmanaged-allocation", tenant: organizationId, scope: "inside", resource: "unrelated" },
    { bookingId: "07-mixed-allocations", tenant: organizationId, scope: "inside", resource: "owned", additionalResource: "unrelated" },
    { bookingId: "08-unallocated", tenant: organizationId, scope: "inside" },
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
    for (const [index, resource] of [entry.resource, entry.additionalResource].entries()) {
      if (resource === undefined) continue;
      await dataSource.getRepository("ReserbaseBookingAllocation").insert({
        organizationId: entry.tenant, bookingAllocationId: `${entry.bookingId}-${index}`, bookingId: entry.bookingId,
        targetKind: "RESOURCE", targetId: resource, quantity: 1,
        allocationStartAt: startAt, allocationEndAt: endAt, timeZone: "UTC",
      });
    }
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
          "booking.read": bindAuthorizedCoreOperation(
            authorization, "booking.read", createBookingQueryService({ repository }).read,
          ),
        },
        publicMountPaths,
        cors: { allowedOrigins: [] },
        rateLimit: { key: () => "matrix", store: createMemoryRateLimitStore(), limit: 100, windowSeconds: 60 },
        async initializeDataSource() {},
      });
      const expected = {
        customer: ["02-owned", "04-participant"],
        manager: ["03-managed", "08-unallocated"],
        employee: ["02-owned", "04-participant"],
        admin: ["01-hidden", "02-owned", "03-managed", "04-participant", "05-unassigned",
          "06-unmanaged-allocation", "07-mixed-allocations", "08-unallocated"],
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
        for (const bookingId of expected.admin) {
          const detail = await router.handle(new Request(
            `https://example.test${publicMountPaths.apiPath}/bookings/${bookingId}`,
            { headers: { "x-test-principal": principalId } },
          ));
          expect(detail?.status, `${principalId} ${bookingId}`).toBe(expectedIds.includes(bookingId) ? 200 : 404);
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

test.each(enabledTargets)("applies persisted authority to public catalog and administration queries on $namespace", async (target) => {
  const fixture = await createDatabaseFixture(target.dialect);
  const dataSource = fixture.createDataSource(createReserbaseDataSourceConfiguration(namespaceFor(target, fixture)));
  try {
    await dataSource.initialize();
    await dataSource.runMigrations();
    await seed(dataSource);
    const state = createTypeOrmPublicAuthorizationStateRepository(dataSource);
    const authorization = createPublicAuthorizationService({ state });
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    const queries = createTypeOrmPublicTenancyRepositories(dataSource);
    const audit = createTypeOrmAuditRepository(dataSource);
    const mutationSupport = createOrganizationMutationSupport({ audit, executor: createPublicMutationExecutor({
      idempotency: createIdempotencyService({ store: createTypeOrmIdempotencyRepository(dataSource) }),
    }) });
    const scopes = createScopeService({ queries: queries.scopes, records: tenancy.scopes, hierarchy: tenancy.scopeHierarchy, mutationSupport });
    const memberships = createMembershipService({ queries: queries.memberships, mutations: tenancy.memberships, mutationSupport });
    const auditService = createAuditQueryService({ repository: createTypeOrmPublicAuditQueryRepository(dataSource) });
    const catalog = createCatalogService({ ...tenancy, queries: createTypeOrmPublicCatalogRepository(dataSource), mutationSupport });
    const occurrenceRepository = createTypeOrmPublicOccurrenceRepository(dataSource);
    const occurrences = createOccurrenceService({ repository: occurrenceRepository, mutationSupport });
    const managedWaitlist = createTypeOrmPublicWaitlistQueryRepository(dataSource);
    const waitlistRecords = createTypeOrmWaitlistRepository(dataSource);
    const admin = requireOrganizationContext(requestContext(organizationId, "admin"));
    const permissions = ["reserbase.audit.read", "reserbase.scope.read", "reserbase.scope.manage", "reserbase.waitlist.manage",
      "reserbase.occurrence.read", "reserbase.membership.read", "reserbase.membership.manage", "reserbase.catalog.read", "reserbase.catalog.manage"];
    await tenancy.memberships.update(admin, "manager", {
      roles: ["MANAGER"], permissionIds: permissions, assignedScopeNodeIds: ["managed-root"],
    });
    await tenancy.memberships.update(admin, "admin", {
      roles: ["ORG_ADMIN"], permissionIds: permissions, assignedScopeNodeIds: [],
    });
    await tenancy.memberships.update(admin, "customer", {
      roles: ["CUSTOMER"], permissionIds: [], assignedScopeNodeIds: ["inside"],
    });
    for (const [id, scopeNodeId, visibility, state] of [
      ["10-public", "inside", "PUBLIC", "ACTIVE"], ["20-invite", "outside", "INVITE_ONLY", "ACTIVE"],
      ["30-inactive", "outside", "PUBLIC", "INACTIVE"],
    ] as const) {
      await tenancy.services.insert(admin, { serviceId: id, displayName: id, state: "ACTIVE" });
      await tenancy.serviceOfferings.insert(admin, {
        serviceOfferingId: id, serviceId: id, scopeNodeId, displayName: id, inventoryMode: "FIXED_OCCURRENCE",
        ownership: { kind: "ORGANIZATION" }, visibility, priceDefinition: null, state,
      });
      if (state === "ACTIVE") await occurrenceRepository.insert(organizationScope(admin), {
        occurrenceId: id, serviceOfferingId: id, scopeNodeId, timeZone: "UTC", capacityState: "FINITE", capacity: 3,
        startInstant: "2030-01-01T10:00:00.000Z", endInstant: "2030-01-01T11:00:00.000Z",
      });
    }
    await tenancy.resourcePools.insert(admin, { resourcePoolId: "visible-pool", displayName: "Visible", resourceIds: ["managed"], state: "ACTIVE" });
    await tenancy.resourcePools.insert(admin, { resourcePoolId: "other-pool", displayName: "Other", resourceIds: ["unrelated"], state: "ACTIVE" });
    const offering = { organizationId, serviceOfferingId: "10-public" };
    await tenancy.policyAssignments.put(admin, {
      owner: createPolicyOwnerReference({ kind: "OFFERING", organizationId, ownerId: offering.serviceOfferingId }),
      policyKey: "booking-window", value: { state: "VALUE", value: 30 },
    });
    await createTypeOrmResourceRequirementRepository(dataSource).replace(admin,
      createOfferingAssignmentPolicy({ ...offering, assignmentPolicy: "ASSIGN_AT_HOLD" }),
      [createResourceRequirement({ ...offering, resourceRequirementId: "visible-pool-rule", targetKind: "RESOURCE_POOL",
        targetId: "visible-pool", resourceCount: 1, capacityUnitsPerResource: 1, customerSelectionAllowed: true,
        deferredPoolCapacity: 1, eligibleResourceIds: ["managed"] })]);
    for (const [id, scopeNodeId] of [["01-other", "outside"], ["02-visible", "inside"]] as const) {
      await audit.append(admin, createAuditAppendInput({ auditEntryId: id, target: { type: "scope", id: scopeNodeId },
        action: "scope.updated", changeSummary: {} }));
      await waitlistRecords.insert(admin, createWaitlistEntry({
        organizationId, waitlistEntryId: id, createdByPrincipalId: "admin", quantity: 1, promotionPolicy: "MANUAL",
        state: "WAITING", eligibility: { status: "ELIGIBLE" }, offerExpiresAt: null, promotionClaim: null,
        createdAt: "2030-01-01T10:00:00.000Z", updatedAt: "2030-01-01T10:00:00.000Z",
        target: createOnDemandWaitlistTarget({ kind: "ON_DEMAND", serviceOfferingId: scopeNodeId, scopeNodeId, timeZone: "UTC",
          startInstant: "2030-01-01T10:00:00.000Z", endInstant: "2030-01-01T11:00:00.000Z", resourcePreferences: [] }),
      }));
    }

    const publicMountPaths = createPublicMountPaths();
    const router = createRestRouter({
      core: { async resolveRequestContext(request) {
        const principalId = request.headers.get("x-test-principal");
        const context = requestContext(organizationId, principalId ?? "anonymous");
        if (principalId === null) return { ...context, principal: { kind: "anonymous" } };
        return { ...context, permissions: permissions.map((permissionId) => ({ permissionId })) };
      } },
      operations: {
        "scope.list": bindAuthorizedCoreOperation(authorization, "scope.list", scopes.list),
        "scope.create": bindAuthorizedCoreOperation(authorization, "scope.create", scopes.create),
        "membership.list": bindAuthorizedCoreOperation(authorization, "membership.list", memberships.list),
        "membership.read": bindAuthorizedCoreOperation(authorization, "membership.read", memberships.read),
        "membership.update": bindAuthorizedCoreOperation(authorization, "membership.update", memberships.update),
        "audit.list": bindAuthorizedCoreOperation(authorization, "audit.list", auditService.list),
        "audit.read": bindAuthorizedCoreOperation(authorization, "audit.read", auditService.read),
        "service.list": bindAuthorizedCoreOperation(authorization, "service.list", catalog.service.list),
        "service.read": bindAuthorizedCoreOperation(authorization, "service.read", catalog.service.read),
        "service.create": bindAuthorizedCoreOperation(authorization, "service.create", catalog.service.create),
        "resource.list": bindAuthorizedCoreOperation(authorization, "resource.list", catalog.resource.list),
        "resource.read": bindAuthorizedCoreOperation(authorization, "resource.read", catalog.resource.read),
        "resourcePool.list": bindAuthorizedCoreOperation(authorization, "resourcePool.list", catalog.resourcePool.list),
        "resourcePool.read": bindAuthorizedCoreOperation(authorization, "resourcePool.read", catalog.resourcePool.read),
        "serviceOffering.list": bindAuthorizedCoreOperation(authorization, "serviceOffering.list", catalog.serviceOffering.list),
        "serviceOffering.read": bindAuthorizedCoreOperation(authorization, "serviceOffering.read", catalog.serviceOffering.read),
        "occurrence.list": bindAuthorizedCoreOperation(authorization, "occurrence.list", occurrences.list),
        "occurrence.read": bindAuthorizedCoreOperation(authorization, "occurrence.read", occurrences.read),
        "policy.readResolved": bindAuthorizedCoreOperation(authorization, "policy.readResolved", async (context, input: LoadPolicyResolutionInput) => {
          const access = organizationScope(context).readAccess;
          return operationResult("VALUE", resolveInheritedPolicy(await tenancy.policyAssignments.loadResolutionInput(
            context, input, access?.kind === "OFFERING_AUDIENCE" ? access.serviceOfferingId : undefined,
          )));
        }),
        "waitlist.listManaged": bindAuthorizedCoreOperation(authorization, "waitlist.listManaged", async (context, query) => (
          operationResult("VALUE", await managedWaitlist.listManaged(organizationScope(context), query))
        )),
      },
      publicMountPaths,
      cors: { allowedOrigins: [] },
      rateLimit: {
        ...resolveRateLimitConfig({ key: () => "authorization-matrix" }),
        store: createMemoryRateLimitStore(),
      },
      async initializeDataSource() {},
    });
    const send = async (path: string, principalId?: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (principalId !== undefined) headers.set("x-test-principal", principalId);
      return (await router.handle(new Request(`https://example.test${publicMountPaths.apiPath}${path}`, { ...init, headers })))!;
    };
    for (const [path, identifier, visibleId] of [
      ["/scopes?limit=1", "scopeNodeId", "inside"], ["/memberships?limit=1", "membershipId", "customer"],
      ["/audit?limit=1", "auditEntryId", "02-visible"], ["/waitlist/managed?limit=1", "waitlistEntryId", "02-visible"],
      ["/occurrences?limit=1", "occurrenceId", "10-public"],
    ] as const) {
      const response = await send(path, "manager");
      expect(response.status, path).toBe(200);
      const result = await response.json();
      expect(result.items).toEqual([expect.objectContaining({ [identifier]: visibleId })]);
      expect(result.nextCursor).toEqual(path.startsWith("/scopes") || path.startsWith("/memberships") ? expect.any(String) : null);
    }
    expect((await send("/audit/02-visible", "manager")).status).toBe(200);
    expect((await send("/audit/01-other", "manager")).status).toBe(404);
    expect((await send("/memberships/customer", "manager")).status).toBe(200);
    expect((await send("/memberships/admin", "manager")).status).toBe(404);
    expect((await send("/occurrences/20-invite", "admin")).status).toBe(404);
    for (const [path, field, id] of [["/services", "serviceId", "10-public"], ["/service-offerings", "serviceOfferingId", "10-public"],
      ["/occurrences", "occurrenceId", "10-public"], ["/resources", "resourceId", "managed"], ["/resource-pools", "resourcePoolId", "visible-pool"]] as const) {
      const response = await send(`${path}?limit=1&serviceOfferingId=10-public`);
      expect(response.status, path).toBe(200);
      expect(await response.json()).toMatchObject({ items: [expect.objectContaining({ [field]: id })], nextCursor: null });
    }
    expect((await send("/services/10-public?serviceOfferingId=10-public")).status).toBe(200);
    expect((await send("/resources/managed?serviceOfferingId=10-public")).status).toBe(200);
    expect((await send("/resources/unrelated?serviceOfferingId=10-public")).status).toBe(404);
    expect((await send("/resource-pools/visible-pool?serviceOfferingId=10-public")).status).toBe(200);
    expect((await send("/service-offerings/30-inactive?serviceOfferingId=10-public")).status).toBe(404);
    const resolvedPolicy = await send("/policies/resolved?policyKey=booking-window&localOwnerKind=OFFERING&localOwnerId=10-public");
    expect(resolvedPolicy.status).toBe(200);
    expect(await resolvedPolicy.json()).toMatchObject({ state: "VALUE", value: 30 });
    expect((await send("/policies/resolved?policyKey=booking-window&scopeNodeId=outside&serviceOfferingId=10-public")).status).toBe(404);
    const json = (method: string, value: unknown, key?: string) => ({ method, body: JSON.stringify(value), headers: {
      "content-type": "application/json", ...(key === undefined ? {} : { "idempotency-key": key }),
    } });
    const scopeCommand = { scopeNodeId: "new-scope", kind: "REGION", displayName: "New", state: "ACTIVE" };
    expect((await send("/scopes", "manager", json("POST", { ...scopeCommand, parentScopeNodeId: "inside" }, "child"))).status).toBe(201);
    expect((await send("/scopes", "manager", json("POST", { ...scopeCommand, scopeNodeId: "new-root", parentScopeNodeId: null }, "root"))).status).toBe(404);
    expect((await send("/scopes", "admin", json("POST", { ...scopeCommand, scopeNodeId: "new-root", parentScopeNodeId: null }, "root"))).status).toBe(201);
    expect((await send("/services", "admin", json("POST", { serviceId: "new-service", displayName: "New", state: "ACTIVE" }, "service"))).status).toBe(201);
    const membershipCommand = json("PATCH", { roles: ["CUSTOMER"], assignedScopeNodeIds: ["inside"], permissionIds: [] }, "membership-current-authority");
    expect((await send("/memberships/customer", "manager", membershipCommand)).status).toBe(200);
    expect((await send("/memberships/customer", "manager", membershipCommand)).status).toBe(200);
    const employeeGrant = json("PATCH", { roles: ["EMPLOYEE"], assignedScopeNodeIds: ["inside"], permissionIds: [] });
    expect((await send("/memberships/customer", "manager", employeeGrant)).status).toBe(404);
    await tenancy.memberships.update(admin, "customer", { roles: ["CUSTOMER"], permissionIds: [], assignedScopeNodeIds: ["outside"] });
    expect((await send("/memberships/customer", "manager", membershipCommand)).status).toBe(404);
  } finally {
    try {
      if (dataSource.isInitialized) await dataSource.destroy();
    } finally {
      await fixture.dispose();
    }
  }
}, 60_000);
