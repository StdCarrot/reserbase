import {
  createPublicCursorQuery,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
} from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmAuditRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmPublicAuditQueryRepository,
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmPublicCatalogRepository,
  createTypeOrmPublicReservationRepositories,
  createTypeOrmPublicTenancyRepositories,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { expect, test } from "vitest";

import { createPublicAuthorizationService } from "../src/authorization/authorization-service.js";
import { createIdempotencyService } from "../src/idempotency/idempotency-service.js";
import { createAuditQueryService } from "../src/operations/audit-query-service.js";
import { bindAuthorizedCoreOperation } from "../src/operations/bind-authorized-core-operation.js";
import { createCatalogService } from "../src/operations/catalog-service.js";
import { CORE_OPERATION_CATALOG } from "../src/operations/core-operation-catalog.js";
import { createOrganizationMutationSupport } from "../src/operations/operation-service-support.js";
import { createScheduleAvailabilityService } from "../src/operations/schedule-availability-service.js";
import { createScopeService } from "../src/operations/scope-service.js";
import { createPublicMutationExecutor } from "../src/operations/public-mutation-executor.js";

const permissionIds = [
  "reserbase.audit.read", "reserbase.catalog.read", "reserbase.schedule.manage", "reserbase.scope.manage",
  "reserbase.scope.read",
];

function context(principalId: string, organizationId = "organization") {
  return {
    organizationId,
    principal: { kind: "principal" as const, principalId },
    permissions: permissionIds.map((permissionId) => ({ permissionId })),
    locale: "en",
    timeZone: "UTC",
    requestId: "authorization-fixture",
  };
}

async function fixture() {
  const namespace = createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "catalog_scope_" });
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    ...createReserbaseDataSourceConfiguration(namespace),
  });
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    const queries = createTypeOrmPublicTenancyRepositories(dataSource);
    const admin = context("admin");
    const manager = context("manager");
    const customer = context("customer");
    const other = context("admin", "other-organization");
    for (const organizationId of ["organization", "other-organization"]) {
      await tenancy.systemOrganizations.insert({ organizationId, displayName: organizationId, state: "ACTIVE" });
    }
    for (const [scopeNodeId, parentScopeNodeId] of [
      ["managed", null], ["outside", null], ["child", "managed"], ["unmoved", "managed"],
    ] as const) {
      await tenancy.scopeHierarchy.createScope(requireOrganizationContext(admin), {
        scopeNodeId, parentScopeNodeId, kind: "LOCATION", displayName: scopeNodeId, state: "ACTIVE",
      });
    }
    await tenancy.scopeHierarchy.createScope(requireOrganizationContext(other), {
      scopeNodeId: "child", parentScopeNodeId: null, kind: "LOCATION", displayName: "Child", state: "ACTIVE",
    });
    for (const [principalId, role] of [
      ["admin", "ORG_ADMIN"], ["manager", "MANAGER"], ["customer", "CUSTOMER"],
    ] as const) {
      await dataSource.getRepository("ReserbasePrincipal").insert({ principalId, kind: "principal" });
      await tenancy.memberships.insert(requireOrganizationContext(admin), {
        membershipId: principalId, principalId, roles: [role], permissionIds,
        assignedScopeNodeIds: role === "MANAGER" ? ["managed"] : [], state: "ACTIVE",
      });
    }
    await tenancy.memberships.insert(requireOrganizationContext(other), {
      membershipId: "other-admin", principalId: "admin", roles: ["ORG_ADMIN"], permissionIds,
      assignedScopeNodeIds: [], state: "ACTIVE",
    });
    const mutationSupport = createOrganizationMutationSupport({
      audit: createTypeOrmAuditRepository(dataSource),
      executor: createPublicMutationExecutor({
        idempotency: createIdempotencyService({ store: createTypeOrmIdempotencyRepository(dataSource) }),
      }),
    });
    const authorization = createPublicAuthorizationService({
      state: createTypeOrmPublicAuthorizationStateRepository(dataSource),
    });
    const catalog = createCatalogService({
      ...tenancy, queries: createTypeOrmPublicCatalogRepository(dataSource), mutationSupport,
    });
    const audit = createAuditQueryService({ repository: createTypeOrmPublicAuditQueryRepository(dataSource) });
    const { schedule } = createScheduleAvailabilityService({
      queries: createTypeOrmPublicReservationRepositories(dataSource).schedules,
      mutations: createTypeOrmScheduleRepository(dataSource),
      mutationSupport,
    });
    const scopes = createScopeService({
      queries: queries.scopes, records: tenancy.scopes, hierarchy: tenancy.scopeHierarchy, mutationSupport,
    });
    return { admin, manager, customer, other, tenancy, authorization, catalog, scopes, schedule, audit, dataSource };
  } catch (error) {
    await dataSource.destroy();
    throw error;
  }
}

