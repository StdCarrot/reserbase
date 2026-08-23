import {
  createOfferingAssignmentPolicy,
  createOrganizationOperationScope,
  createPublicCursorQuery,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  createSystemOperationScope,
  requireOrganizationContext,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmAuditRepository,
  createTypeOrmBookingCommandSourceRepository,
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmPublicCatalogRepository,
  createTypeOrmPublicAuditQueryRepository,
  createTypeOrmPublicReservationRepositories,
  createTypeOrmPublicTenancyRepositories,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmSystemAuditRepository,
  createTypeOrmTenancyRepositories,
} from "../src/index.js";

function context(organizationId: string) {
  return requireOrganizationContext({
    principal: { kind: "principal", principalId: "operator" },
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `request-${organizationId}`,
  });
}

function schedule() {
  return createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "00:00", endTime: "23:59" }],
    }],
    exceptions: [],
    startIncrementMinutes: 30,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

async function fixture() {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "public_ops_",
  });
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    ...createReserbaseDataSourceConfiguration(namespace),
  });
  await dataSource.initialize();
  await dataSource.runMigrations();
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  for (const organizationId of ["organization-a", "organization-b"]) {
    await tenancy.systemOrganizations.insert({
      organizationId,
      displayName: organizationId,
      state: "ACTIVE",
    });
  }
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "operator",
    kind: "principal",
  });
  const contextA = context("organization-a");
  const contextB = context("organization-b");
  for (const activeContext of [contextA, contextB]) {
    await tenancy.scopeHierarchy.createScope(activeContext, {
      scopeNodeId: "location",
      displayName: "Location",
      kind: "LOCATION",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await tenancy.services.insert(activeContext, {
      serviceId: "service",
      displayName: "Service",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(activeContext, {
      serviceOfferingId: "offering",
      serviceId: "service",
      scopeNodeId: "location",
      displayName: "Offering",
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: { amountMinor: 1_000, currency: "USD" },
      state: "ACTIVE",
    });
  }
  await tenancy.resources.insert(contextA, {
    resourceId: "resource",
    primaryScopeNodeId: "location",
    additionalScopeNodeIds: [],
    displayName: "Resource",
    capacity: { state: "VALUE", value: 2 },
    ownership: { kind: "ORGANIZATION" },
    state: "ACTIVE",
  });
  return {
    contextA,
    contextB,
    dataSource,
    scopeA: createOrganizationOperationScope(contextA),
    scopeB: createOrganizationOperationScope(contextB),
    tenancy,
  };
}

function tenancyCatalogRequestContext(
  organizationId: string,
  principalId = "principal-shared",
): ReserbaseRequestContext {
  return Object.freeze({
    principal: Object.freeze({ kind: "principal" as const, principalId }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `request-${organizationId}-${principalId}`,
  });
}

function tenancyCatalogOrganizationScope(organizationId: string) {
  return createOrganizationOperationScope(requireOrganizationContext(
    tenancyCatalogRequestContext(organizationId),
  ));
}

async function seedTenancyCatalogScope(
  dataSource: DataSource,
  organizationId: string,
  scopeNodeId: string,
  parentScopeNodeId: string | null,
) {
  await dataSource.getRepository("ReserbaseScopeNode").insert({
    organizationId,
    scopeNodeId,
    displayName: `${organizationId}-${scopeNodeId}`,
    kind: "LOCATION",
    parentScopeNodeId,
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbaseScopeAncestry").insert({
    organizationId,
    ancestorScopeNodeId: scopeNodeId,
    descendantScopeNodeId: scopeNodeId,
    depth: 0,
  });
  if (parentScopeNodeId !== null) {
    await dataSource.getRepository("ReserbaseScopeAncestry").insert({
      organizationId,
      ancestorScopeNodeId: parentScopeNodeId,
      descendantScopeNodeId: scopeNodeId,
      depth: 1,
    });
  }
}

async function tenancyCatalogFixture() {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "public_tenancy_catalog_",
  });
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    ...createReserbaseDataSourceConfiguration(namespace),
  });
  await dataSource.initialize();
  await dataSource.runMigrations();

  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  for (const organizationId of [
    "organization-a",
    "organization-b",
    "organization-c",
  ]) {
    await tenancy.systemOrganizations.insert({
      organizationId,
      displayName: organizationId,
      state: "ACTIVE",
    });
  }
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "principal-system-admin", kind: "principal" },
    { principalId: "principal-organization-admin", kind: "principal" },
    { principalId: "principal-shared", kind: "principal" },
    { principalId: "principal-a-003", kind: "principal" },
    { principalId: "principal-b-002", kind: "principal" },
    { principalId: "principal-b-003", kind: "principal" },
    { principalId: "principal-b-only", kind: "principal" },
  ]);
  await dataSource.getRepository("ReserbasePrincipalSystemRole").insert({
    principalId: "principal-system-admin",
    role: "SYSTEM_ADMIN",
  });

  for (const organizationId of ["organization-a", "organization-b"]) {
    await seedTenancyCatalogScope(
      dataSource,
      organizationId,
      "scope-001",
      null,
    );
    await seedTenancyCatalogScope(
      dataSource,
      organizationId,
      "scope-002",
      "scope-001",
    );
    await seedTenancyCatalogScope(
      dataSource,
      organizationId,
      "scope-003",
      "scope-001",
    );
  }
  await seedTenancyCatalogScope(
    dataSource,
    "organization-b",
    "scope-b-only",
    null,
  );

  const contextA = requireOrganizationContext(
    tenancyCatalogRequestContext("organization-a"),
  );
  const contextB = requireOrganizationContext(
    tenancyCatalogRequestContext("organization-b"),
  );
  await tenancy.memberships.insert(contextA, {
    membershipId: "membership-001",
    principalId: "principal-organization-admin",
    roles: ["ORG_ADMIN"],
    assignedScopeNodeIds: [],
    permissionIds: ["reserbase.catalog.read"],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(contextA, {
    membershipId: "membership-002",
    principalId: "principal-shared",
    roles: ["MANAGER"],
    assignedScopeNodeIds: ["scope-002"],
    permissionIds: ["reserbase.catalog.publish"],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(contextA, {
    membershipId: "membership-003",
    principalId: "principal-a-003",
    roles: ["EMPLOYEE"],
    assignedScopeNodeIds: [],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(contextB, {
    membershipId: "membership-001",
    principalId: "principal-shared",
    roles: ["EMPLOYEE"],
    assignedScopeNodeIds: ["scope-002"],
    permissionIds: [],
    state: "ACTIVE",
  });
  for (const index of [2, 3]) {
    await tenancy.memberships.insert(contextB, {
      membershipId: `membership-00${index}`,
      principalId: `principal-b-00${index}`,
      roles: ["EMPLOYEE"],
      assignedScopeNodeIds: [],
      permissionIds: [],
      state: "ACTIVE",
    });
  }
  await tenancy.memberships.insert(contextB, {
    membershipId: "membership-b-only",
    principalId: "principal-b-only",
    roles: ["EMPLOYEE"],
    assignedScopeNodeIds: [],
    permissionIds: [],
    state: "ACTIVE",
  });

  for (const [activeContext, organizationId] of [
    [contextA, "organization-a"],
    [contextB, "organization-b"],
  ] as const) {
    for (const index of [1, 2, 3]) {
      const suffix = `00${index}`;
      await tenancy.resources.insert(activeContext, {
        resourceId: `resource-${suffix}`,
        primaryScopeNodeId: "scope-001",
        additionalScopeNodeIds: index === 1 ? ["scope-002"] : [],
        displayName: `${organizationId}-resource-${suffix}`,
        capacity: { state: "VALUE", value: index },
        ownership: { kind: "ORGANIZATION" },
        state: "ACTIVE",
      });
      await tenancy.resourcePools.insert(activeContext, {
        resourcePoolId: `pool-${suffix}`,
        displayName: `${organizationId}-pool-${suffix}`,
        resourceIds: [`resource-${suffix}`],
        state: "ACTIVE",
      });
      await tenancy.services.insert(activeContext, {
        serviceId: `service-${suffix}`,
        displayName: `${organizationId}-service-${suffix}`,
        state: "ACTIVE",
      });
      await tenancy.serviceOfferings.insert(activeContext, {
        serviceOfferingId: `offering-${suffix}`,
        serviceId: `service-${suffix}`,
        scopeNodeId: "scope-001",
        displayName: `${organizationId}-offering-${suffix}`,
        inventoryMode: "ON_DEMAND",
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: { currency: "KRW", amount: index * 1_000 },
        state: "ACTIVE",
      });
    }
  }
  await tenancy.resources.insert(contextB, {
    resourceId: "resource-b-only",
    primaryScopeNodeId: "scope-b-only",
    additionalScopeNodeIds: [],
    displayName: "organization-b-resource-only",
    capacity: { state: "UNLIMITED" },
    ownership: { kind: "ORGANIZATION" },
    state: "ACTIVE",
  });
  await tenancy.resourcePools.insert(contextB, {
    resourcePoolId: "pool-b-only",
    displayName: "organization-b-pool-only",
    resourceIds: ["resource-b-only"],
    state: "ACTIVE",
  });
  await tenancy.services.insert(contextB, {
    serviceId: "service-b-only",
    displayName: "organization-b-service-only",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(contextB, {
    serviceOfferingId: "offering-b-only",
    serviceId: "service-b-only",
    scopeNodeId: "scope-b-only",
    displayName: "organization-b-offering-only",
    inventoryMode: "ON_DEMAND",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: null,
    state: "ACTIVE",
  });

  return {
    authorization: createTypeOrmPublicAuthorizationStateRepository(dataSource),
    dataSource,
    publicTenancy: createTypeOrmPublicTenancyRepositories(dataSource),
    publicCatalog: createTypeOrmPublicCatalogRepository(dataSource),
    scopeA: tenancyCatalogOrganizationScope("organization-a"),
    scopeB: tenancyCatalogOrganizationScope("organization-b"),
  };
}

describe("public operation TypeORM repositories", () => {
  test("keeps reservation and audit queries tenant-bound with stable cursors", async () => {
    const created = await fixture();
    try {
      const repositories = createTypeOrmPublicReservationRepositories(
        created.dataSource,
      );
      for (const occurrenceId of ["occurrence-a", "occurrence-b"]) {
        await repositories.occurrences.insert(created.scopeA, {
          occurrenceId,
          serviceOfferingId: "offering",
          scopeNodeId: "location",
          startInstant: "2026-07-22T10:00:00.000Z",
          endInstant: "2026-07-22T11:00:00.000Z",
          timeZone: "UTC",
          capacityState: "FINITE",
          capacity: 2,
        });
      }
      const firstPage = await repositories.occurrences.list(created.scopeA, {
        cursor: null,
        limit: 1,
      });
      expect(firstPage.items.map(({ occurrenceId }) => occurrenceId))
        .toEqual(["occurrence-a"]);
      expect(firstPage.nextCursor).not.toBeNull();
      await expect(repositories.occurrences.list(created.scopeA, {
        cursor: firstPage.nextCursor,
        limit: 1,
      })).resolves.toMatchObject({
        items: [expect.objectContaining({ occurrenceId: "occurrence-b" })],
        nextCursor: null,
      });
      await expect(repositories.occurrences.findById(
        created.scopeB,
        "occurrence-a",
      )).resolves.toBeNull();

      await created.dataSource.getRepository("ReserbaseOccurrence").update({
        organizationId: "organization-a",
        occurrenceId: "occurrence-a",
      }, { reservedQuantity: 2 });
      await expect(repositories.occurrences.update(
        created.scopeA,
        "occurrence-a",
        {
          serviceOfferingId: "offering",
          scopeNodeId: "location",
          startInstant: "2026-07-22T10:00:00.000Z",
          endInstant: "2026-07-22T11:00:00.000Z",
          timeZone: "UTC",
          capacityState: "FINITE",
          capacity: 1,
        },
      )).rejects.toThrow("must not exceed capacity");
      await expect(repositories.occurrences.deactivate(
        created.scopeA,
        "occurrence-b",
      )).resolves.toMatchObject({ state: "CLOSED" });

      const now = new Date("2026-07-21T00:00:00.000Z");
      await created.dataSource.getRepository("ReserbaseBooking").insert({
        organizationId: "organization-a",
        bookingId: "booking",
        serviceOfferingId: "offering",
        scopeNodeId: "location",
        createdByPrincipalId: "operator",
        occurrenceId: "occurrence-a",
        bookingSeriesId: null,
        recurrenceId: null,
        startAt: new Date("2026-07-22T10:00:00.000Z"),
        endAt: new Date("2026-07-22T11:00:00.000Z"),
        timeZone: "UTC",
        partySize: 1,
        participantIds: "[]",
        status: "CONFIRMED",
        policySnapshot: JSON.stringify({
          approvalRequirementId: null,
          paymentRequirementId: null,
          paymentTiming: null,
          assignmentRequirementIds: [],
          cancellationCutoffMinutes: null,
          reschedulingCutoffMinutes: null,
        }),
        priceSnapshot: "{}",
        unmetRequirements: "[]",
        holdExpiresAt: null,
        cancelledAt: null,
        cancelledByPrincipalId: null,
        cancellationReason: null,
        completedAt: null,
        completedByPrincipalId: null,
        externalIdentifiers: "{}",
        metadata: "{}",
        createdAt: now,
        updatedAt: now,
      });
      await expect(repositories.bookings.findById(created.scopeA, "booking"))
        .resolves.toMatchObject({ bookingId: "booking" });
      await expect(repositories.bookings.findById(created.scopeB, "booking"))
        .resolves.toBeNull();

      await created.dataSource.getRepository("ReserbaseWaitlistEntry").insert({
        organizationId: "organization-a",
        waitlistEntryId: "waitlist",
        createdByPrincipalId: "operator",
        serviceOfferingId: "offering",
        scopeNodeId: "location",
        targetKind: "FIXED_OCCURRENCE",
        occurrenceId: "occurrence-a",
        bookingSeriesId: null,
        recurrenceId: null,
        startAt: null,
        endAt: null,
        timeZone: null,
        resourcePreferences: "[]",
        quantity: 1,
        promotionPolicy: "FIFO_HOLD",
        state: "WAITING",
        eligibilityStatus: "ELIGIBLE",
        eligibilityReason: null,
        offerExpiresAt: null,
        promotionClaimId: null,
        promotionClaimedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      await expect(repositories.waitlist.findById(created.scopeA, "waitlist"))
        .resolves.toMatchObject({ waitlistEntryId: "waitlist" });

      await createTypeOrmAuditRepository(created.dataSource).append(
        created.contextA,
        {
          auditEntryId: "organization-audit",
          action: "booking.read",
          target: { type: "booking", id: "booking" },
          changeSummary: {},
        },
      );
      await createTypeOrmSystemAuditRepository(created.dataSource).append(
        createSystemOperationScope({
          principal: { kind: "principal", principalId: "operator" },
          requestId: "system-request",
        }),
        {
          auditEntryId: "system-audit",
          action: "organization.read",
          target: { type: "organization", id: "organization-a" },
          changeSummary: {},
        },
      );
      const audit = createTypeOrmPublicAuditQueryRepository(created.dataSource);
      await expect(audit.findById(created.scopeA, "organization-audit"))
        .resolves.toMatchObject({ organizationId: "organization-a" });
      await expect(audit.findById(created.scopeB, "organization-audit"))
        .resolves.toBeNull();
      await expect(audit.findById(
        createSystemOperationScope({
          principal: { kind: "principal", principalId: "operator" },
          requestId: "system-read",
        }),
        "system-audit",
      )).resolves.toMatchObject({ auditEntryId: "system-audit" });
    } finally {
      await created.dataSource.destroy();
    }
  });

  test("loads a transaction-bound booking command snapshot", async () => {
    const created = await fixture();
    try {
      await createTypeOrmScheduleRepository(created.dataSource).replace(
        created.contextA,
        createScheduleOwnerReference({ kind: "OFFERING", ownerId: "offering" }),
        schedule(),
      );
      await createTypeOrmScheduleRepository(created.dataSource).replace(
        created.contextA,
        createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "resource" }),
        schedule(),
      );
      await created.tenancy.policyAssignments.put(created.contextA, {
        owner: {
          organizationId: "organization-a",
          kind: "ORGANIZATION",
          ownerId: "organization-a",
        },
        policyKey: "approval",
        value: { state: "VALUE", value: { required: true } },
      });
      await createTypeOrmResourceRequirementRepository(created.dataSource)
        .replace(
          created.contextA,
          createOfferingAssignmentPolicy({
            organizationId: "organization-a",
            serviceOfferingId: "offering",
            assignmentPolicy: "ASSIGN_AT_HOLD",
          }),
          [createResourceRequirement({
            organizationId: "organization-a",
            resourceRequirementId: "requirement",
            serviceOfferingId: "offering",
            targetKind: "RESOURCE",
            targetId: "resource",
            resourceCount: 1,
            capacityUnitsPerResource: 1,
            customerSelectionAllowed: true,
            deferredPoolCapacity: null,
            eligibleResourceIds: [],
          })],
        );
      await created.dataSource.getRepository("ReserbaseOccurrence").insert({
        organizationId: "organization-a",
        occurrenceId: "snapshot-occurrence",
        serviceOfferingId: "offering",
        scopeNodeId: "location",
        startAt: new Date("2026-07-22T10:00:00.000Z"),
        endAt: new Date("2026-07-22T11:00:00.000Z"),
        timeZone: "UTC",
        state: "PUBLISHED",
        capacityState: "FINITE",
        capacity: 2,
        reservedQuantity: 0,
      });

      await expect(created.dataSource.transaction(async (manager) => (
        createTypeOrmBookingCommandSourceRepository(
          created.dataSource,
          manager,
        ).load(created.scopeA, {
          serviceOfferingId: "offering",
          occurrenceId: "snapshot-occurrence",
          requestedResourceIds: ["resource"],
        })
      ))).resolves.toMatchObject({
        offering: { serviceOfferingId: "offering", state: "ACTIVE" },
        occurrence: { occurrenceId: "snapshot-occurrence" },
        assignmentPolicy: { assignmentPolicy: "ASSIGN_AT_HOLD" },
        resourceRequirements: [{ resourceRequirementId: "requirement" }],
        eligibleResources: [{ resourceId: "resource" }],
        resourceSchedules: [{ resourceId: "resource" }],
        resolvedPolicies: [{ policyKey: "approval", state: "VALUE" }],
      });
      expect(() => createTypeOrmBookingCommandSourceRepository(
        created.dataSource,
        created.dataSource.manager,
      )).toThrow("active transaction");
    } finally {
      await created.dataSource.destroy();
    }
  });
});

describe("public tenancy operation TypeORM repositories", () => {
  test("derives current authorization state inside the trusted organization", async () => {
    const created = await tenancyCatalogFixture();
    try {
      const tenancy = createTypeOrmTenancyRepositories(created.dataSource);
      const contextA = requireOrganizationContext(
        tenancyCatalogRequestContext("organization-a"),
      );
      await tenancy.resources.insert(contextA, {
        resourceId: "resource-owned",
        primaryScopeNodeId: "scope-003",
        additionalScopeNodeIds: [],
        displayName: "Owned resource",
        capacity: { state: "VALUE", value: 1 },
        ownership: { kind: "PRINCIPAL", principalId: "principal-a-003" },
        state: "ACTIVE",
      });
      await tenancy.serviceOfferings.insert(contextA, {
        serviceOfferingId: "offering-public",
        serviceId: "service-001",
        scopeNodeId: "scope-001",
        displayName: "Public offering",
        inventoryMode: "ON_DEMAND",
        ownership: { kind: "ORGANIZATION" },
        visibility: "PUBLIC",
        priceDefinition: null,
        state: "ACTIVE",
      });
      await tenancy.serviceOfferings.insert(contextA, {
        serviceOfferingId: "offering-invite",
        serviceId: "service-001",
        scopeNodeId: "scope-001",
        displayName: "Invite offering",
        inventoryMode: "ON_DEMAND",
        ownership: { kind: "PRINCIPAL", principalId: "principal-shared" },
        visibility: "INVITE_ONLY",
        priceDefinition: null,
        state: "ACTIVE",
      });
      const now = new Date("2026-07-21T00:00:00.000Z");
      await created.dataSource.getRepository("ReserbaseBookingSeries").insert({
        organizationId: "organization-a",
        bookingSeriesId: "series-owned",
        serviceOfferingId: "offering-001",
        scopeNodeId: "scope-001",
        createdByPrincipalId: "principal-shared",
        firstRecurrenceId: "20260722T100000Z",
        lastRecurrenceId: "20260722T100000Z",
        firstLocalDate: "2026-07-22",
        localStartTime: "10:00",
        durationMinutes: 60,
        timeZone: "UTC",
        recurrenceRule: "FREQ=DAILY;COUNT=1",
        limitsSnapshot: "{}",
        exclusions: "[]",
        createdAt: now,
        updatedAt: now,
      });
      await created.dataSource.getRepository("ReserbaseBooking").insert({
        organizationId: "organization-a",
        bookingId: "booking-owned",
        serviceOfferingId: "offering-001",
        scopeNodeId: "scope-001",
        createdByPrincipalId: "principal-a-003",
        occurrenceId: null,
        bookingSeriesId: null,
        recurrenceId: null,
        startAt: new Date("2026-07-22T10:00:00.000Z"),
        endAt: new Date("2026-07-22T11:00:00.000Z"),
        timeZone: "UTC",
        partySize: 1,
        participantIds: JSON.stringify(["principal-shared"]),
        status: "CONFIRMED",
        policySnapshot: "{}",
        priceSnapshot: "{}",
        unmetRequirements: "[]",
        holdExpiresAt: null,
        cancelledAt: null,
        cancelledByPrincipalId: null,
        cancellationReason: null,
        completedAt: null,
        completedByPrincipalId: null,
        externalIdentifiers: "{}",
        metadata: "{}",
        createdAt: now,
        updatedAt: now,
      });
      await created.dataSource.getRepository("ReserbaseWaitlistEntry").insert({
        organizationId: "organization-a",
        waitlistEntryId: "waitlist-owned",
        createdByPrincipalId: "principal-shared",
        serviceOfferingId: "offering-001",
        scopeNodeId: "scope-001",
        targetKind: "ON_DEMAND",
        occurrenceId: null,
        bookingSeriesId: null,
        recurrenceId: null,
        startAt: new Date("2026-07-22T10:00:00.000Z"),
        endAt: new Date("2026-07-22T11:00:00.000Z"),
        timeZone: "UTC",
        resourcePreferences: "[]",
        quantity: 1,
        promotionPolicy: "FIFO_HOLD",
        state: "WAITING",
        eligibilityStatus: "ELIGIBLE",
        eligibilityReason: null,
        offerExpiresAt: null,
        promotionClaimId: null,
        promotionClaimedAt: null,
        createdAt: now,
        updatedAt: now,
      });

      await expect(created.authorization.hasSystemAdministrator(
        "principal-system-admin",
      )).resolves.toBe(true);
      await expect(created.authorization.hasActiveOrganization(created.scopeA))
        .resolves.toBe(true);
      await expect(created.authorization.findMembership(
        created.scopeA,
        "principal-shared",
      )).resolves.toMatchObject({ membershipId: "membership-002" });
      await expect(created.authorization.containsEveryScope(
        created.scopeA,
        ["scope-001", "scope-002"],
      )).resolves.toBe(true);
      await expect(created.authorization.containsEveryScope(
        created.scopeA,
        ["scope-b-only"],
      )).resolves.toBe(false);
      await expect(created.authorization.isEveryScopeWithin(
        created.scopeA,
        ["scope-001"],
        ["scope-002", "scope-003"],
      )).resolves.toBe(true);
      await expect(created.authorization.containsEveryResource(
        created.scopeA,
        ["resource-001", "resource-owned"],
      )).resolves.toBe(true);
      await expect(created.authorization.isEveryResourceWithin(
        created.scopeA,
        ["scope-002"],
        ["resource-001"],
      )).resolves.toBe(true);
      await expect(created.authorization.isEveryResourceOwnedOrAssignedTo(
        created.scopeA,
        "principal-a-003",
        ["resource-owned"],
      )).resolves.toBe(true);
      await expect(created.authorization.isCatalogTargetOwnedBy(
        created.scopeA,
        "principal-shared",
        { kind: "SERVICE_OFFERING", targetId: "offering-invite" },
      )).resolves.toBe(true);
      await expect(created.authorization.isBookingOwnedOrParticipatedBy(
        created.scopeA,
        "principal-shared",
        "booking-owned",
      )).resolves.toBe(true);
      await expect(created.authorization.isBookingSeriesOwnedBy(
        created.scopeA,
        "principal-shared",
        "series-owned",
      )).resolves.toBe(true);
      await expect(created.authorization.isWaitlistEntryOwnedBy(
        created.scopeA,
        "principal-shared",
        "waitlist-owned",
      )).resolves.toBe(true);
      await expect(created.authorization.isOfferingVisible(
        created.scopeA,
        null,
        "offering-public",
      )).resolves.toBe(true);
      await expect(created.authorization.isOfferingVisible(
        created.scopeA,
        null,
        "offering-001",
      )).resolves.toBe(false);
      await expect(created.authorization.isOfferingVisible(
        created.scopeA,
        "principal-shared",
        "offering-invite",
      )).resolves.toBe(true);
      await expect(created.authorization.isBookingOwnedOrParticipatedBy(
        created.scopeB,
        "principal-shared",
        "booking-owned",
      )).resolves.toBe(false);
    } finally {
      await created.dataSource.destroy();
    }
  });

  test("uses persisted system authority and identifier-ordered organization pages", async () => {
    const created = await tenancyCatalogFixture();
    try {
      const systemScope = createSystemOperationScope({
        principal: {
          kind: "principal",
          principalId: "principal-system-admin",
        },
        requestId: "request-system-admin",
      });
      await expect(
        created.publicTenancy.systemOrganizations.hasSystemAdministrator(
          "principal-system-admin",
        ),
      ).resolves.toBe(true);
      await expect(
        created.publicTenancy.systemOrganizations.hasSystemAdministrator(
          "principal-organization-admin",
        ),
      ).resolves.toBe(false);

      const firstPage = await created.publicTenancy.systemOrganizations.list(
        systemScope,
        createPublicCursorQuery({ limit: 2 }),
      );
      expect(firstPage.items.map(({ organizationId }) => organizationId))
        .toEqual(["organization-a", "organization-b"]);
      expect(firstPage.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(firstPage.nextCursor).not.toBe("organization-b");
      await expect(created.publicTenancy.systemOrganizations.list(
        systemScope,
        createPublicCursorQuery({
          limit: 2,
          cursor: firstPage.nextCursor,
        }),
      )).resolves.toMatchObject({
        items: [{ organizationId: "organization-c" }],
        nextCursor: null,
      });
      await expect(created.publicTenancy.systemOrganizations.findById(
        systemScope,
        "organization-a",
      )).resolves.toMatchObject({ organizationId: "organization-a" });
    } finally {
      await created.dataSource.destroy();
    }
  });

  test("keeps organization and scope queries inside a branded operation scope", async () => {
    const created = await tenancyCatalogFixture();
    try {
      await expect(created.publicTenancy.currentOrganization.findCurrent(
        created.scopeA,
      )).resolves.toMatchObject({ organizationId: "organization-a" });
      await expect(created.publicTenancy.scopes.findById(
        created.scopeA,
        "scope-b-only",
      )).resolves.toBeNull();
      await expect(created.publicTenancy.scopes.findById(
        created.scopeB,
        "scope-b-only",
      )).resolves.toMatchObject({ organizationId: "organization-b" });

      const firstPage = await created.publicTenancy.scopes.list(
        created.scopeA,
        createPublicCursorQuery({ limit: 2 }),
      );
      expect(firstPage.items.map(({ scopeNodeId }) => scopeNodeId)).toEqual([
        "scope-001",
        "scope-002",
      ]);
      const otherOrganizationPage = await created.publicTenancy.scopes.list(
        created.scopeB,
        createPublicCursorQuery({
          limit: 100,
          cursor: firstPage.nextCursor,
        }),
      );
      expect(otherOrganizationPage.items.map((item) => item.organizationId))
        .toEqual(["organization-b", "organization-b"]);
      expect(otherOrganizationPage.items.map(({ scopeNodeId }) => scopeNodeId))
        .toEqual(["scope-003", "scope-b-only"]);

      await expect(created.publicTenancy.scopes.list(
        created.scopeA,
        { cursor: null, limit: 101 },
      )).rejects.toThrow(/100/);
      await expect(created.publicTenancy.scopes.list(
        { ...created.scopeA } as never,
        createPublicCursorQuery({}),
      )).rejects.toThrow(/factory/i);
      await expect(created.publicTenancy.scopes.listDescendantIds(
        created.scopeA,
        ["scope-001"],
      )).resolves.toEqual(["scope-001", "scope-002", "scope-003"]);
    } finally {
      await created.dataSource.destroy();
    }
  });

  test("lists and looks up memberships with scoped assignments", async () => {
    const created = await tenancyCatalogFixture();
    try {
      const firstPage = await created.publicTenancy.memberships.list(
        created.scopeA,
        createPublicCursorQuery({ limit: 1 }),
      );
      expect(firstPage.items).toMatchObject([
        { membershipId: "membership-001" },
      ]);
      await expect(created.publicTenancy.memberships.list(
        created.scopeA,
        createPublicCursorQuery({
          limit: 2,
          cursor: firstPage.nextCursor,
        }),
      )).resolves.toMatchObject({
        items: [
          { membershipId: "membership-002" },
          { membershipId: "membership-003" },
        ],
        nextCursor: null,
      });
      await expect(created.publicTenancy.memberships.findByPrincipalId(
        created.scopeA,
        "principal-shared",
      )).resolves.toMatchObject({
        organizationId: "organization-a",
        membershipId: "membership-002",
        assignedScopeNodeIds: ["scope-002"],
      });
      await expect(created.publicTenancy.memberships.findByPrincipalId(
        created.scopeB,
        "principal-shared",
      )).resolves.toMatchObject({
        organizationId: "organization-b",
        membershipId: "membership-001",
        assignedScopeNodeIds: ["scope-002"],
      });
      await expect(created.publicTenancy.memberships.findById(
        created.scopeA,
        "membership-b-only",
      )).resolves.toBeNull();
    } finally {
      await created.dataSource.destroy();
    }
  });
});

describe("public catalog operation TypeORM repository", () => {
  test("lists every catalog family without cursor tenant injection", async () => {
    const created = await tenancyCatalogFixture();
    try {
      const families = [
        async () => {
          const page = await created.publicCatalog.listResources(
            created.scopeA,
            createPublicCursorQuery({ limit: 2 }),
          );
          return {
            identifiers: page.items.map((item) => item.resourceId),
            nextCursor: page.nextCursor,
            listOther: () => created.publicCatalog.listResources(
              created.scopeB,
              createPublicCursorQuery({
                limit: 100,
                cursor: page.nextCursor,
              }),
            ),
          };
        },
        async () => {
          const page = await created.publicCatalog.listResourcePools(
            created.scopeA,
            createPublicCursorQuery({ limit: 2 }),
          );
          return {
            identifiers: page.items.map((item) => item.resourcePoolId),
            nextCursor: page.nextCursor,
            listOther: () => created.publicCatalog.listResourcePools(
              created.scopeB,
              createPublicCursorQuery({
                limit: 100,
                cursor: page.nextCursor,
              }),
            ),
          };
        },
        async () => {
          const page = await created.publicCatalog.listServices(
            created.scopeA,
            createPublicCursorQuery({ limit: 2 }),
          );
          return {
            identifiers: page.items.map((item) => item.serviceId),
            nextCursor: page.nextCursor,
            listOther: () => created.publicCatalog.listServices(
              created.scopeB,
              createPublicCursorQuery({
                limit: 100,
                cursor: page.nextCursor,
              }),
            ),
          };
        },
        async () => {
          const page = await created.publicCatalog.listServiceOfferings(
            created.scopeA,
            createPublicCursorQuery({ limit: 2 }),
          );
          return {
            identifiers: page.items.map((item) => item.serviceOfferingId),
            nextCursor: page.nextCursor,
            listOther: () => created.publicCatalog.listServiceOfferings(
              created.scopeB,
              createPublicCursorQuery({
                limit: 100,
                cursor: page.nextCursor,
              }),
            ),
          };
        },
      ] as const;

      for (const family of families) {
        const firstPage = await family();
        expect(firstPage.identifiers).toHaveLength(2);
        expect(firstPage.nextCursor).not.toBeNull();
        const otherOrganizationPage = await firstPage.listOther();
        expect(otherOrganizationPage.items).not.toHaveLength(0);
        expect(otherOrganizationPage.items.every(
          (item) => item.organizationId === "organization-b",
        )).toBe(true);
      }
    } finally {
      await created.dataSource.destroy();
    }
  });

  test("looks up complete catalog values only in the operation organization", async () => {
    const created = await tenancyCatalogFixture();
    try {
      await expect(created.publicCatalog.findResource(
        created.scopeA,
        "resource-001",
      )).resolves.toMatchObject({
        organizationId: "organization-a",
        additionalScopeNodeIds: ["scope-002"],
      });
      for (const [find, identifier] of [
        [created.publicCatalog.findResource.bind(created.publicCatalog), "resource-b-only"],
        [created.publicCatalog.findResourcePool.bind(created.publicCatalog), "pool-b-only"],
        [created.publicCatalog.findService.bind(created.publicCatalog), "service-b-only"],
        [created.publicCatalog.findServiceOffering.bind(created.publicCatalog), "offering-b-only"],
      ] as const) {
        await expect(find(created.scopeA, identifier)).resolves.toBeNull();
        await expect(find(created.scopeB, identifier)).resolves.toMatchObject({
          organizationId: "organization-b",
        });
      }
      await expect(created.publicCatalog.findServiceOffering(
        created.scopeA,
        "offering-001",
      )).resolves.toMatchObject({
        priceDefinition: { currency: "KRW", amount: 1_000 },
      });
    } finally {
      await created.dataSource.destroy();
    }
  });
});