test("scope move replay requires the same live authority as a fresh top-level move", async () => {
  const { admin, tenancy, authorization, scopes, dataSource } = await fixture();
  try {
    const move = bindAuthorizedCoreOperation(authorization, "scope.move", scopes.move);
    const first = {
      context: admin, target: {},
      arguments: [{ scopeNodeId: "child", newParentScopeNodeId: null, idempotencyKey: "move-child" }],
    };
    const receipt = await move(first);
    expect(receipt).toMatchObject({ payload: { scopeNodeId: "child", parentScopeNodeId: null } });
    await expect(move(first)).resolves.toEqual(receipt);

    await tenancy.memberships.update(requireOrganizationContext(admin), "admin", {
      roles: ["MANAGER"], assignedScopeNodeIds: ["managed", "child"], permissionIds,
    });
    await expect(move(first)).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(move({
      ...first,
      arguments: [{ scopeNodeId: "unmoved", newParentScopeNodeId: null, idempotencyKey: "fresh-root" }],
    })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(tenancy.scopes.findById(requireOrganizationContext(admin), "unmoved")).resolves.toMatchObject({ parentScopeNodeId: "managed" });

    const inScope = {
      ...first,
      arguments: [{ scopeNodeId: "unmoved", newParentScopeNodeId: "child", idempotencyKey: "move-within" }],
    };
    const managedReceipt = await move(inScope);
    expect(managedReceipt).toMatchObject({ payload: { parentScopeNodeId: "child" } });
    await expect(move(inScope)).resolves.toEqual(managedReceipt);
    await expect(dataSource.getRepository("ReserbaseAuditEntry").countBy({ action: "scope.moved" })).resolves.toBe(2);
  } finally {
    await dataSource.destroy();
  }
});

test("scope pages evaluate the same membership as scope detail and recheck its revocation", async () => {
  const { admin, manager, tenancy, authorization, scopes, dataSource } = await fixture();
  try {
    await tenancy.memberships.insert(requireOrganizationContext(admin), {
      membershipId: "secondary-manager", principalId: "manager", roles: ["MANAGER"], permissionIds,
      assignedScopeNodeIds: ["outside"], state: "ACTIVE",
    });
    const list = bindAuthorizedCoreOperation(authorization, "scope.list", scopes.list);
    const read = bindAuthorizedCoreOperation(authorization, "scope.read", scopes.read);
    const query = createPublicCursorQuery({});
    await expect(list({ context: manager, target: {}, arguments: [query] })).resolves.toMatchObject({
      payload: { items: [{ scopeNodeId: "child" }, { scopeNodeId: "managed" }, { scopeNodeId: "unmoved" }] },
    });
    await expect(read({ context: manager, target: {}, arguments: ["outside"] }))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });

    const scope = await authorization.authorize(
      manager,
      CORE_OPERATION_CATALOG.find(({ operationId }) => operationId === "scope.list")!,
      {},
    );
    if (scope.kind !== "ORGANIZATION") throw new TypeError("Expected organization scope.");
    await tenancy.memberships.deactivate(requireOrganizationContext(admin), "manager");
    await expect(createTypeOrmPublicTenancyRepositories(dataSource).scopes.list(scope, query)).resolves.toMatchObject({
      items: [], nextCursor: null,
    });
  } finally {
    await dataSource.destroy();
  }
});

test("catalog pages and detail share the authority requirement for unlinked records", async () => {
  const { admin, manager, customer, tenancy, authorization, catalog, dataSource } = await fixture();
  try {
    for (const suffix of ["b", "c"]) {
      const resourceId = `resource-${suffix}`;
      await tenancy.resources.insert(requireOrganizationContext(admin), {
        resourceId, primaryScopeNodeId: "child", additionalScopeNodeIds: [],
        displayName: resourceId, capacity: { state: "UNLIMITED" }, ownership: { kind: "ORGANIZATION" }, state: "ACTIVE",
      });
      const serviceId = `service-${suffix}`;
      await tenancy.services.insert(requireOrganizationContext(admin), { serviceId, displayName: serviceId, state: "ACTIVE" });
      await tenancy.serviceOfferings.insert(requireOrganizationContext(admin), {
        serviceOfferingId: `offering-${suffix}`, serviceId, scopeNodeId: "child", displayName: "Offering",
        inventoryMode: "ON_DEMAND", ownership: { kind: "ORGANIZATION" },
        visibility: suffix === "b" ? "PUBLIC" : "ORGANIZATION", state: "ACTIVE", priceDefinition: null,
      });
      await tenancy.resourcePools.insert(requireOrganizationContext(admin), {
        resourcePoolId: `pool-${suffix}`, displayName: "Pool", resourceIds: [resourceId], state: "ACTIVE",
      });
    }
    await tenancy.services.insert(requireOrganizationContext(admin), { serviceId: "service-a", displayName: "Unlinked", state: "ACTIVE" });
    await tenancy.resourcePools.insert(requireOrganizationContext(admin), { resourcePoolId: "pool-a", displayName: "Empty", resourceIds: [], state: "ACTIVE" });
    for (const [list, read, key, prefix] of [
      [bindAuthorizedCoreOperation(authorization, "service.list", catalog.service.list),
        bindAuthorizedCoreOperation(authorization, "service.read", catalog.service.read), "serviceId", "service"],
      [bindAuthorizedCoreOperation(authorization, "resourcePool.list", catalog.resourcePool.list),
        bindAuthorizedCoreOperation(authorization, "resourcePool.read", catalog.resourcePool.read), "resourcePoolId", "pool"],
    ] as const) {
      for (const actor of [customer, manager, admin]) {
        const ids = actor === admin ? ["a", "b", "c"] : ["b", "c"];
        let cursor: string | null = null;
        for (const suffix of ids) {
          const id = `${prefix}-${suffix}`;
          const result = await list({ context: actor, target: {}, arguments: [createPublicCursorQuery({ cursor, limit: 1 })] });
          const page = result.payload as { items: object[]; nextCursor: string | null };
          expect(page.items).toMatchObject([{ [key]: id }]);
          cursor = page.nextCursor;
          await expect(read({ context: actor, target: {}, arguments: [id] })).resolves.toMatchObject({ payload: { [key]: id } });
        }
        expect(cursor).toBeNull();
        if (actor !== admin) {
          await expect(read({ context: actor, target: {}, arguments: [`${prefix}-a`] }))
            .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
        }
      }
    }
    const linkedScope = await authorization.authorize(
      customer,
      CORE_OPERATION_CATALOG.find(({ operationId }) => operationId === "service.list")!,
      {},
    );
    if (linkedScope.kind !== "ORGANIZATION") throw new TypeError("Expected organization scope.");
    const queries = createTypeOrmPublicCatalogRepository(dataSource);
    const query = createPublicCursorQuery({});
    await expect(queries.listResources(linkedScope, query)).resolves.toMatchObject({ items: [], nextCursor: null });
    await expect(queries.findResource(linkedScope, "resource-b")).resolves.toBeNull();
    await expect(queries.listServiceOfferings(linkedScope, query)).resolves.toMatchObject({ items: [], nextCursor: null });
    await expect(queries.findServiceOffering(linkedScope, "offering-b")).resolves.toBeNull();

    const guests = {
      context: { ...customer, principal: { kind: "anonymous" as const }, permissions: [] },
      target: { visibleServiceOfferingId: "offering-b" },
    };
    const list = bindAuthorizedCoreOperation(authorization, "service.list", catalog.service.list);
    const read = bindAuthorizedCoreOperation(authorization, "service.read", catalog.service.read);
    await expect(list({ ...guests, arguments: [createPublicCursorQuery({})] })).resolves.toMatchObject({
      payload: { items: [{ serviceId: "service-b" }], nextCursor: null },
    });
    await expect(read({ ...guests, arguments: ["service-b"] })).resolves.toMatchObject({ payload: { serviceId: "service-b" } });
    await expect(read({ ...guests, arguments: ["service-c"] })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await tenancy.memberships.deactivate(requireOrganizationContext(admin), "customer");
    await expect(queries.listServices(linkedScope, query)).resolves.toMatchObject({ items: [], nextCursor: null });
    await expect(queries.findService(linkedScope, "service-b")).resolves.toBeNull();
    await expect(queries.listResourcePools(linkedScope, query)).resolves.toMatchObject({ items: [], nextCursor: null });
    await expect(queries.findResourcePool(linkedScope, "pool-b")).resolves.toBeNull();
  } finally {
    await dataSource.destroy();
  }
});

test("scoped audit uses current tenant schedule owners for page and detail", async () => {
  const { admin, manager, other, tenancy, authorization, schedule, audit, dataSource } = await fixture();
  try {
    const replace = bindAuthorizedCoreOperation(authorization, "schedule.replace", schedule.replace);
    const list = bindAuthorizedCoreOperation(authorization, "audit.list", audit.list);
    const read = bindAuthorizedCoreOperation(authorization, "audit.read", audit.read);
    const scheduleValue = createSchedule({
      timeZone: "UTC", rules: [], exceptions: [], startIncrementMinutes: 30,
      duration: { kind: "FIXED", minutes: 60 }, setupBufferMinutes: 0, cleanupBufferMinutes: 0,
      leadTimeMinutes: 0, bookingHorizonMinutes: 60,
    });
    for (const [actor, ownerId, scopeNodeId] of [
      [admin, "managed-resource", "child"], [admin, "outside-resource", "outside"],
      [other, "managed-resource", "child"],
    ] as const) {
      const managedResource = actor === admin && scopeNodeId === "child";
      await tenancy.resources.insert(requireOrganizationContext(actor), {
        resourceId: ownerId, primaryScopeNodeId: managedResource ? "outside" : scopeNodeId,
        additionalScopeNodeIds: managedResource ? [scopeNodeId] : [],
        displayName: ownerId, capacity: { state: "UNLIMITED" }, ownership: { kind: "ORGANIZATION" }, state: "ACTIVE",
      });
      await replace({
        context: managedResource ? manager : actor,
        target: {}, arguments: [{ owner: createScheduleOwnerReference({ kind: "RESOURCE", ownerId }), schedule: scheduleValue }],
      });
    }
    await tenancy.services.insert(requireOrganizationContext(admin), { serviceId: "service", displayName: "Service", state: "ACTIVE" });
    await tenancy.serviceOfferings.insert(requireOrganizationContext(admin), {
      serviceOfferingId: "managed-offering", serviceId: "service", scopeNodeId: "child", displayName: "Offering",
      inventoryMode: "ON_DEMAND", ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION", state: "ACTIVE", priceDefinition: null,
    });
    await replace({
      context: manager, target: {},
      arguments: [{ owner: createScheduleOwnerReference({ kind: "OFFERING", ownerId: "managed-offering" }), schedule: scheduleValue }],
    });
    const auditRows = (await dataSource.getRepository("ReserbaseAuditEntry").find()).filter(({ action }) => action === "schedule.replaced");
    const managedRows = auditRows.filter(({ organizationId, targetId }) => organizationId === "organization"
      && (targetId === "managed-resource" || targetId === "managed-offering"));
    expect(managedRows).toHaveLength(2);
    const listInvocation = { target: {}, arguments: [createPublicCursorQuery({})] };
    const page = await list({ context: manager, ...listInvocation });
    expect(page).toMatchObject({ payload: { items: expect.arrayContaining([
      expect.objectContaining({ target: { type: "resource_schedule", id: "managed-resource" } }),
      expect.objectContaining({ target: { type: "offering_schedule", id: "managed-offering" } }),
    ]) } });
    expect((page.payload as { items: unknown[] }).items).toHaveLength(2);
    for (const row of auditRows) {
      const invocation = { context: manager, target: {}, arguments: [row.auditEntryId] };
      if (managedRows.includes(row)) {
        await expect(read(invocation)).resolves.toMatchObject({ payload: { auditEntryId: row.auditEntryId } });
      } else {
        await expect(read(invocation)).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
      }
    }
    await tenancy.scopeHierarchy.moveScope(requireOrganizationContext(admin), "child", "outside");
    await expect(list({ context: manager, ...listInvocation })).resolves.toMatchObject({ payload: { items: [] } });
    await expect(read({ context: manager, target: {}, arguments: [managedRows[0]!.auditEntryId] }))
      .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(read({ context: admin, target: {}, arguments: [managedRows[0]!.auditEntryId] }))
      .resolves.toMatchObject({ payload: { auditEntryId: managedRows[0]!.auditEntryId } });
  } finally {
    await dataSource.destroy();
  }
});
