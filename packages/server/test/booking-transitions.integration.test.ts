import * as core from "@reserbase/core";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test, vi } from "vitest";

import * as server from "../src/index.js";

type StoredOutcome = core.StoredIdempotencyOutcome;
type Allocation = core.InventoryAllocationInput;

type BookingService = Readonly<{
  approve(context: core.TrustedOrganizationContext, input: Readonly<{
    approvedInstant: string;
    auditEntryId: string;
    bookingId: string;
    idempotencyKey: string;
    replacementAllocations?: readonly Allocation[];
    requirementId: string;
  }>): Promise<StoredOutcome>;
  assign(context: core.TrustedOrganizationContext, input: Readonly<{
    assignedInstant: string;
    auditEntryId: string;
    bookingId: string;
    idempotencyKey: string;
    replacementAllocations: readonly Allocation[];
    requirementId: string;
  }>): Promise<StoredOutcome>;
  cancel(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    bookingId: string;
    cancelledInstant: string;
    idempotencyKey: string;
    reason: string | null;
  }>): Promise<StoredOutcome>;
  changePartySize(context: core.TrustedOrganizationContext, input: Readonly<{
    allocations: readonly Allocation[];
    auditEntryId: string;
    bookingId: string;
    changedInstant: string;
    idempotencyKey: string;
    partySize: number;
  }>): Promise<StoredOutcome>;
  create(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    booking: core.BookingStartInput;
    idempotencyKey: string;
  }>): Promise<StoredOutcome>;
  createPublic(
    context: core.TrustedOrganizationContext,
    input: unknown,
  ): Promise<StoredOutcome>;
  changePartySizePublic(
    context: core.TrustedOrganizationContext,
    input: unknown,
  ): Promise<StoredOutcome>;
  cancelPublic(
    context: core.TrustedOrganizationContext,
    input: unknown,
  ): Promise<StoredOutcome>;
  reassign(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    bookingId: string;
    idempotencyKey: string;
    reassignedInstant: string;
    replacementAllocations: readonly Allocation[];
  }>): Promise<StoredOutcome>;
  reject(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    bookingId: string;
    idempotencyKey: string;
    rejectedInstant: string;
  }>): Promise<StoredOutcome>;
  reschedule(context: core.TrustedOrganizationContext, input: Readonly<{
    allocations: readonly Allocation[];
    auditEntryId: string;
    bookingId: string;
    endInstant: string;
    idempotencyKey: string;
    rescheduledInstant: string;
    startInstant: string;
    timeZone: string;
  }>): Promise<StoredOutcome>;
  reschedulePublic(context: core.TrustedOrganizationContext, input: unknown): Promise<StoredOutcome>;
  complete(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    bookingId: string;
    completedInstant: string;
    idempotencyKey: string;
  }>): Promise<StoredOutcome>;
  markNoShow(context: core.TrustedOrganizationContext, input: Readonly<{
    auditEntryId: string;
    bookingId: string;
    idempotencyKey: string;
    noShowInstant: string;
  }>): Promise<StoredOutcome>;
}>;

type BookingServiceFactoryConfig = Readonly<{
  expiredHoldActorPrincipalId?: string;
  dataSource: DataSource;
  retryOptions?: typeormAdapter.InventoryRetryOptions;
  transactionProbe?: (input: Readonly<{
    attempt: number;
    phase: "BEFORE_COMMIT";
  }>) => Promise<void>;
}>;

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  }
  openDataSources.clear();
});

function context(
  organizationId: string,
  principalId: string,
  permissionIds: readonly string[] = [],
) {
  return core.requireOrganizationContext(Object.freeze({
    principal: Object.freeze({ kind: "principal" as const, principalId }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: permissionIds.map((permissionId) => ({ permissionId })),
    requestId: `request-${organizationId}-${principalId}`,
  }));
}

function policy(overrides: Partial<core.BookingLifecyclePolicySnapshot> = {}) {
  return core.createBookingLifecyclePolicySnapshot({
    approvalRequirementId: null,
    paymentRequirementId: null,
    paymentTiming: null,
    assignmentRequirementIds: [],
    cancellationCutoffMinutes: null,
    reschedulingCutoffMinutes: null,
    ...overrides,
  });
}

function allocation(
  bookingAllocationId: string,
  targetId: string,
  quantity = 1,
  startInstant = "2026-07-20T10:00:00.000Z",
  endInstant = "2026-07-20T11:00:00.000Z",
): Allocation {
  return core.createInventoryAllocationInputs([{
    bookingAllocationId,
    resourceRequirementId: null,
    targetKind: "RESOURCE",
    targetId,
    quantity,
    allocationStartInstant: startInstant,
    allocationEndInstant: endInstant,
    timeZone: "UTC",
  }])[0]!;
}

function configuredAllocation(
  bookingAllocationId: string,
  resourceRequirementId: string,
  targetKind: "RESOURCE" | "RESOURCE_POOL",
  targetId: string,
  quantity = 1,
  startInstant = "2026-07-20T10:00:00.000Z",
  endInstant = "2026-07-20T11:00:00.000Z",
): Allocation {
  return core.createInventoryAllocationInputs([{
    bookingAllocationId,
    resourceRequirementId,
    targetKind,
    targetId,
    quantity,
    allocationStartInstant: startInstant,
    allocationEndInstant: endInstant,
    timeZone: "UTC",
  }])[0]!;
}

function assignmentPolicy(
  assignmentPolicyValue: core.AssignmentPolicy,
) {
  return core.createOfferingAssignmentPolicy({
    organizationId: "organization-a",
    serviceOfferingId: "offering-on-demand",
    assignmentPolicy: assignmentPolicyValue,
  });
}

function requirement(
  resourceRequirementId: string,
  overrides: Partial<core.ResourceRequirement> = {},
) {
  return core.createResourceRequirement({
    organizationId: "organization-a",
    resourceRequirementId,
    serviceOfferingId: "offering-on-demand",
    targetKind: "RESOURCE_POOL",
    targetId: "resources",
    resourceCount: 1,
    capacityUnitsPerResource: 1,
    customerSelectionAllowed: true,
    deferredPoolCapacity: 4,
    eligibleResourceIds: ["resource-a", "resource-b"],
    ...overrides,
  });
}

function booking(
  bookingId: string,
  overrides: Partial<core.BookingStartInput> = {},
): core.BookingStartInput {
  return {
    organizationId: "organization-a",
    bookingId,
    serviceOfferingId: "offering-on-demand",
    scopeNodeId: "location",
    createdByPrincipalId: "customer",
    occurrenceId: null,
    bookingSeriesId: null,
    recurrenceId: null,
    startInstant: "2026-07-20T10:00:00.000Z",
    endInstant: "2026-07-20T11:00:00.000Z",
    timeZone: "UTC",
    partySize: 1,
    participantIds: ["customer"],
    policySnapshot: policy(),
    priceSnapshot: { amountMinor: 10_000, currency: "USD" },
    unmetRequirements: [],
    holdExpiresInstant: null,
    externalIdentifiers: {},
    metadata: {},
    createdInstant: "2026-07-16T00:00:00.000Z",
    allocations: [allocation(`${bookingId}-allocation`, "resource-a")],
    ...overrides,
  };
}

function schedule() {
  return core.createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "00:00", endTime: "23:59" }],
    }],
    exceptions: [],
    startIncrementMinutes: 1,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

function serviceFactory(): (input: BookingServiceFactoryConfig) => BookingService {
  const factory = (server as unknown as Record<string, unknown>)
    .createBookingService;
  if (typeof factory !== "function") {
    throw new TypeError("createBookingService export is missing.");
  }
  return factory as (input: BookingServiceFactoryConfig) => BookingService;
}

function useFixedDatabaseTime(dataSource: DataSource, instant: string) {
  const originalCreateQueryRunner = dataSource.createQueryRunner.bind(dataSource);
  let reads = 0;
  dataSource.createQueryRunner = ((mode) => {
    const queryRunner = originalCreateQueryRunner(mode);
    const originalQuery = queryRunner.query.bind(queryRunner);
    queryRunner.query = (async (
      ...arguments_: Parameters<typeof queryRunner.query>
    ) => {
      if (
        arguments_[0]
          === "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS current_time"
      ) {
        reads += 1;
        return [{ current_time: instant }];
      }
      return originalQuery(...arguments_);
    }) as typeof queryRunner.query;
    return queryRunner;
  }) as typeof dataSource.createQueryRunner;
  return () => reads;
}

async function createFixture(options: Readonly<{
  expiredHoldActorPrincipalId?: string;
  publicBookingCreation?: boolean;
}> = {}) {
  const namespace = typeormAdapter.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "booking_transition_",
  });
  const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(
    namespace,
  );
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: false,
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();

  const permissionIds = options.publicBookingCreation ? ["reserbase.booking.create"] : [];
  const customer = context("organization-a", "customer", permissionIds);
  const manager = context("organization-a", "manager");
  const employee = context("organization-a", "employee");
  const outsider = context("organization-a", "outsider");
  const otherOrganization = context("organization-b", "manager");
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  for (const [organizationId, displayName] of [
    ["organization-a", "Organization A"],
    ["organization-b", "Organization B"],
  ] as const) {
    await tenancy.systemOrganizations.insert({
      organizationId,
      displayName,
      state: "ACTIVE",
    });
  }
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "customer", kind: "principal" },
    { principalId: "manager", kind: "principal" },
    { principalId: "employee", kind: "principal" },
    { principalId: "outsider", kind: "principal" },
  ]);
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId: "location",
    kind: "LOCATION",
    displayName: "Location",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId: "other-location",
    kind: "LOCATION",
    displayName: "Other Location",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.scopeHierarchy.createScope(otherOrganization, {
    scopeNodeId: "location",
    kind: "LOCATION",
    displayName: "Other Location",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(manager, {
    membershipId: "manager-membership",
    principalId: "manager",
    roles: ["MANAGER"],
    assignedScopeNodeIds: ["location"],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(customer, {
    membershipId: "customer-membership",
    principalId: "customer",
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: [],
    permissionIds,
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(employee, {
    membershipId: "employee-membership",
    principalId: "employee",
    roles: ["EMPLOYEE"],
    assignedScopeNodeIds: ["location"],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(outsider, {
    membershipId: "outsider-membership",
    principalId: "outsider",
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: [],
    permissionIds: [],
    state: "ACTIVE",
  });
  for (const [activeContext, serviceId] of [
    [customer, "service-a"],
    [otherOrganization, "service-b"],
  ] as const) {
    await tenancy.services.insert(activeContext, {
      serviceId,
      displayName: "Service",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(activeContext, {
      serviceOfferingId: "offering-on-demand",
      serviceId,
      scopeNodeId: "location",
      displayName: "Offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(activeContext, {
      serviceOfferingId: "offering-fixed",
      serviceId,
      scopeNodeId: "location",
      displayName: "Fixed Offering",
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
  }
  for (const resourceId of ["resource-a", "resource-b"]) {
    await tenancy.resources.insert(customer, {
      resourceId,
      primaryScopeNodeId: "location",
      additionalScopeNodeIds: [],
      displayName: resourceId,
      capacity: { state: "VALUE", value: 4 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
  }
  await tenancy.resources.insert(customer, {
    resourceId: "resource-outside-scope",
    primaryScopeNodeId: "other-location",
    additionalScopeNodeIds: [],
    displayName: "Outside resource",
    capacity: { state: "VALUE", value: 4 },
    ownership: { kind: "ORGANIZATION" },
    state: "ACTIVE",
  });
  await tenancy.resourcePools.insert(customer, {
    resourcePoolId: "resources",
    displayName: "Resources",
    resourceIds: ["resource-a", "resource-b"],
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbaseOccurrence").insert({
    organizationId: "organization-a",
    occurrenceId: "occurrence-one",
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    startAt: new Date("2026-07-20T10:00:00.000Z"),
    endAt: new Date("2026-07-20T11:00:00.000Z"),
    timeZone: "UTC",
    state: "PUBLISHED",
    capacityState: "FINITE",
    capacity: 4,
    reservedQuantity: 0,
  });
  const schedules = typeormAdapter.createTypeOrmScheduleRepository(dataSource);
  for (const resourceId of [
    "resource-a",
    "resource-b",
    "resource-outside-scope",
  ]) {
    await schedules.replace(
      customer,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
      schedule(),
    );
  }
  for (const offeringId of ["offering-fixed", "offering-on-demand"]) {
    await schedules.replace(
      customer,
      core.createScheduleOwnerReference({ kind: "OFFERING", ownerId: offeringId }),
      schedule(),
    );
  }
  const databaseTimeReads = useFixedDatabaseTime(
    dataSource,
    "2026-07-16T00:00:00.000Z",
  );
  return {
    audit: typeormAdapter.createTypeOrmAuditRepository(dataSource),
    customer,
    dataSource,
    databaseTimeReads,
    employee,
    manager,
    otherOrganization,
    outsider,
    requirements: typeormAdapter.createTypeOrmResourceRequirementRepository(
      dataSource,
    ),
    service: serviceFactory()({ dataSource, ...options }),
  };
}

function body(outcome: StoredOutcome) {
  return outcome.payload as Readonly<Record<string, unknown>>;
}

test("uses the locked hold deadline for a backdated approval", async () => {
  const fixture = await createFixture();
  const bookingId = "expired-before-approval";
  const holdExpiresInstant = "2026-07-16T00:00:00.000Z";
  await fixture.service.create(fixture.customer, {
    auditEntryId: "audit-expiring-hold",
    idempotencyKey: "create-expiring-hold",
    booking: booking(bookingId, {
      allocations: [],
      createdInstant: "2026-07-15T23:50:00.000Z",
      holdExpiresInstant,
      policySnapshot: policy({ approvalRequirementId: "approval" }),
      unmetRequirements: ["approval"],
    }),
  });
  await expect(fixture.service.approve(fixture.manager, {
    approvedInstant: "2026-07-15T23:59:00.000Z",
    auditEntryId: "audit-expired-approval",
    bookingId,
    idempotencyKey: "approve-expired-hold",
    requirementId: "approval",
  })).rejects.toThrow("Booking hold has expired.");
  await expect(fixture.dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
    organizationId: "organization-a", bookingId,
  })).resolves.toMatchObject({
    status: "HOLD", holdExpiresAt: new Date(holdExpiresInstant), unmetRequirements: '["approval"]',
  });
  await expect(fixture.dataSource.getRepository("ReserbaseOutboxRecord").countBy({
    eventType: "booking.approved", aggregateId: bookingId,
  })).resolves.toBe(0);
});

test("releases each expired hold allocation using its committed interval", async () => {
  const fixture = await createFixture();
  const bookingId = "expired-with-different-allocations";
  await fixture.service.create(fixture.customer, {
    auditEntryId: "audit-expiring-allocations",
    idempotencyKey: "create-expiring-allocations",
    booking: booking(bookingId, {
      allocations: [
        allocation("early-resource", "resource-a", 2, "2026-07-20T09:40:00.000Z", "2026-07-20T11:00:00.000Z"),
        allocation("late-resource", "resource-b", 1, "2026-07-20T10:00:00.000Z", "2026-07-20T11:30:00.000Z"),
      ],
      createdInstant: "2026-07-15T23:50:00.000Z",
      holdExpiresInstant: "2026-07-16T00:00:00.000Z",
    }),
  });
  await expect(typeormAdapter.createTypeOrmMaintenanceJobRepository(fixture.dataSource, { actorPrincipalId: "manager" })
    .expireBookingHolds({ batchSize: 10 })).resolves.toMatchObject({ affected: 1 });
  const releases = await fixture.dataSource.getRepository("ReserbaseOutboxRecord").findBy({
    aggregateId: bookingId, eventType: "waitlist.promotion.requested",
  });
  expect(releases.map(({ payload }) => JSON.parse(payload))).toEqual(expect.arrayContaining([
    expect.objectContaining({ releasedQuantity: 2, target: expect.objectContaining({
      startInstant: "2026-07-20T09:40:00.000Z", endInstant: "2026-07-20T11:00:00.000Z",
      resourcePreferences: [{ targetKind: "RESOURCE", targetId: "resource-a" }],
    }) }),
    expect.objectContaining({ releasedQuantity: 1, target: expect.objectContaining({
      startInstant: "2026-07-20T10:00:00.000Z", endInstant: "2026-07-20T11:30:00.000Z",
      resourcePreferences: [{ targetKind: "RESOURCE", targetId: "resource-b" }],
    }) }),
  ]));
  expect(releases).toHaveLength(2);
});

test.each([
  { assignment: "ASSIGN_AT_APPROVAL", selectPool: false, targetKind: "RESOURCE_POOL", targetId: "resources", status: "PENDING" },
  { assignment: "ASSIGN_AT_APPROVAL", selectPool: true, targetKind: "RESOURCE_POOL", targetId: "resources", status: "PENDING" },
  { assignment: "ASSIGN_AT_HOLD", selectPool: false, targetKind: "RESOURCE", targetId: "resource-b", status: "CONFIRMED" },
] as const)("reschedules $assignment with explicit pool selection $selectPool without changing the target", async ({ assignment, selectPool, targetKind, targetId, status }) => {
  const fixture = await createFixture();
  await fixture.requirements.replace(fixture.customer, assignmentPolicy(assignment), [requirement("resource")]);
  const bookingId = "reschedule-assigned-target";
  await fixture.service.create(fixture.customer, {
    auditEntryId: "audit-assigned-target",
    idempotencyKey: "create-assigned-target",
    booking: booking(bookingId, {
      allocations: [configuredAllocation("assigned-target", "resource", targetKind, targetId)],
      policySnapshot: policy({ assignmentPolicy: assignment, assignmentRequirementIds: ["resource"] }),
      unmetRequirements: ["resource"],
    }),
  });
  const startInstant = "2026-07-21T10:00:00.000Z";
  const endInstant = "2026-07-21T11:00:00.000Z";
  await expect(fixture.service.reschedulePublic(fixture.customer, {
    bookingId,
    idempotencyKey: "reschedule-assigned-target",
    requestedTime: { kind: "ON_DEMAND", startInstant, endInstant, timeZone: "UTC" },
    resourceSelections: selectPool ? [{ requirementId: "resource", targetKind, targetId }] : [],
  })).resolves.toMatchObject({ payload: { status, startInstant, endInstant } });
  await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation").findOneByOrFail({ bookingId }))
    .resolves.toMatchObject({ targetKind, targetId, allocationStartAt: new Date(startInstant), allocationEndAt: new Date(endInstant) });
});

async function insertOccurrence(
  dataSource: DataSource,
  input: Readonly<{
    capacity: number | null;
    capacityState: "FINITE" | "UNLIMITED";
    occurrenceId: string;
    reservedQuantity: number | null;
    startInstant?: string;
    endInstant?: string;
    state: "CLOSED" | "PUBLISHED";
  }>,
) {
  await dataSource.getRepository("ReserbaseOccurrence").insert({
    organizationId: "organization-a",
    occurrenceId: input.occurrenceId,
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    startAt: new Date(input.startInstant ?? "2026-07-20T10:00:00.000Z"),
    endAt: new Date(input.endInstant ?? "2026-07-20T11:00:00.000Z"),
    timeZone: "UTC",
    state: input.state,
    capacityState: input.capacityState,
    capacity: input.capacity,
    reservedQuantity: input.reservedQuantity,
  });
}

describe("transactional booking transitions", () => {
  test("snapshots the configured refund policy on a public booking", async () => {
    const { customer, dataSource, service } = await createFixture({ publicBookingCreation: true });
    const policies = typeormAdapter.createTypeOrmTenancyRepositories(dataSource)
      .policyAssignments;
    const owner = { organizationId: "organization-a", kind: "OFFERING" as const, ownerId: "offering-fixed" };
    await policies.put(customer, {
      owner, policyKey: "refundPolicy", value: { state: "VALUE", value: { mode: "FULL_OR_PARTIAL" } },
    });
    const created = await service.createPublic(customer, {
      serviceOfferingId: "offering-fixed",
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-one" },
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "refund-policy-public-booking",
    });
    await policies.put(customer, {
      owner, policyKey: "refundPolicy", value: { state: "VALUE", value: { mode: "NONE" } },
    });
    const committed = await dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
      organizationId: "organization-a", bookingId: body(created).bookingId,
    });
    expect(JSON.parse(String(committed.policySnapshot)).refundPolicy).toEqual({ mode: "FULL_OR_PARTIAL" });
  });
  test("derives a booking create command from current transaction state", async () => {
    const fixture = await createFixture({ publicBookingCreation: true });
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("ASSIGN_AT_HOLD"),
      [requirement("resource", {
        targetKind: "RESOURCE",
        targetId: "resource-a",
        deferredPoolCapacity: null,
        eligibleResourceIds: [],
      })],
    );

    const result = await fixture.service.createPublic(fixture.customer, {
      serviceOfferingId: "offering-on-demand",
      requestedTime: {
        kind: "ON_DEMAND",
        startInstant: "2026-07-20T10:00:00.000Z",
        endInstant: "2026-07-20T11:00:00.000Z",
        timeZone: "UTC",
      },
      partySize: 1,
      participantIds: [],
      resourceSelections: [{
        requirementId: "resource",
        targetKind: "RESOURCE",
        targetId: "resource-a",
      }],
      idempotencyKey: "public-create",
    });

    expect(result).toMatchObject({
      category: "CREATED",
      payload: { status: "CONFIRMED" },
    });
    const row = await fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ organizationId: "organization-a" });
    expect(row).toMatchObject({
      createdByPrincipalId: "customer",
      priceSnapshot: "null",
      serviceOfferingId: "offering-on-demand",
    });
    expect(JSON.parse(row.participantIds)).toEqual(["customer"]);
    await expect(fixture.service.cancelPublic(fixture.customer, {
      bookingId: row.bookingId,
      reason: "public cancellation",
      idempotencyKey: "public-cancel",
    })).resolves.toMatchObject({ payload: { status: "CANCELLED" } });
  });

  test("enforces offering schedule exceptions without resource requirements", async () => {
    const { customer, dataSource, service } = await createFixture({ publicBookingCreation: true });
    const serviceOfferingId = "offering-on-demand";
    await typeormAdapter.createTypeOrmScheduleRepository(dataSource).replace(
      customer,
      core.createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }),
      core.createSchedule({
        ...schedule(),
        exceptions: [{ localDate: "2026-07-20", intervals: [] }],
      }),
    );
    const command = {
      serviceOfferingId,
      requestedTime: {
        kind: "ON_DEMAND" as const,
        startInstant: "2026-07-20T10:00:00.000Z",
        endInstant: "2026-07-20T11:00:00.000Z",
        timeZone: "UTC",
      },
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "closed-offering",
    };
    await expect(service.createPublic(customer, command))
      .rejects.toMatchObject({ code: "SCHEDULE_NOT_AVAILABLE" });
    await expect(dataSource.getRepository("ReserbaseBooking").count()).resolves.toBe(0);
    await expect(service.createPublic(customer, {
      ...command,
      requestedTime: {
        ...command.requestedTime,
        startInstant: "2026-07-21T10:00:00.000Z",
        endInstant: "2026-07-21T11:00:00.000Z",
      },
    })).resolves.toMatchObject({ category: "CREATED" });
  });

  test("loads public schedule rules and exceptions in one transaction", async () => {
    const { customer, dataSource } = await createFixture();
    const owner = core.createScheduleOwnerReference({ kind: "OFFERING", ownerId: "offering-on-demand" });
    const replacement = core.createSchedule({
      ...schedule(),
      exceptions: [{ localDate: "2026-07-20", intervals: [] }],
    });
    await typeormAdapter.createTypeOrmScheduleRepository(dataSource).replace(customer, owner, replacement);
    const transaction = vi.spyOn(dataSource, "transaction");
    try {
      await expect(typeormAdapter.createTypeOrmPublicScheduleAvailabilityRepository(dataSource)
        .readSchedule(core.createOrganizationOperationScope(customer), owner)).resolves.toEqual(replacement);
      expect(transaction).toHaveBeenCalledTimes(1);
    } finally {
      transaction.mockRestore();
    }
  });

  test("checks availability and books resources in different local guard dates", async () => {
    const { customer, dataSource, requirements, service } = await createFixture({ publicBookingCreation: true });
    const serviceOfferingId = "offering-on-demand";
    await requirements.replace(customer, assignmentPolicy("ASSIGN_AT_HOLD"), [
      requirement("both-resources", { resourceCount: 2 }),
    ]);
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(dataSource);
    await schedules.replace(
      customer,
      core.createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }),
      core.createSchedule({
        ...schedule(),
        rules: [{ weekdays: [1], intervals: [{ startTime: "07:00", endTime: "08:00" }] }],
      }),
    );
    await schedules.replace(
      customer,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "resource-b" }),
      core.createSchedule({ ...schedule(), timeZone: "Pacific/Honolulu" }),
    );
    const startInstant = "2026-07-20T07:00:00.000Z";
    const endInstant = "2026-07-20T08:00:00.000Z";
    await expect(typeormAdapter.createTypeOrmPublicScheduleAvailabilityRepository(dataSource)
      .readAvailability(core.createOrganizationOperationScope(customer), {
        serviceOfferingId,
        startLocalDate: "2026-07-20", endLocalDate: "2026-07-20", durationMinutes: 60,
      })).resolves.toContainEqual(expect.objectContaining({ startInstant, endInstant }));
    const result = await service.createPublic(customer, {
      serviceOfferingId,
      requestedTime: { kind: "ON_DEMAND", startInstant, endInstant, timeZone: "UTC" },
      partySize: 1, participantIds: [], resourceSelections: [], idempotencyKey: "different-local-dates",
    });
    const bookingId = body(result).bookingId;
    await expect(dataSource.getRepository("ReserbaseBooking").findOneBy({ bookingId }))
      .resolves.toMatchObject({ timeZone: "UTC" });
    await expect(dataSource.getRepository("ReserbaseBookingAllocation").find({
      where: { bookingId }, order: { targetId: "ASC" },
    })).resolves.toMatchObject([
      { targetId: "resource-a", timeZone: "UTC" },
      { targetId: "resource-b", timeZone: "Pacific/Honolulu" },
    ]);
    await expect(dataSource.getRepository("ReserbaseInventoryGuard").find({ order: { targetId: "ASC" } }))
      .resolves.toMatchObject([
        { targetId: "resource-a", localDate: "2026-07-20" },
        { targetId: "resource-b", localDate: "2026-07-19" },
      ]);
  });

  test("preserves committed buffers through public party-size changes and conflicts", async () => {
    const { customer, dataSource, requirements, service } = await createFixture({ publicBookingCreation: true });
    await requirements.replace(customer, assignmentPolicy("ASSIGN_AT_HOLD"), [
      requirement("buffered-room", {
        targetKind: "RESOURCE",
        targetId: "resource-a",
        deferredPoolCapacity: null,
        eligibleResourceIds: [],
        capacityUnitBasis: "PER_PARTICIPANT",
      }),
    ]);
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(dataSource);
    const resource = core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "resource-a" });
    await schedules.replace(customer, resource, core.createSchedule({
      ...schedule(), setupBufferMinutes: 10, cleanupBufferMinutes: 20,
    }));
    const selection = [{
      requirementId: "buffered-room", targetKind: "RESOURCE" as const, targetId: "resource-a",
    }];
    async function book(startAt: string, endAt: string, partySize: number, key: string) {
      return String(body(await service.createPublic(customer, {
        serviceOfferingId: "offering-on-demand",
        requestedTime: { kind: "ON_DEMAND", startInstant: startAt, endInstant: endAt, timeZone: "UTC" },
        partySize, participantIds: [], resourceSelections: selection, idempotencyKey: key,
      })).bookingId);
    }
    const bookingId = await book("2026-07-20T10:00:00.000Z", "2026-07-20T11:00:00.000Z", 1, "buffered-booking");
    const competingId = await book("2026-07-20T11:00:00.000Z", "2026-07-20T12:00:00.000Z", 3, "buffered-competitor");
    const allocations = dataSource.getRepository("ReserbaseBookingAllocation");
    const bookings = dataSource.getRepository("ReserbaseBooking");
    const read = () => allocations.findOneByOrFail({ bookingId });
    const range = {
      allocationStartAt: new Date("2026-07-20T09:50:00.000Z"),
      allocationEndAt: new Date("2026-07-20T11:20:00.000Z"),
      targetId: "resource-a",
    };
    await expect(read()).resolves.toMatchObject({ ...range, quantity: 1 });

    await schedules.replace(customer, resource, schedule());
    const original = await read();
    const countBefore = await dataSource.getRepository("ReserbaseOutboxRecord").count();
    await expect(service.changePartySizePublic(customer, {
      bookingId, partySize: 2, resourceSelections: selection, idempotencyKey: "blocked-buffered-growth",
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(read()).resolves.toEqual(original);
    await expect(bookings.findOneByOrFail({ bookingId })).resolves.toMatchObject({ partySize: 1 });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").count()).resolves.toBe(countBefore);

    await service.cancelPublic(customer, { bookingId: competingId, reason: null, idempotencyKey: "cancel-buffer-competitor" });
    for (const partySize of [2, 1]) {
      await expect(service.changePartySizePublic(customer, {
        bookingId, partySize, resourceSelections: [], idempotencyKey: `buffered-party-size-${partySize}`,
      })).resolves.toMatchObject({ payload: { partySize } });
      await expect(read()).resolves.toMatchObject({ ...range, quantity: partySize });
    }
  });

  test("books an available pool alternative when the first resource is occupied", async () => {
    const fixture = await createFixture({ publicBookingCreation: true });
    const serviceOfferingId = "offering-on-demand";
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("ASSIGN_AT_HOLD"),
      [requirement("resource", { capacityUnitsPerResource: 4 })],
    );
    await typeormAdapter.createTypeOrmScheduleRepository(fixture.dataSource).replace(
      fixture.customer,
      core.createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }),
      core.createSchedule({
        ...schedule(),
        rules: [{
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          intervals: [{ startTime: "10:00", endTime: "11:00" }],
        }],
      }),
    );
    const startInstant = "2026-07-20T10:00:00.000Z";
    const command = {
      serviceOfferingId,
      requestedTime: {
        kind: "ON_DEMAND",
        startInstant,
        endInstant: "2026-07-20T11:00:00.000Z",
        timeZone: "UTC",
      },
      partySize: 1,
      participantIds: [],
    };
    const pinned = {
      ...command,
      resourceSelections: [{
        requirementId: "resource",
        targetKind: "RESOURCE",
        targetId: "resource-a",
      }],
    };
    await expect(fixture.service.createPublic(fixture.customer, {
      ...pinned,
      idempotencyKey: "first-resource",
    })).resolves.toMatchObject({ category: "CREATED" });
    await expect(fixture.service.createPublic(fixture.customer, {
      ...pinned,
      idempotencyKey: "pinned-full-resource",
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    const availability = typeormAdapter.createTypeOrmPublicScheduleAvailabilityRepository(
      fixture.dataSource,
    );
    await expect(availability.readAvailability(
      core.createOrganizationOperationScope(fixture.customer),
      {
        serviceOfferingId,
        startLocalDate: "2026-07-20",
        endLocalDate: "2026-07-20",
        durationMinutes: 60,
        displayTimeZone: "UTC",
      },
    )).resolves.toEqual([expect.objectContaining({ startInstant })]);
    const booked = await fixture.service.createPublic(fixture.customer, {
      ...command,
      resourceSelections: [],
      idempotencyKey: "any-resource",
    });
    expect(booked).toMatchObject({ category: "CREATED" });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation").findOneBy({
      bookingId: body(booked).bookingId,
    })).resolves.toMatchObject({ targetId: "resource-b" });
  });

  test("participant-based capacity follows public booking party size and atomic changes", async () => {
    const fixture = await createFixture({ publicBookingCreation: true });
    const serviceOfferingId = "offering-on-demand";
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("ASSIGN_AT_HOLD"),
      [requirement("admission", {
        targetKind: "RESOURCE",
        targetId: "resource-a",
        deferredPoolCapacity: null,
        eligibleResourceIds: [],
        capacityUnitBasis: "PER_PARTICIPANT",
      })],
    );
    await typeormAdapter.createTypeOrmScheduleRepository(fixture.dataSource).replace(
      fixture.customer,
      core.createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }),
      schedule(),
    );
    const command = {
      serviceOfferingId,
      requestedTime: {
        kind: "ON_DEMAND" as const,
        startInstant: "2026-07-20T10:00:00.000Z",
        endInstant: "2026-07-20T11:00:00.000Z",
        timeZone: "UTC",
      },
      participantIds: [],
      resourceSelections: [],
    };
    const first = await fixture.service.createPublic(fixture.customer, {
      ...command, partySize: 3, idempotencyKey: "museum-party-three",
    });
    const bookingId = body(first).bookingId as string;
    const allocations = fixture.dataSource.getRepository("ReserbaseBookingAllocation");
    await expect(allocations.findOneByOrFail({ bookingId })).resolves.toMatchObject({ quantity: 3 });
    await expect(fixture.service.createPublic(fixture.customer, {
      ...command, partySize: 2, idempotencyKey: "museum-overlap",
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(fixture.service.changePartySizePublic(fixture.customer, {
      bookingId, partySize: 2, resourceSelections: [], idempotencyKey: "museum-shrink",
    })).resolves.toMatchObject({ payload: { partySize: 2 } });
    await expect(allocations.findOneByOrFail({ bookingId })).resolves.toMatchObject({ quantity: 2 });
    const second = await fixture.service.createPublic(fixture.customer, {
      ...command, partySize: 2, idempotencyKey: "museum-fits",
    });
    expect(second).toMatchObject({ payload: { status: "CONFIRMED" } });
    await expect(fixture.service.changePartySizePublic(fixture.customer, {
      bookingId, partySize: 3, resourceSelections: [], idempotencyKey: "museum-grow",
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(allocations.findOneByOrFail({ bookingId })).resolves.toMatchObject({ quantity: 2 });
  });

  test("automatically assigns an active pool resource associated with the offering scope", async () => {
    const fixture = await createFixture({ publicBookingCreation: true });
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("ASSIGN_AT_HOLD"),
      [requirement("resource", { customerSelectionAllowed: false })],
    );
    const organizationId = "organization-a";
    const resources = fixture.dataSource.getRepository("ReserbaseResource");
    await resources.update(
      { organizationId, resourceId: "resource-a" },
      { state: "INACTIVE" },
    );
    await resources.update(
      { organizationId, resourceId: "resource-b" },
      { primaryScopeNodeId: "other-location" },
    );
    await fixture.dataSource.getRepository("ReserbaseResourceScopeAssignment").insert({
      organizationId,
      resourceId: "resource-b",
      scopeNodeId: "location",
    });
    const booked = await fixture.service.createPublic(fixture.customer, {
      serviceOfferingId: "offering-on-demand",
      requestedTime: {
        kind: "ON_DEMAND",
        startInstant: "2026-07-20T10:00:00.000Z",
        endInstant: "2026-07-20T11:00:00.000Z",
        timeZone: "UTC",
      },
      partySize: 1,
      participantIds: [],
      resourceSelections: [{
        requirementId: "resource",
        targetKind: "RESOURCE_POOL",
        targetId: "resources",
      }],
      idempotencyKey: "automatic-resource",
    });
    expect(booked).toMatchObject({ category: "CREATED" });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation").findOneBy({
      organizationId,
      bookingId: body(booked).bookingId,
    })).resolves.toMatchObject({ targetId: "resource-b" });
  });

  test("creates a fixed-occurrence booking without resource requirements", async () => {
    const fixture = await createFixture({ publicBookingCreation: true });

    await expect(fixture.service.createPublic(fixture.customer, {
      serviceOfferingId: "offering-fixed",
      requestedTime: {
        kind: "FIXED_OCCURRENCE",
        occurrenceId: "occurrence-one",
      },
      partySize: 2,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "public-fixed-without-resources",
    })).resolves.toMatchObject({
      category: "CREATED",
      payload: { status: "CONFIRMED" },
    });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .count()).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-one",
      })).resolves.toMatchObject({ reservedQuantity: 2 });
    const outbox = await fixture.dataSource.getRepository("ReserbaseOutboxRecord").find();
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      eventType: "booking.created",
      jobId: "delivery.booking-domain-event",
      organizationId: "organization-a",
      state: "AVAILABLE",
    });
  });

  test("rolls back a booking outbox fragment with the surrounding transaction", async () => {
    const fixture = await createFixture();
    const service = serviceFactory()({
      dataSource: fixture.dataSource,
      async transactionProbe() { throw new Error("booking rollback probe"); },
    });
    const input = {
      auditEntryId: "audit-booking-outbox-rollback",
      booking: booking("booking-outbox-rollback"),
      idempotencyKey: "booking-outbox-rollback",
    } as const;
    await expect(service.create(fixture.customer, input)).rejects.toThrow("booking rollback probe");
    await expect(fixture.dataSource.getRepository("ReserbaseBooking").countBy({ bookingId: "booking-outbox-rollback" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseAuditEntry").countBy({ auditEntryId: input.auditEntryId })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord").countBy({ operation: "booking.create", organizationId: "organization-a" })).resolves.toBe(0);
    await expect(fixture.dataSource.getRepository("ReserbaseOutboxRecord").countBy({ eventId: input.auditEntryId })).resolves.toBe(0);
  });

  test("retries a booking transaction with one stable outbox event and preserves it on replay", async () => {
    const fixture = await createFixture();
    let probes = 0;
    const service = serviceFactory()({
      dataSource: fixture.dataSource,
      retryOptions: {
        baseDelayMilliseconds: 0,
        delay: async () => undefined,
        random: () => 0,
      },
      async transactionProbe({ attempt }) {
        probes += 1;
        if (attempt === 1) {
          throw Object.assign(new Error("serialization failure"), { code: "40001" });
        }
      },
    });
    const input = {
      auditEntryId: "audit-booking-outbox-retry",
      booking: booking("booking-outbox-retry"),
      idempotencyKey: "booking-outbox-retry",
    } as const;
    const created = await service.create(fixture.customer, input);
    expect(probes).toBe(2);
    await expect(service.create(fixture.customer, input)).resolves.toEqual(created);
    await expect(fixture.dataSource.getRepository("ReserbaseOutboxRecord").findBy({ eventId: input.auditEntryId })).resolves.toEqual([
      expect.objectContaining({ eventId: input.auditEntryId, aggregateId: "booking-outbox-retry", eventType: "booking.created" }),
    ]);
  });

  test.each([
    ["booking permission", { permissionIds: [] }],
    ["active membership", { state: "INACTIVE" }],
  ] as const)("rechecks %s before preparing a public booking retry", async (_authority, change) => {
    const { customer, dataSource } = await createFixture({ publicBookingCreation: true });
    const membership = { organizationId: customer.organizationId, membershipId: "customer-membership" };
    const memberships = dataSource.getRepository("ReserbaseMembership");
    const preparePublicCreation = vi.fn(async () => undefined);
    let retried = false;
    const service = server.createBookingService({
      dataSource,
      preparePublicCreation,
      retryOptions: {
        baseDelayMilliseconds: 0,
        async delay() {
          await memberships.update(membership, change);
          retried = true;
        },
      },
      async transactionProbe({ attempt }) {
        if (attempt === 1 && !retried) {
          throw Object.assign(new Error("serialization failure"), { code: "40001" });
        }
      },
    });
    const command = {
      serviceOfferingId: "offering-fixed",
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-one" },
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "public-booking-retry",
    } as const;

    await expect(service.createPublic(customer, command))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    expect(retried).toBe(true);
    expect(preparePublicCreation).toHaveBeenCalledTimes(1);
    await expect(dataSource.getRepository("ReserbaseBooking").count()).resolves.toBe(0);
    await expect(dataSource.getRepository("ReserbaseIdempotencyRecord").count()).resolves.toBe(0);
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").count()).resolves.toBe(0);

    await memberships.update(membership, { state: "ACTIVE", permissionIds: ["reserbase.booking.create"] });
    await expect(service.createPublic(context(customer.organizationId, "customer"), command))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    const created = await service.createPublic(customer, command);
    expect(created.category).toBe("CREATED");
    await expect(service.createPublic(customer, command)).resolves.toEqual(created);
    await memberships.update(membership, change);
    await expect(service.createPublic(customer, command))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    expect(preparePublicCreation).toHaveBeenCalledTimes(2);
  });

  test("rejects, completes, and marks no-show through domain transitions", async () => {
    const fixture = await createFixture();
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-create-rejected",
      booking: booking("rejected", {
        policySnapshot: policy({ approvalRequirementId: "approval" }),
        unmetRequirements: ["approval"],
      }),
      idempotencyKey: "create-rejected",
    });
    await expect(fixture.service.reject(fixture.manager, {
      auditEntryId: "audit-reject",
      bookingId: "rejected",
      idempotencyKey: "reject",
      rejectedInstant: "2026-07-16T00:01:00.000Z",
    })).resolves.toMatchObject({ payload: { status: "REJECTED" } });

    for (const bookingId of ["completed", "no-show"] as const) {
      await fixture.service.create(fixture.customer, {
        auditEntryId: `audit-create-${bookingId}`,
        booking: booking(bookingId),
        idempotencyKey: `create-${bookingId}`,
      });
    }
    await expect(fixture.service.complete(fixture.manager, {
      auditEntryId: "audit-complete",
      bookingId: "completed",
      completedInstant: "2026-07-20T11:01:00.000Z",
      idempotencyKey: "complete",
    })).resolves.toMatchObject({ payload: { status: "COMPLETED" } });
    await expect(fixture.service.markNoShow(fixture.manager, {
      auditEntryId: "audit-no-show",
      bookingId: "no-show",
      idempotencyKey: "no-show",
      noShowInstant: "2026-07-20T11:01:00.000Z",
    })).resolves.toMatchObject({ payload: { status: "NO_SHOW" } });

    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ bookingId: "completed" })).resolves.toBe(1);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ bookingId: "no-show" })).resolves.toBe(1);
    await expect(fixture.audit.list(fixture.customer)).resolves.toHaveLength(6);
  });

  test("creates, approves, assigns, reassigns, reschedules, and changes party size", async () => {
    const fixture = await createFixture();
    const pendingApproval = booking("pending-approval", {
      policySnapshot: policy({ approvalRequirementId: "approval" }),
      unmetRequirements: ["approval"],
    });
    await expect(fixture.service.create(fixture.customer, {
      auditEntryId: "audit-create-approval",
      booking: pendingApproval,
      idempotencyKey: "create-approval",
    })).resolves.toMatchObject({ category: "CREATED" });
    await expect(fixture.service.approve(fixture.manager, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-approve",
      bookingId: "pending-approval",
      idempotencyKey: "approve",
      requirementId: "approval",
    })).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });

    const pendingAssignment = booking("pending-assignment", {
      allocations: [],
      policySnapshot: policy({ assignmentRequirementIds: ["assignment"] }),
      unmetRequirements: ["assignment"],
    });
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-create-assignment",
      booking: pendingAssignment,
      idempotencyKey: "create-assignment",
    });
    await expect(fixture.service.assign(fixture.manager, {
      assignedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-assign",
      bookingId: "pending-assignment",
      idempotencyKey: "assign",
      replacementAllocations: [allocation(
        "pending-assignment-resource",
        "resource-a",
      )],
      requirementId: "assignment",
    })).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });

    await expect(fixture.service.reassign(fixture.manager, {
      auditEntryId: "audit-reassign",
      bookingId: "pending-assignment",
      idempotencyKey: "reassign",
      reassignedInstant: "2026-07-16T00:02:00.000Z",
      replacementAllocations: [allocation(
        "pending-assignment-reassigned",
        "resource-b",
      )],
    })).resolves.toMatchObject({
      payload: { allocationIds: ["pending-assignment-reassigned"] },
    });

    await expect(fixture.service.reschedule(fixture.manager, {
      allocations: [allocation(
        "pending-assignment-rescheduled",
        "resource-b",
        1,
        "2026-07-21T10:00:00.000Z",
        "2026-07-21T11:00:00.000Z",
      )],
      auditEntryId: "audit-reschedule",
      bookingId: "pending-assignment",
      endInstant: "2026-07-21T11:00:00.000Z",
      idempotencyKey: "reschedule",
      rescheduledInstant: "2026-07-16T00:03:00.000Z",
      startInstant: "2026-07-21T10:00:00.000Z",
      timeZone: "UTC",
    })).resolves.toMatchObject({
      payload: { startInstant: "2026-07-21T10:00:00.000Z" },
    });

    for (const [partySize, quantity, key, changedInstant] of [
      [3, 3, "increase", "2026-07-16T00:04:00.000Z"],
      [1, 1, "decrease", "2026-07-16T00:05:00.000Z"],
    ] as const) {
      const outcome = await fixture.service.changePartySize(fixture.customer, {
        allocations: [allocation(
          `pending-assignment-${key}`,
          "resource-b",
          quantity,
          "2026-07-21T10:00:00.000Z",
          "2026-07-21T11:00:00.000Z",
        )],
        auditEntryId: `audit-${key}`,
        bookingId: "pending-assignment",
        changedInstant,
        idempotencyKey: key,
        partySize,
      });
      expect(body(outcome).partySize).toBe(partySize);
    }
    await expect(fixture.audit.list(fixture.customer)).resolves.toHaveLength(8);
    expect(fixture.databaseTimeReads()).toBeGreaterThan(0);
  });

  test("replays cancellation and rejects conflicting key reuse without another mutation", async () => {
    const fixture = await createFixture();
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-create-cancel",
      booking: booking("cancelled-booking"),
      idempotencyKey: "create-cancel",
    });
    await expect(fixture.service.cancel(fixture.customer, {
      auditEntryId: "audit-create-cancel",
      bookingId: "cancelled-booking",
      cancelledInstant: "2026-07-16T00:00:30.000Z",
      idempotencyKey: "cancel-audit-failure",
      reason: null,
    })).rejects.toBeInstanceOf(Error);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "cancelled-booking" })).resolves
      .toMatchObject({ status: "CONFIRMED" });
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(1);
    const input = {
      auditEntryId: "audit-cancel",
      bookingId: "cancelled-booking",
      cancelledInstant: "2026-07-16T00:01:00.000Z",
      idempotencyKey: "cancel-key",
      reason: "customer request",
    } as const;
    const first = await fixture.service.cancel(fixture.customer, input);
    const replay = await fixture.service.cancel(fixture.customer, input);
    expect(replay).toEqual(first);
    await expect(fixture.service.cancel(fixture.customer, {
      ...input,
      reason: "different",
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ bookingId: "cancelled-booking" })).resolves.toBe(1);
    await expect(fixture.audit.list(fixture.customer)).resolves.toHaveLength(2);
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(2);
  });

  test("keeps original inventory, audit, and idempotency state after failed replacements", async () => {
    const fixture = await createFixture();
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-create-original",
      booking: booking("original"),
      idempotencyKey: "create-original",
    });
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-create-blocker",
      booking: booking("blocker", {
        allocations: [allocation("blocker-allocation", "resource-b", 4)],
      }),
      idempotencyKey: "create-blocker",
    });
    const beforeAudit = await fixture.audit.list(fixture.customer);
    const beforeKeys = await fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).count();
    await expect(fixture.service.reassign(fixture.manager, {
      auditEntryId: "audit-failed-reassign",
      bookingId: "original",
      idempotencyKey: "failed-reassign",
      reassignedInstant: "2026-07-16T00:01:00.000Z",
      replacementAllocations: [allocation(
        "failed-replacement",
        "resource-b",
      )],
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(fixture.service.changePartySize(fixture.customer, {
      allocations: [allocation("failed-party-size", "resource-a", 5)],
      auditEntryId: "audit-failed-party-size",
      bookingId: "original",
      changedInstant: "2026-07-16T00:02:00.000Z",
      idempotencyKey: "failed-party-size",
      partySize: 5,
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    const allocations = await fixture.dataSource.getRepository(
      "ReserbaseBookingAllocation",
    ).findBy({ bookingId: "original" });
    expect(allocations).toMatchObject([{
      bookingAllocationId: "original-allocation",
      targetId: "resource-a",
      quantity: 1,
    }]);
    await expect(fixture.audit.list(fixture.customer)).resolves.toHaveLength(
      beforeAudit.length,
    );
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(beforeKeys);
  });

  test("fails approval without an available concrete assignment and hides unauthorized authority", async () => {
    const fixture = await createFixture();
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-create-deferred",
      booking: booking("deferred", {
        allocations: [],
        policySnapshot: policy({
          approvalRequirementId: "approval",
          assignmentRequirementIds: ["assignment"],
          assignmentPolicy: "ASSIGN_AT_APPROVAL",
        }),
        unmetRequirements: ["approval", "assignment"],
      }),
      idempotencyKey: "create-deferred",
    });
    await expect(fixture.service.approve(fixture.manager, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-failed-approval",
      bookingId: "deferred",
      idempotencyKey: "failed-approval",
      requirementId: "approval",
    })).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-create-approval-blocker",
      booking: booking("approval-blocker", {
        allocations: [allocation(
          "approval-blocker-allocation",
          "resource-a",
          4,
        )],
      }),
      idempotencyKey: "create-approval-blocker",
    });
    await expect(fixture.service.approve(fixture.manager, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-unavailable-approval",
      bookingId: "deferred",
      idempotencyKey: "unavailable-approval",
      replacementAllocations: [allocation(
        "deferred-concrete-allocation",
        "resource-a",
      )],
      requirementId: "approval",
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    for (const activeContext of [fixture.outsider, fixture.otherOrganization]) {
      await expect(fixture.service.reassign(activeContext, {
        auditEntryId: `audit-hidden-${activeContext.organizationId}`,
        bookingId: "deferred",
        idempotencyKey: `hidden-${activeContext.organizationId}`,
        reassignedInstant: "2026-07-16T00:02:00.000Z",
        replacementAllocations: [allocation("hidden", "resource-a")],
      })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    }
    await expect(fixture.service.reassign(fixture.manager, {
      auditEntryId: "audit-hidden-resource",
      bookingId: "deferred",
      idempotencyKey: "hidden-resource",
      reassignedInstant: "2026-07-16T00:02:00.000Z",
      replacementAllocations: [allocation(
        "hidden-resource-allocation",
        "resource-outside-scope",
      )],
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    const row = await fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ organizationId: "organization-a", bookingId: "deferred" });
    expect(row).toMatchObject({
      status: "PENDING",
      unmetRequirements: JSON.stringify(["approval", "assignment"]),
    });
  });

  test("derives configured hold assignments and reconciles the lifecycle snapshot", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("ASSIGN_AT_HOLD"),
      [requirement("resource")],
    );
    const created = await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-configured-hold",
      booking: booking("configured-hold", {
        allocations: [configuredAllocation(
          "configured-hold-template",
          "resource",
          "RESOURCE_POOL",
          "resources",
        )],
        policySnapshot: policy({
          assignmentPolicy: "ASSIGN_AT_HOLD",
          assignmentRequirementIds: ["resource"],
        }),
        unmetRequirements: ["resource"],
      }),
      idempotencyKey: "configured-hold",
    });
    expect(created).toMatchObject({ payload: { status: "CONFIRMED" } });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "configured-hold" })).resolves.toMatchObject({
      status: "CONFIRMED",
      unmetRequirements: "[]",
    });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findOneByOrFail({ bookingId: "configured-hold" })).resolves.toMatchObject({
      resourceRequirementId: "resource",
      targetKind: "RESOURCE",
      targetId: "resource-a",
    });

    await expect(fixture.service.create(fixture.customer, {
      auditEntryId: "audit-configured-mismatch",
      booking: booking("configured-mismatch", {
        allocations: [configuredAllocation(
          "configured-mismatch-template",
          "resource",
          "RESOURCE_POOL",
          "resources",
        )],
        policySnapshot: policy({
          assignmentPolicy: "MANUAL_ASSIGNMENT",
          assignmentRequirementIds: ["resource"],
        }),
        unmetRequirements: ["resource"],
      }),
      idempotencyKey: "configured-mismatch",
    })).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
  });

  test("selects every configured concrete assignment during approval", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("ASSIGN_AT_APPROVAL"),
      [requirement("primary"), requirement("secondary")],
    );
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-deferred-create",
      booking: booking("configured-deferred", {
        allocations: [
          configuredAllocation(
            "configured-deferred-primary-pool",
            "primary",
            "RESOURCE_POOL",
            "resources",
          ),
          configuredAllocation(
            "configured-deferred-secondary-pool",
            "secondary",
            "RESOURCE_POOL",
            "resources",
          ),
        ],
        policySnapshot: policy({
          approvalRequirementId: "approval",
          approvalRule: "MANAGER",
          assignmentPolicy: "ASSIGN_AT_APPROVAL",
          assignmentRequirementIds: ["primary", "secondary"],
        }),
        unmetRequirements: ["approval", "primary", "secondary"],
      }),
      idempotencyKey: "configured-deferred-create",
    });
    await expect(fixture.service.approve(fixture.manager, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-deferred-approval",
      bookingId: "configured-deferred",
      idempotencyKey: "configured-deferred-approval",
      replacementAllocations: [
        configuredAllocation(
          "configured-deferred-primary",
          "primary",
          "RESOURCE",
          "resource-a",
        ),
        configuredAllocation(
          "configured-deferred-secondary",
          "secondary",
          "RESOURCE",
          "resource-b",
        ),
      ],
      requirementId: "approval",
    })).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "configured-deferred" })).resolves.toMatchObject({
      status: "CONFIRMED",
      unmetRequirements: "[]",
    });
  });

  test("rejects pool-only, incomplete, ineligible, and unavailable approval assignments", async () => {
    const createDeferred = async (
      fixture: Awaited<ReturnType<typeof createFixture>>,
      bookingId: string,
      requirementIds: readonly string[],
    ) => fixture.service.create(fixture.customer, {
      auditEntryId: `audit-${bookingId}-create`,
      booking: booking(bookingId, {
        allocations: requirementIds.map((requirementId) => configuredAllocation(
          `${bookingId}-${requirementId}-pool`,
          requirementId,
          "RESOURCE_POOL",
          "resources",
        )),
        policySnapshot: policy({
          approvalRequirementId: "approval",
          approvalRule: "MANAGER",
          assignmentPolicy: "ASSIGN_AT_APPROVAL",
          assignmentRequirementIds: requirementIds,
        }),
        unmetRequirements: ["approval", ...requirementIds],
      }),
      idempotencyKey: `${bookingId}-create`,
    });
    const approve = (
      fixture: Awaited<ReturnType<typeof createFixture>>,
      bookingId: string,
      replacementAllocations: readonly Allocation[],
    ) => fixture.service.approve(fixture.manager, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: `audit-${bookingId}-approve`,
      bookingId,
      idempotencyKey: `${bookingId}-approve`,
      replacementAllocations,
      requirementId: "approval",
    });

    const poolOnly = await createFixture();
    await poolOnly.requirements.replace(
      poolOnly.customer,
      assignmentPolicy("ASSIGN_AT_APPROVAL"),
      [requirement("resource")],
    );
    await createDeferred(poolOnly, "pool-only", ["resource"]);
    await expect(approve(poolOnly, "pool-only", [configuredAllocation(
      "pool-only-replacement",
      "resource",
      "RESOURCE_POOL",
      "resources",
    )])).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });

    const incomplete = await createFixture();
    await incomplete.requirements.replace(
      incomplete.customer,
      assignmentPolicy("ASSIGN_AT_APPROVAL"),
      [requirement("primary"), requirement("secondary")],
    );
    await createDeferred(incomplete, "incomplete", ["primary", "secondary"]);
    await expect(approve(incomplete, "incomplete", [configuredAllocation(
      "incomplete-primary",
      "primary",
      "RESOURCE",
      "resource-a",
    )])).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });

    const ineligible = await createFixture();
    await ineligible.requirements.replace(
      ineligible.customer,
      assignmentPolicy("ASSIGN_AT_APPROVAL"),
      [requirement("resource", { eligibleResourceIds: ["resource-a"] })],
    );
    await createDeferred(ineligible, "ineligible", ["resource"]);
    await expect(approve(ineligible, "ineligible", [configuredAllocation(
      "ineligible-resource",
      "resource",
      "RESOURCE",
      "resource-b",
    )])).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });

    const unavailable = await createFixture();
    await unavailable.service.create(unavailable.customer, {
      auditEntryId: "audit-blocker-a",
      booking: booking("blocker-a", {
        allocations: [allocation("blocker-a-allocation", "resource-a", 4)],
      }),
      idempotencyKey: "blocker-a",
    });
    await unavailable.service.create(unavailable.customer, {
      auditEntryId: "audit-blocker-b",
      booking: booking("blocker-b", {
        allocations: [allocation("blocker-b-allocation", "resource-b", 4)],
      }),
      idempotencyKey: "blocker-b",
    });
    await unavailable.requirements.replace(
      unavailable.customer,
      assignmentPolicy("ASSIGN_AT_APPROVAL"),
      [requirement("resource")],
    );
    await createDeferred(unavailable, "unavailable", ["resource"]);
    await expect(approve(unavailable, "unavailable", [configuredAllocation(
      "unavailable-resource",
      "resource",
      "RESOURCE",
      "resource-a",
    )])).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
  });

  test("enforces the stored manager or employee approval rule", async () => {
    const fixture = await createFixture();
    for (const [bookingId, approvalRule] of [
      ["manager-approval", "MANAGER"],
      ["employee-approval", "EMPLOYEE"],
    ] as const) {
      await fixture.service.create(fixture.customer, {
        auditEntryId: `audit-${bookingId}-create`,
        booking: booking(bookingId, {
          policySnapshot: policy({
            approvalRequirementId: "approval",
            approvalRule,
          }),
          unmetRequirements: ["approval"],
        }),
        idempotencyKey: `${bookingId}-create`,
      });
    }
    await expect(fixture.service.approve(fixture.employee, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-manager-rule-employee",
      bookingId: "manager-approval",
      idempotencyKey: "manager-rule-employee",
      requirementId: "approval",
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.service.approve(fixture.manager, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-manager-rule-manager",
      bookingId: "manager-approval",
      idempotencyKey: "manager-rule-manager",
      requirementId: "approval",
    })).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });
    await expect(fixture.service.approve(fixture.manager, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-employee-rule-manager",
      bookingId: "employee-approval",
      idempotencyKey: "employee-rule-manager",
      requirementId: "approval",
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.service.approve(fixture.employee, {
      approvedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-employee-rule-employee",
      bookingId: "employee-approval",
      idempotencyKey: "employee-rule-employee",
      requirementId: "approval",
    })).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });
  });

  test("revalidates configured replacements and confines party-size changes", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("ASSIGN_AT_HOLD"),
      [requirement("resource", { eligibleResourceIds: ["resource-a"] })],
    );
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-configured-replacement-create",
      booking: booking("configured-replacement", {
        allocations: [configuredAllocation(
          "configured-replacement-template",
          "resource",
          "RESOURCE_POOL",
          "resources",
        )],
        policySnapshot: policy({
          assignmentPolicy: "ASSIGN_AT_HOLD",
          assignmentRequirementIds: ["resource"],
        }),
        unmetRequirements: ["resource"],
      }),
      idempotencyKey: "configured-replacement-create",
    });
    await expect(fixture.service.reassign(fixture.manager, {
      auditEntryId: "audit-configured-ineligible-reassign",
      bookingId: "configured-replacement",
      idempotencyKey: "configured-ineligible-reassign",
      reassignedInstant: "2026-07-16T00:01:00.000Z",
      replacementAllocations: [configuredAllocation(
        "configured-ineligible-reassign",
        "resource",
        "RESOURCE",
        "resource-b",
      )],
    })).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
    await expect(fixture.service.reschedule(fixture.customer, {
      allocations: [configuredAllocation(
        "configured-ineligible-reschedule",
        "resource",
        "RESOURCE",
        "resource-b",
        1,
        "2026-07-21T10:00:00.000Z",
        "2026-07-21T11:00:00.000Z",
      )],
      auditEntryId: "audit-configured-ineligible-reschedule",
      bookingId: "configured-replacement",
      endInstant: "2026-07-21T11:00:00.000Z",
      idempotencyKey: "configured-ineligible-reschedule",
      rescheduledInstant: "2026-07-16T00:01:00.000Z",
      startInstant: "2026-07-21T10:00:00.000Z",
      timeZone: "UTC",
    })).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
    await expect(fixture.service.changePartySize(fixture.customer, {
      allocations: [configuredAllocation(
        "configured-ineligible-party-size",
        "resource",
        "RESOURCE",
        "resource-b",
        2,
      )],
      auditEntryId: "audit-configured-ineligible-party-size",
      bookingId: "configured-replacement",
      changedInstant: "2026-07-16T00:01:00.000Z",
      idempotencyKey: "configured-ineligible-party-size",
      partySize: 2,
    })).rejects.toThrow(TypeError);

    const unconstrained = await createFixture();
    await unconstrained.service.create(unconstrained.customer, {
      auditEntryId: "audit-party-shape-create",
      booking: booking("party-shape"),
      idempotencyKey: "party-shape-create",
    });
    await expect(unconstrained.service.changePartySize(unconstrained.customer, {
      allocations: [allocation("party-shape-target", "resource-b", 2)],
      auditEntryId: "audit-party-shape-target",
      bookingId: "party-shape",
      changedInstant: "2026-07-16T00:01:00.000Z",
      idempotencyKey: "party-shape-target",
      partySize: 2,
    })).rejects.toThrow(TypeError);
    await expect(unconstrained.service.changePartySize(unconstrained.customer, {
      allocations: [allocation(
        "party-shape-range",
        "resource-a",
        2,
        "2026-07-20T10:30:00.000Z",
        "2026-07-20T11:30:00.000Z",
      )],
      auditEntryId: "audit-party-shape-range",
      bookingId: "party-shape",
      changedInstant: "2026-07-16T00:01:00.000Z",
      idempotencyKey: "party-shape-range",
      partySize: 2,
    })).rejects.toThrow(TypeError);
  });

  test("lets a participant retain an automatic assignment while rescheduling", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("ASSIGN_AT_HOLD"),
      [requirement("resource", {
        customerSelectionAllowed: false,
        eligibleResourceIds: ["resource-a"],
      })],
    );
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-participant-reschedule-create",
      booking: booking("participant-reschedule", {
        allocations: [configuredAllocation(
          "participant-reschedule-template",
          "resource",
          "RESOURCE_POOL",
          "resources",
        )],
        policySnapshot: policy({
          assignmentPolicy: "ASSIGN_AT_HOLD",
          assignmentRequirementIds: ["resource"],
        }),
        unmetRequirements: ["resource"],
      }),
      idempotencyKey: "participant-reschedule-create",
    });
    await expect(fixture.service.reschedule(fixture.customer, {
      allocations: [configuredAllocation(
        "participant-reschedule-retained",
        "resource",
        "RESOURCE",
        "resource-a",
        1,
        "2026-07-21T10:00:00.000Z",
        "2026-07-21T11:00:00.000Z",
      )],
      auditEntryId: "audit-participant-reschedule-retained",
      bookingId: "participant-reschedule",
      endInstant: "2026-07-21T11:00:00.000Z",
      idempotencyKey: "participant-reschedule-retained",
      rescheduledInstant: "2026-07-16T00:01:00.000Z",
      startInstant: "2026-07-21T10:00:00.000Z",
      timeZone: "UTC",
    })).resolves.toMatchObject({
      payload: {
        allocationIds: ["participant-reschedule-retained"],
        status: "CONFIRMED",
      },
    });
    await expect(fixture.service.reschedule(fixture.customer, {
      allocations: [configuredAllocation(
        "participant-reschedule-substituted",
        "resource",
        "RESOURCE",
        "resource-b",
        1,
        "2026-07-22T10:00:00.000Z",
        "2026-07-22T11:00:00.000Z",
      )],
      auditEntryId: "audit-participant-reschedule-substituted",
      bookingId: "participant-reschedule",
      endInstant: "2026-07-22T11:00:00.000Z",
      idempotencyKey: "participant-reschedule-substituted",
      rescheduledInstant: "2026-07-16T00:02:00.000Z",
      startInstant: "2026-07-22T10:00:00.000Z",
      timeZone: "UTC",
    })).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
  });

  test("validates configured manual assignment before satisfying it", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("MANUAL_ASSIGNMENT"),
      [requirement("resource", {
        customerSelectionAllowed: false,
        eligibleResourceIds: ["resource-a"],
      })],
    );
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-manual-assignment-create",
      booking: booking("manual-assignment", {
        allocations: [],
        policySnapshot: policy({
          assignmentPolicy: "MANUAL_ASSIGNMENT",
          assignmentRequirementIds: ["resource"],
        }),
        unmetRequirements: ["resource"],
      }),
      idempotencyKey: "manual-assignment-create",
    });
    await expect(fixture.service.assign(fixture.manager, {
      assignedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-manual-assignment-ineligible",
      bookingId: "manual-assignment",
      idempotencyKey: "manual-assignment-ineligible",
      replacementAllocations: [configuredAllocation(
        "manual-assignment-ineligible",
        "resource",
        "RESOURCE",
        "resource-b",
      )],
      requirementId: "resource",
    })).rejects.toMatchObject({ code: "RESOURCE_ASSIGNMENT_CONFLICT" });
    await expect(fixture.service.assign(fixture.manager, {
      assignedInstant: "2026-07-16T00:02:00.000Z",
      auditEntryId: "audit-manual-assignment-eligible",
      bookingId: "manual-assignment",
      idempotencyKey: "manual-assignment-eligible",
      replacementAllocations: [configuredAllocation(
        "manual-assignment-eligible",
        "resource",
        "RESOURCE",
        "resource-a",
      )],
      requirementId: "resource",
    })).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });
  });

  test("does not satisfy payment through the assignment operation", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("MANUAL_ASSIGNMENT"),
      [requirement("assignment")],
    );
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-assignment-payment-create",
      booking: booking("assignment-payment", {
        allocations: [],
        policySnapshot: policy({
          assignmentPolicy: "MANUAL_ASSIGNMENT",
          assignmentRequirementIds: ["assignment"],
          paymentRequirementId: "payment",
          paymentTiming: "AFTER_APPROVAL",
        }),
        unmetRequirements: ["payment", "assignment"],
      }),
      idempotencyKey: "assignment-payment-create",
    });
    const auditCount = (await fixture.audit.list(fixture.customer)).length;
    const keyCount = await fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).count();
    await expect(fixture.service.assign(fixture.manager, {
      assignedInstant: "2026-07-16T00:01:00.000Z",
      auditEntryId: "audit-assignment-payment-invalid",
      bookingId: "assignment-payment",
      idempotencyKey: "assignment-payment-invalid",
      replacementAllocations: [configuredAllocation(
        "assignment-payment-resource",
        "assignment",
        "RESOURCE",
        "resource-a",
      )],
      requirementId: "payment",
    })).rejects.toThrow(TypeError);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "assignment-payment" })).resolves
      .toMatchObject({
        status: "PENDING",
        unmetRequirements: JSON.stringify(["payment", "assignment"]),
      });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ bookingId: "assignment-payment" })).resolves.toBe(0);
    await expect(fixture.audit.list(fixture.customer)).resolves.toHaveLength(
      auditCount,
    );
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(keyCount);
  });

  test("checks manager authority for party-size changes and cancellation resources", async () => {
    const fixture = await createFixture();
    for (const bookingId of ["managed-party-size", "managed-cancel"] as const) {
      await fixture.service.create(fixture.customer, {
        auditEntryId: `audit-${bookingId}-create`,
        booking: booking(bookingId, {
          allocations: [allocation(
            `${bookingId}-allocation`,
            "resource-outside-scope",
          )],
        }),
        idempotencyKey: `${bookingId}-create`,
      });
    }
    const auditCount = (await fixture.audit.list(fixture.customer)).length;
    const keyCount = await fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).count();
    await expect(fixture.service.changePartySize(fixture.manager, {
      allocations: [allocation(
        "managed-party-size-replacement",
        "resource-outside-scope",
        2,
      )],
      auditEntryId: "audit-managed-party-size-denied",
      bookingId: "managed-party-size",
      changedInstant: "2026-07-16T00:01:00.000Z",
      idempotencyKey: "managed-party-size-denied",
      partySize: 2,
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.service.cancel(fixture.manager, {
      auditEntryId: "audit-managed-cancel-denied",
      bookingId: "managed-cancel",
      cancelledInstant: "2026-07-16T00:01:00.000Z",
      idempotencyKey: "managed-cancel-denied",
      reason: null,
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findBy({ bookingId: "managed-party-size" })).resolves.toMatchObject([{
      partySize: 1,
      status: "CONFIRMED",
    }]);
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findBy({ bookingId: "managed-cancel" })).resolves.toMatchObject([{
      status: "CONFIRMED",
    }]);
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findOneByOrFail({ bookingId: "managed-party-size" })).resolves
      .toMatchObject({
        bookingAllocationId: "managed-party-size-allocation",
        quantity: 1,
        targetId: "resource-outside-scope",
      });
    await expect(fixture.audit.list(fixture.customer)).resolves.toHaveLength(
      auditCount,
    );
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(keyCount);

    const participantFixture = await createFixture();
    for (const bookingId of [
      "participant-party-size",
      "participant-cancel",
    ] as const) {
      await participantFixture.service.create(participantFixture.customer, {
        auditEntryId: `audit-${bookingId}-create`,
        booking: booking(bookingId, {
          allocations: [allocation(
            `${bookingId}-allocation`,
            "resource-outside-scope",
          )],
        }),
        idempotencyKey: `${bookingId}-create`,
      });
    }
    await expect(participantFixture.service.changePartySize(
      participantFixture.customer,
      {
        allocations: [allocation(
          "participant-party-size-replacement",
          "resource-outside-scope",
          2,
        )],
        auditEntryId: "audit-participant-party-size",
        bookingId: "participant-party-size",
        changedInstant: "2026-07-16T00:01:00.000Z",
        idempotencyKey: "participant-party-size",
        partySize: 2,
      },
    )).resolves.toMatchObject({ payload: { partySize: 2 } });
    await expect(participantFixture.service.cancel(
      participantFixture.customer,
      {
        auditEntryId: "audit-participant-cancel",
        bookingId: "participant-cancel",
        cancelledInstant: "2026-07-16T00:01:00.000Z",
        idempotencyKey: "participant-cancel",
        reason: null,
      },
    )).resolves.toMatchObject({ payload: { status: "CANCELLED" } });
  });

  test("rejects closed and outside-window fixed-occurrence creation", async () => {
    const fixture = await createFixture();
    await insertOccurrence(fixture.dataSource, {
      occurrenceId: "closed-finite",
      state: "CLOSED",
      capacityState: "FINITE",
      capacity: 4,
      reservedQuantity: 0,
    });
    await insertOccurrence(fixture.dataSource, {
      occurrenceId: "closed-unlimited",
      state: "CLOSED",
      capacityState: "UNLIMITED",
      capacity: null,
      reservedQuantity: null,
    });
    await insertOccurrence(fixture.dataSource, {
      occurrenceId: "outside-horizon",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 4,
      reservedQuantity: 0,
      startInstant: "2028-07-20T10:00:00.000Z",
      endInstant: "2028-07-20T11:00:00.000Z",
    });
    for (const occurrenceId of ["closed-finite", "closed-unlimited"] as const) {
      await expect(fixture.service.create(fixture.customer, {
        auditEntryId: `audit-${occurrenceId}`,
        booking: booking(`booking-${occurrenceId}`, {
          allocations: [],
          occurrenceId,
          serviceOfferingId: "offering-fixed",
        }),
        idempotencyKey: `create-${occurrenceId}`,
      })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    }
    await expect(fixture.service.create(fixture.customer, {
      auditEntryId: "audit-outside-horizon",
      booking: booking("booking-outside-horizon", {
        allocations: [],
        occurrenceId: "outside-horizon",
        serviceOfferingId: "offering-fixed",
        startInstant: "2028-07-20T10:00:00.000Z",
        endInstant: "2028-07-20T11:00:00.000Z",
      }),
      idempotencyKey: "create-outside-horizon",
    })).rejects.toMatchObject({ code: "OCCURRENCE_NOT_ELIGIBLE" });
  });

  test("fixed availability excludes expired holds before maintenance runs", async () => {
    const fixture = await createFixture();
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-expiring-hold",
      booking: booking("expiring-hold", {
        allocations: [],
        occurrenceId: "occurrence-one",
        serviceOfferingId: "offering-fixed",
        partySize: 4,
        holdExpiresInstant: "2026-07-16T00:01:00.000Z",
      }),
      idempotencyKey: "create-expiring-hold",
    });
    useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:01:00.000Z");
    await expect(typeormAdapter.createTypeOrmPublicScheduleAvailabilityRepository(
      fixture.dataSource,
    ).readAvailability(core.createOrganizationOperationScope(fixture.customer), {
      serviceOfferingId: "offering-fixed",
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 60,
    })).resolves.toMatchObject([{ occurrenceId: "occurrence-one" }]);
  });

  test.each([[undefined, "customer"], ["manager", "manager"]])(
    "a fixed reservation uses expiry actor %s and cleanup cannot release its capacity twice",
    async (expiredHoldActorPrincipalId, expectedActor) => {
      const fixture = await createFixture({ expiredHoldActorPrincipalId, publicBookingCreation: true });
      await fixture.service.create(fixture.customer, {
        auditEntryId: "audit-expiring-booking",
        booking: booking("expiring-booking", {
          allocations: [],
          occurrenceId: "occurrence-one",
          serviceOfferingId: "offering-fixed",
          partySize: 4,
          holdExpiresInstant: "2026-07-16T00:01:00.000Z",
        }),
        idempotencyKey: "create-expiring-booking",
      });
      useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:01:00.000Z");
      await expect(fixture.service.createPublic(fixture.customer, {
        serviceOfferingId: "offering-fixed",
        requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-one" },
        partySize: 4,
        participantIds: [],
        resourceSelections: [],
        idempotencyKey: "fixed-after-expiry",
      })).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });
      const maintenance = typeormAdapter.createTypeOrmMaintenanceJobRepository(fixture.dataSource, {
        actorPrincipalId: "manager",
      });
      await maintenance.expireBookingHolds({ batchSize: 10 });
      await expect(maintenance.expireBookingHolds({ batchSize: 10 }))
        .resolves.toMatchObject({ affected: 0 });
      await expect(fixture.dataSource.getRepository("ReserbaseBooking")
        .findOneByOrFail({ bookingId: "expiring-booking" }))
        .resolves.toMatchObject({ status: "EXPIRED" });
      await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
        .findOneByOrFail({ occurrenceId: "occurrence-one" }))
        .resolves.toMatchObject({ reservedQuantity: 4 });
      await expect(fixture.dataSource.getRepository("ReserbaseOutboxRecord")
        .countBy({ eventType: "booking.hold.expired", aggregateId: "expiring-booking" }))
        .resolves.toBe(1);
      const audit = await fixture.dataSource.getRepository("ReserbaseAuditEntry").findOneByOrFail({
        organizationId: "organization-a", action: "booking.hold.expired", targetId: "expiring-booking",
      });
      expect(audit.actorPrincipalId).toBe(expectedActor);
      expect(audit.requestId).toBe(fixture.customer.requestId);
      expect(JSON.parse(audit.changeSummary)).toMatchObject({ trigger: "INVENTORY_CHECK" });
    },
  );

  test("blocks positive occurrence changes after close but allows release", async () => {
    const fixture = await createFixture();
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-close-after-create",
      booking: booking("close-after-booking", {
        allocations: [],
        occurrenceId: "occurrence-one",
        partySize: 2,
        serviceOfferingId: "offering-fixed",
      }),
      idempotencyKey: "close-after-create",
    });
    await fixture.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-one",
    }, { state: "CLOSED" });
    const auditCount = (await fixture.audit.list(fixture.customer)).length;
    const keyCount = await fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).count();
    await expect(fixture.service.changePartySize(fixture.customer, {
      allocations: [],
      auditEntryId: "audit-close-after-increase",
      bookingId: "close-after-booking",
      changedInstant: "2026-07-16T00:01:00.000Z",
      idempotencyKey: "close-after-increase",
      partySize: 3,
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-one" })).resolves
      .toMatchObject({ reservedQuantity: 2, state: "CLOSED" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "close-after-booking" })).resolves
      .toMatchObject({ partySize: 2 });
    await expect(fixture.audit.list(fixture.customer)).resolves.toHaveLength(
      auditCount,
    );
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(keyCount);

    await fixture.service.changePartySize(fixture.customer, {
      allocations: [],
      auditEntryId: "audit-close-after-decrease",
      bookingId: "close-after-booking",
      changedInstant: "2026-07-16T00:02:00.000Z",
      idempotencyKey: "close-after-decrease",
      partySize: 1,
    });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-one" })).resolves
      .toMatchObject({ reservedQuantity: 1, state: "CLOSED" });
    await fixture.service.cancel(fixture.customer, {
      auditEntryId: "audit-close-after-cancel",
      bookingId: "close-after-booking",
      cancelledInstant: "2026-07-16T00:03:00.000Z",
      idempotencyKey: "close-after-cancel",
      reason: null,
    });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-one" })).resolves
      .toMatchObject({ reservedQuantity: 0, state: "CLOSED" });
  });

  test("positive party-size changes reuse expired fixed inventory", async () => {
    const fixture = await createFixture({ publicBookingCreation: true });
    const original = await fixture.service.createPublic(fixture.customer, {
      serviceOfferingId: "offering-fixed",
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-one" },
      partySize: 1, participantIds: [], resourceSelections: [],
      idempotencyKey: "before-expired-party-growth",
    });
    await fixture.service.create(fixture.customer, {
      booking: booking("growth-expired-hold", {
        serviceOfferingId: "offering-fixed", occurrenceId: "occurrence-one",
        partySize: 3, allocations: [], holdExpiresInstant: "2026-07-16T00:01:00.000Z",
      }),
      auditEntryId: "audit-growth-expired-hold", idempotencyKey: "growth-expired-hold",
    });
    useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:01:00.000Z");
    await expect(fixture.service.changePartySizePublic(fixture.customer, {
      bookingId: body(original).bookingId, partySize: 4, resourceSelections: [],
      idempotencyKey: "fixed-party-growth-after-expiry",
    })).resolves.toMatchObject({ payload: { partySize: 4 } });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-one" }))
      .resolves.toMatchObject({ reservedQuantity: 4 });
  });

  test("typed fixed booking creation reclaims expired holds before reserving", async () => {
    const { customer, dataSource, service } = await createFixture();
    const fixed = { serviceOfferingId: "offering-fixed", occurrenceId: "occurrence-one",
      partySize: 4, allocations: [] };
    await service.create(customer, {
      booking: booking("typed-expiring-hold", {
        ...fixed, holdExpiresInstant: "2026-07-16T00:01:00.000Z",
      }),
      auditEntryId: "audit-typed-expiring-hold", idempotencyKey: "typed-expiring-hold",
    });
    useFixedDatabaseTime(dataSource, "2026-07-16T00:01:00.000Z");
    const command = {
      booking: booking("typed-after-expiry", fixed),
      auditEntryId: "audit-typed-after-expiry", idempotencyKey: "typed-after-expiry",
    };
    const result = await service.create(customer, command);
    expect(result).toMatchObject({ category: "CREATED", payload: { partySize: 4 } });
    await expect(service.create(customer, command)).resolves.toEqual(result);
    await expect(dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "typed-expiring-hold" }))
      .resolves.toMatchObject({ status: "EXPIRED" });
    await expect(dataSource.getRepository("ReserbaseAuditEntry")
      .countBy({ action: "booking.hold.expired", targetId: "typed-expiring-hold" }))
      .resolves.toBe(1);
  });

  test("typed create captures nested booking input at entry", async () => {
    const { customer, dataSource, service } = await createFixture();
    const metadata = { reference: "original" };
    const command = {
      booking: { ...booking("typed-snapshot"), metadata },
      auditEntryId: "audit-typed-snapshot", idempotencyKey: "typed-snapshot",
    };
    const pending = service.create(customer, command);
    metadata.reference = "changed";
    const result = await pending;
    const stored = await dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "typed-snapshot" });
    expect(JSON.parse(stored.metadata)).toEqual({ reference: "original" });
    await expect(service.create(customer, {
      ...command, booking: { ...command.booking, metadata: { reference: "original" } },
    })).resolves.toEqual(result);
  });

  test("direct occurrence reservations reuse expired fixed inventory", async () => {
    const fixture = await createFixture();
    await fixture.service.create(fixture.customer, {
      booking: booking("direct-expired-hold", {
        serviceOfferingId: "offering-fixed", occurrenceId: "occurrence-one",
        partySize: 4, allocations: [], holdExpiresInstant: "2026-07-16T00:01:00.000Z",
      }),
      auditEntryId: "audit-direct-expired-hold", idempotencyKey: "direct-expired-hold",
    });
    useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:01:00.000Z");
    await expect(typeormAdapter.createTypeOrmOccurrenceInventoryRepository(fixture.dataSource)
      .reserve(fixture.customer, core.createOccurrenceReservationInput({
        bookingId: "reserve-direct-after-expiry", serviceOfferingId: "offering-fixed",
        occurrenceId: "occurrence-one", scopeNodeId: "location",
        timeZone: "UTC", startInstant: "2026-07-20T10:00:00.000Z",
        endInstant: "2026-07-20T11:00:00.000Z", quantity: 4, participantIds: ["customer"],
        policySnapshot: policy(), priceSnapshot: null, unmetRequirements: [],
        externalIdentifiers: {}, metadata: {},
      }))).resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "direct-expired-hold" }))
      .resolves.toMatchObject({ status: "EXPIRED" });
  });

  test("fixed requests reuse expired holds across multiple query batches", async () => {
    const fixture = await createFixture({ publicBookingCreation: true });
    const partySize = 101;
    await typeormAdapter.createTypeOrmPublicOccurrenceRepository(fixture.dataSource).update(
      core.createOrganizationOperationScope(fixture.manager), "occurrence-one",
      {
        serviceOfferingId: "offering-fixed", scopeNodeId: "location", timeZone: "UTC",
        startInstant: "2026-07-20T10:00:00.000Z", endInstant: "2026-07-20T11:00:00.000Z",
        capacityState: "FINITE", capacity: partySize,
      },
    );
    for (let index = 0; index < partySize; index += 1) {
      const bookingId = "expiry-batch-" + String(index).padStart(3, "0");
      await fixture.service.create(fixture.customer, {
        booking: booking(bookingId, {
          serviceOfferingId: "offering-fixed", occurrenceId: "occurrence-one",
          partySize: 1, allocations: [], holdExpiresInstant: "2026-07-16T00:01:00.000Z",
        }),
        auditEntryId: "audit-" + bookingId, idempotencyKey: bookingId,
      });
    }
    useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:01:00.000Z");
    await expect(fixture.service.createPublic(fixture.customer, {
      serviceOfferingId: "offering-fixed",
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-one" },
      partySize, participantIds: [], resourceSelections: [], idempotencyKey: "after-expiry-batches",
    })).resolves.toMatchObject({ payload: { status: "CONFIRMED", partySize } });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .countBy({ occurrenceId: "occurrence-one", status: "EXPIRED" }))
      .resolves.toBe(partySize);
  }, 15_000);

  test("fixed expiry releases the occurrence counter after a publication time moves", async () => {
    const fixture = await createFixture({ publicBookingCreation: true });
    await fixture.service.create(fixture.customer, {
      booking: booking("moved-expired-hold", {
        serviceOfferingId: "offering-fixed", occurrenceId: "occurrence-one",
        partySize: 4, allocations: [], holdExpiresInstant: "2026-07-16T00:01:00.000Z",
      }),
      auditEntryId: "audit-moved-expired-hold", idempotencyKey: "moved-expired-hold",
    });
    useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:01:00.000Z");
    await typeormAdapter.createTypeOrmPublicOccurrenceRepository(fixture.dataSource).update(
      core.createOrganizationOperationScope(fixture.manager), "occurrence-one",
      {
        serviceOfferingId: "offering-fixed", scopeNodeId: "location", timeZone: "UTC",
        startInstant: "2026-07-21T12:00:00.000Z", endInstant: "2026-07-21T13:00:00.000Z",
        capacityState: "FINITE", capacity: 4,
      },
    );
    await expect(typeormAdapter.createTypeOrmPublicScheduleAvailabilityRepository(fixture.dataSource)
      .readAvailability(core.createOrganizationOperationScope(fixture.customer), {
        serviceOfferingId: "offering-fixed", startLocalDate: "2026-07-21",
        endLocalDate: "2026-07-21", durationMinutes: 60,
      })).resolves.toMatchObject([{ occurrenceId: "occurrence-one", startInstant: "2026-07-21T12:00:00.000Z" }]);
    await expect(fixture.service.createPublic(fixture.customer, {
      serviceOfferingId: "offering-fixed",
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-one" },
      partySize: 4, participantIds: [], resourceSelections: [],
      idempotencyKey: "after-moved-expired-hold",
    })).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "moved-expired-hold" }))
      .resolves.toMatchObject({ status: "EXPIRED", startAt: new Date("2026-07-20T10:00:00.000Z") });
  });

  test("reschedules and resizes deferred approval bookings without assignment", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("ASSIGN_AT_APPROVAL"),
      [requirement("resource")],
    );
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-deferred-edit-create",
      booking: booking("deferred-edit", {
        allocations: [configuredAllocation(
          "deferred-edit-pool",
          "resource",
          "RESOURCE_POOL",
          "resources",
        )],
        policySnapshot: policy({
          approvalRequirementId: "approval",
          approvalRule: "MANAGER",
          assignmentPolicy: "ASSIGN_AT_APPROVAL",
          assignmentRequirementIds: ["resource"],
        }),
        unmetRequirements: ["approval", "resource"],
      }),
      idempotencyKey: "deferred-edit-create",
    });
    await expect(fixture.service.reschedule(fixture.customer, {
      allocations: [configuredAllocation(
        "deferred-edit-rescheduled",
        "resource",
        "RESOURCE_POOL",
        "resources",
        4,
        "2026-07-21T10:00:00.000Z",
        "2026-07-21T11:00:00.000Z",
      )],
      auditEntryId: "audit-deferred-edit-reschedule",
      bookingId: "deferred-edit",
      endInstant: "2026-07-21T11:00:00.000Z",
      idempotencyKey: "deferred-edit-reschedule",
      rescheduledInstant: "2026-07-16T00:01:00.000Z",
      startInstant: "2026-07-21T10:00:00.000Z",
      timeZone: "UTC",
    })).resolves.toMatchObject({ payload: { status: "PENDING" } });
    await expect(fixture.service.changePartySize(fixture.customer, {
      allocations: [configuredAllocation(
        "deferred-edit-resized",
        "resource",
        "RESOURCE_POOL",
        "resources",
        8,
        "2026-07-21T10:00:00.000Z",
        "2026-07-21T11:00:00.000Z",
      )],
      auditEntryId: "audit-deferred-edit-party-size",
      bookingId: "deferred-edit",
      changedInstant: "2026-07-16T00:02:00.000Z",
      idempotencyKey: "deferred-edit-party-size",
      partySize: 2,
    })).resolves.toMatchObject({ payload: { partySize: 2, status: "PENDING" } });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "deferred-edit" })).resolves.toMatchObject({
      unmetRequirements: JSON.stringify(["approval", "resource"]),
    });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .findOneByOrFail({ bookingId: "deferred-edit" })).resolves.toMatchObject({
      targetKind: "RESOURCE_POOL",
      targetId: "resources",
      quantity: 4,
    });
  });

  test("reschedules and resizes manual bookings without assignment", async () => {
    const fixture = await createFixture();
    await fixture.requirements.replace(
      fixture.customer,
      assignmentPolicy("MANUAL_ASSIGNMENT"),
      [requirement("resource")],
    );
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-manual-edit-create",
      booking: booking("manual-edit", {
        allocations: [],
        policySnapshot: policy({
          assignmentPolicy: "MANUAL_ASSIGNMENT",
          assignmentRequirementIds: ["resource"],
        }),
        unmetRequirements: ["resource"],
      }),
      idempotencyKey: "manual-edit-create",
    });
    await expect(fixture.service.reschedule(fixture.customer, {
      allocations: [],
      auditEntryId: "audit-manual-edit-reschedule",
      bookingId: "manual-edit",
      endInstant: "2026-07-21T11:00:00.000Z",
      idempotencyKey: "manual-edit-reschedule",
      rescheduledInstant: "2026-07-16T00:01:00.000Z",
      startInstant: "2026-07-21T10:00:00.000Z",
      timeZone: "UTC",
    })).resolves.toMatchObject({ payload: { status: "PENDING" } });
    await expect(fixture.service.changePartySize(fixture.customer, {
      allocations: [],
      auditEntryId: "audit-manual-edit-party-size",
      bookingId: "manual-edit",
      changedInstant: "2026-07-16T00:02:00.000Z",
      idempotencyKey: "manual-edit-party-size",
      partySize: 2,
    })).resolves.toMatchObject({ payload: { partySize: 2, status: "PENDING" } });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "manual-edit" })).resolves.toMatchObject({
      unmetRequirements: JSON.stringify(["resource"]),
    });
    await expect(fixture.dataSource.getRepository("ReserbaseBookingAllocation")
      .countBy({ bookingId: "manual-edit" })).resolves.toBe(0);
  });

  test("changes occurrence quantity transactionally and preserves its counter on failure", async () => {
    const fixture = await createFixture();
    await fixture.service.create(fixture.customer, {
      auditEntryId: "audit-create-occurrence",
      booking: booking("occurrence-booking", {
        allocations: [],
        occurrenceId: "occurrence-one",
        partySize: 2,
        serviceOfferingId: "offering-fixed",
      }),
      idempotencyKey: "create-occurrence",
    });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-one" })).resolves
      .toMatchObject({ reservedQuantity: 2 });

    await fixture.service.changePartySize(fixture.customer, {
      allocations: [],
      auditEntryId: "audit-increase-occurrence",
      bookingId: "occurrence-booking",
      changedInstant: "2026-07-16T00:01:00.000Z",
      idempotencyKey: "increase-occurrence",
      partySize: 4,
    });
    const auditCount = (await fixture.audit.list(fixture.customer)).length;
    const keyCount = await fixture.dataSource.getRepository(
      "ReserbaseIdempotencyRecord",
    ).count();
    await expect(fixture.service.changePartySize(fixture.customer, {
      allocations: [],
      auditEntryId: "audit-overflow-occurrence",
      bookingId: "occurrence-booking",
      changedInstant: "2026-07-16T00:02:00.000Z",
      idempotencyKey: "overflow-occurrence",
      partySize: 5,
    })).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-one" })).resolves
      .toMatchObject({ reservedQuantity: 4 });
    await expect(fixture.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "occurrence-booking" })).resolves
      .toMatchObject({ partySize: 4 });
    await expect(fixture.audit.list(fixture.customer)).resolves.toHaveLength(
      auditCount,
    );
    await expect(fixture.dataSource.getRepository("ReserbaseIdempotencyRecord")
      .count()).resolves.toBe(keyCount);

    await fixture.service.changePartySize(fixture.customer, {
      allocations: [],
      auditEntryId: "audit-decrease-occurrence",
      bookingId: "occurrence-booking",
      changedInstant: "2026-07-16T00:03:00.000Z",
      idempotencyKey: "decrease-occurrence",
      partySize: 1,
    });
    await fixture.service.cancel(fixture.customer, {
      auditEntryId: "audit-cancel-occurrence",
      bookingId: "occurrence-booking",
      cancelledInstant: "2026-07-16T00:04:00.000Z",
      idempotencyKey: "cancel-occurrence",
      reason: null,
    });
    await expect(fixture.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-one" })).resolves
      .toMatchObject({ reservedQuantity: 0 });
  });
});

test("retains committed demand when selecting finite occurrence capacity", async () => {
  const fixture = await createFixture();
  const repository = typeormAdapter.createTypeOrmPublicOccurrenceRepository(fixture.dataSource);
  const scope = core.createOrganizationOperationScope(fixture.manager);
  const publication = {
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    timeZone: "UTC",
    startInstant: "2026-07-20T10:00:00.000Z",
    endInstant: "2026-07-20T11:00:00.000Z",
  };
  await repository.update(scope, "occurrence-one", {
    ...publication, capacityState: "UNLIMITED", capacity: null,
  });
  await fixture.service.create(fixture.customer, {
    auditEntryId: "audit-unlimited-booking",
    booking: booking("unlimited-booking", {
      allocations: [], occurrenceId: "occurrence-one", partySize: 2,
      serviceOfferingId: "offering-fixed",
    }),
    idempotencyKey: "unlimited-booking",
  });
  await expect(repository.update(scope, "occurrence-one", {
    ...publication, capacityState: "FINITE", capacity: 1,
  })).rejects.toThrow("must not exceed capacity");
  await expect(repository.update(scope, "occurrence-one", {
    ...publication, capacityState: "FINITE", capacity: 2,
  })).resolves.toMatchObject({ reservedQuantity: 2 });
});

test.each(["customer", "employee"] as const)("confirms an ordinary hold once for the booked %s", async (principalId) => {
  const fixture = await createFixture();
  const service = server.createBookingService({ dataSource: fixture.dataSource });
  const permissions = [{ permissionId: "reserbase.booking.create" }];
  await fixture.dataSource.getRepository("ReserbaseMembership").update({
    organizationId: "organization-a", principalId,
  }, { permissionIds: permissions.map(({ permissionId }) => permissionId) });
  const actor = core.requireOrganizationContext({ ...context("organization-a", principalId), permissions, locale: "en", timeZone: "UTC" });
  await fixture.service.create(fixture.customer, {
    auditEntryId: "audit-hold-to-confirm", idempotencyKey: "hold-to-confirm",
    booking: booking("hold-to-confirm", {
      allocations: [], serviceOfferingId: "offering-fixed", occurrenceId: "occurrence-one",
      holdExpiresInstant: "2026-07-16T00:10:00.000Z", participantIds: ["customer", "employee"],
      policySnapshot: policy({ paymentRequirementId: "payment", paymentTiming: "BEFORE_APPROVAL" }),
      unmetRequirements: ["payment"],
    }),
  });
  const command = { bookingId: "hold-to-confirm", idempotencyKey: "confirm-ordinary-hold" };
  await expect(service.confirmHoldPublic(actor, command)).rejects.toMatchObject({ code: "BOOKING_HOLD_CONFIRMATION_CONFLICT" });
  await typeormAdapter.runTypeOrmBookingTransitionTransaction(fixture.dataSource, async (manager) => {
    const bookings = typeormAdapter.createTypeOrmBookingTransitionRepository(fixture.dataSource, manager);
    const held = (await bookings.findById(actor, command.bookingId))!;
    const paid = await bookings.apply(actor, core.satisfyBookingRequirement(held, {
      requirementId: "payment", satisfiedInstant: "2026-07-16T00:01:00.000Z",
    }));
    expect(paid.status).toBe("HOLD");
  });
  useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:02:00.000Z");
  const confirmed = await service.confirmHoldPublic(actor, command);
  expect(confirmed).toMatchObject({ category: "VALUE", payload: { status: "CONFIRMED" } });
  await expect(service.confirmHoldPublic(actor, command)).resolves.toEqual(confirmed);
  const memberships = fixture.dataSource.getRepository("ReserbaseMembership");
  const member = { organizationId: "organization-a", principalId };
  await memberships.update(member, { permissionIds: [] });
  await expect(service.confirmHoldPublic(actor, command)).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  await memberships.update(member, { permissionIds: permissions.map(({ permissionId }) => permissionId) });
  await expect(service.confirmHoldPublic(actor, command)).resolves.toEqual(confirmed);
  await expect(service.confirmHoldPublic(actor, { ...command, idempotencyKey: "confirm-again" }))
    .rejects.toMatchObject({ code: "BOOKING_HOLD_CONFIRMATION_CONFLICT" });
  await expect(fixture.dataSource.getRepository("ReserbaseOccurrence").findOneByOrFail({ occurrenceId: "occurrence-one" }))
    .resolves.toMatchObject({ reservedQuantity: 1 });
  await expect(fixture.dataSource.getRepository("ReserbaseOutboxRecord").countBy({ eventType: "booking.hold.confirmed" }))
    .resolves.toBe(1);
});

test("uses the locked booking, current permission and database clock for ordinary hold confirmation", async () => {
  const fixture = await createFixture();
  const service = server.createBookingService({ dataSource: fixture.dataSource });
  const permissions = [{ permissionId: "reserbase.booking.create" }];
  for (const principalId of ["customer", "manager"]) {
    await fixture.dataSource.getRepository("ReserbaseMembership").update({ organizationId: "organization-a", principalId }, {
      permissionIds: permissions.map(({ permissionId }) => permissionId),
    });
  }
  const actor = (principalId: string, organizationId = "organization-a") => (
    core.requireOrganizationContext({ ...context(organizationId, principalId), permissions, locale: "en", timeZone: "UTC" })
  );
  await fixture.service.create(fixture.customer, {
    booking: booking("hold-to-expire", { holdExpiresInstant: "2026-07-16T00:01:00.000Z" }),
    auditEntryId: "audit-hold-to-expire", idempotencyKey: "hold-to-expire",
  });
  const command = { bookingId: "hold-to-expire", idempotencyKey: "confirm-before-expiry" };
  await expect(service.confirmHoldPublic(actor("manager"), command)).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  await expect(service.confirmHoldPublic(actor("customer", "organization-b"), command)).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:01:00.000Z");
  await expect(service.confirmHoldPublic(actor("customer"), command)).rejects.toMatchObject({ code: "BOOKING_HOLD_CONFIRMATION_CONFLICT" });
  await expect(typeormAdapter.createTypeOrmMaintenanceJobRepository(fixture.dataSource, { actorPrincipalId: "manager" })
    .expireBookingHolds({ batchSize: 10 })).resolves.toMatchObject({ affected: 1 });
  await expect(fixture.dataSource.getRepository("ReserbaseBooking").findOneByOrFail({ bookingId: command.bookingId }))
    .resolves.toMatchObject({ status: "EXPIRED" });
});

test("commits a timely confirmation ahead of a competing expiry sweep", async () => {
  const fixture = await createFixture();
  const permissions = [{ permissionId: "reserbase.booking.create" }];
  await fixture.dataSource.getRepository("ReserbaseMembership").update({
    organizationId: "organization-a", principalId: "customer",
  }, { permissionIds: permissions.map(({ permissionId }) => permissionId) });
  const actor = core.requireOrganizationContext({ ...fixture.customer, locale: "en", timeZone: "UTC", permissions });
  await fixture.service.create(fixture.customer, {
    booking: booking("hold-before-sweep", { holdExpiresInstant: "2026-07-16T00:01:00.000Z" }),
    auditEntryId: "audit-hold-before-sweep", idempotencyKey: "hold-before-sweep",
  });
  let startCommit = () => {};
  let finishCommit = () => {};
  const committing = new Promise<void>((resolve) => { startCommit = resolve; });
  const canCommit = new Promise<void>((resolve) => { finishCommit = resolve; });
  const service = server.createBookingService({
    dataSource: fixture.dataSource,
    async transactionProbe() {
      startCommit();
      await canCommit;
    },
  });
  const confirm = service.confirmHoldPublic(actor, { bookingId: "hold-before-sweep", idempotencyKey: "confirm-before-sweep" });
  await Promise.race([committing, confirm]);
  useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:01:00.000Z");
  const sweep = typeormAdapter.createTypeOrmMaintenanceJobRepository(fixture.dataSource, { actorPrincipalId: "manager" })
    .expireBookingHolds({ batchSize: 10 });
  finishCommit();
  await expect(confirm).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });
  await expect(sweep).resolves.toMatchObject({ affected: 0 });
});

test.each(["MANAGER", "EMPLOYEE"] as const)("snapshots the configured %s approval rule", async (rule) => {
  const fixture = await createFixture({ publicBookingCreation: true });
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(fixture.dataSource);
  await tenancy.policyAssignments.put(fixture.manager, {
    owner: { organizationId: "organization-a", kind: "OFFERING", ownerId: "offering-fixed" },
    policyKey: "approval", value: { state: "VALUE", value: { required: true, rule } },
  });
  await fixture.requirements.replace(fixture.customer, core.createOfferingAssignmentPolicy({
    organizationId: "organization-a", serviceOfferingId: "offering-fixed", assignmentPolicy: "ASSIGN_AT_HOLD",
  }), [requirement("fixed-approval-resource", {
    serviceOfferingId: "offering-fixed", targetKind: "RESOURCE", targetId: "resource-a",
    deferredPoolCapacity: null, eligibleResourceIds: [],
  })]);
  const created = await fixture.service.createPublic(fixture.customer, {
    serviceOfferingId: "offering-fixed",
    requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-one" },
    partySize: 1, participantIds: [], resourceSelections: [{
      requirementId: "fixed-approval-resource", targetKind: "RESOURCE", targetId: "resource-a",
    }],
    idempotencyKey: "create-with-configured-approval",
  });
  const bookingId = (created.payload as { bookingId: string }).bookingId;
  const row = await fixture.dataSource.getRepository("ReserbaseBooking").findOneByOrFail({ bookingId });
  expect(JSON.parse(row.policySnapshot as string)).toMatchObject({ approvalRequirementId: "approval", approvalRule: rule });
  await expect(fixture.service.approve(rule === "MANAGER" ? fixture.manager : fixture.employee, {
    approvedInstant: "2026-07-16T00:01:00.000Z", auditEntryId: "audit-configured-approval", bookingId,
    idempotencyKey: "approve-with-configured-rule", requirementId: "approval",
  })).resolves.toMatchObject({ payload: { status: "CONFIRMED" } });
});

test("cancels a historical booking after its occurrence publication moves", async () => {
  const fixture = await createFixture();
  await fixture.service.create(fixture.customer, {
    auditEntryId: "audit-before-publication-move",
    booking: booking("before-publication-move", {
      allocations: [], occurrenceId: "occurrence-one", partySize: 2,
      serviceOfferingId: "offering-fixed",
    }),
    idempotencyKey: "before-publication-move",
  });
  await typeormAdapter.createTypeOrmPublicOccurrenceRepository(fixture.dataSource).update(
    core.createOrganizationOperationScope(fixture.manager), "occurrence-one", {
      serviceOfferingId: "offering-fixed", scopeNodeId: "location", timeZone: "UTC",
      startInstant: "2026-07-21T10:00:00.000Z", endInstant: "2026-07-21T11:00:00.000Z",
      capacityState: "FINITE", capacity: 4,
    },
  );
  await expect(fixture.service.cancel(fixture.customer, {
    auditEntryId: "audit-after-publication-move", bookingId: "before-publication-move",
    cancelledInstant: "2026-07-16T00:04:00.000Z", idempotencyKey: "after-publication-move",
    reason: null,
  })).resolves.toMatchObject({ payload: { status: "CANCELLED" } });
  await expect(fixture.dataSource.getRepository("ReserbaseOccurrence").findOneByOrFail({
    occurrenceId: "occurrence-one",
  })).resolves.toMatchObject({ reservedQuantity: 0 });
});

test("expires held inventory after an occurrence changes its linked offering", async () => {
  const fixture = await createFixture();
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(fixture.dataSource);
  const storedOffering = await fixture.dataSource.getRepository("ReserbaseServiceOffering")
    .findOneByOrFail({ organizationId: "organization-a", serviceOfferingId: "offering-fixed" });
  await tenancy.serviceOfferings.insert(fixture.manager, {
    serviceOfferingId: "new-occurrence-offering", scopeNodeId: "location",
    serviceId: storedOffering.serviceId as string, displayName: "Updated occurrence offering",
    inventoryMode: "FIXED_OCCURRENCE", ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION", state: "ACTIVE", priceDefinition: null,
  });
  await fixture.service.create(fixture.customer, {
    auditEntryId: "audit-before-offering-change", idempotencyKey: "before-offering-change",
    booking: booking("held-before-offering-change", {
      allocations: [], occurrenceId: "occurrence-one", serviceOfferingId: "offering-fixed",
      holdExpiresInstant: "2026-07-16T00:01:00.000Z",
    }),
  });
  await fixture.service.create(fixture.customer, {
    auditEntryId: "audit-unrelated-hold", idempotencyKey: "unrelated-hold",
    booking: booking("unrelated-hold", { holdExpiresInstant: "2026-07-16T00:01:00.000Z" }),
  });
  await typeormAdapter.createTypeOrmPublicOccurrenceRepository(fixture.dataSource).update(
    core.createOrganizationOperationScope(fixture.manager), "occurrence-one", {
      serviceOfferingId: "new-occurrence-offering", scopeNodeId: "location", timeZone: "UTC",
      startInstant: "2026-07-21T10:00:00.000Z", endInstant: "2026-07-21T11:00:00.000Z",
      capacityState: "FINITE", capacity: 4,
    },
  );
  useFixedDatabaseTime(fixture.dataSource, "2026-07-16T00:01:00.000Z");
  await expect(typeormAdapter.createTypeOrmMaintenanceJobRepository(fixture.dataSource, { actorPrincipalId: "manager" })
    .expireBookingHolds({ batchSize: 10 })).resolves.toEqual({ affected: 2, hasMore: false });
  await expect(fixture.dataSource.getRepository("ReserbaseOccurrence").findOneByOrFail({ occurrenceId: "occurrence-one" }))
    .resolves.toMatchObject({ reservedQuantity: 0 });
});

test("retains the previous resource allocation and queues capacity released by reassignment", async () => {
  const fixture = await createFixture();
  await fixture.service.create(fixture.customer, {
    auditEntryId: "audit-original-assignment", booking: booking("original-assignment"),
    idempotencyKey: "original-assignment",
  });
  await fixture.service.reassign(fixture.manager, {
    auditEntryId: "audit-reassignment", bookingId: "original-assignment",
    idempotencyKey: "replacement-assignment", reassignedInstant: "2026-07-16T00:01:00.000Z",
    replacementAllocations: [allocation("replacement-allocation", "resource-b")],
  });
  const audit = (await fixture.audit.list(fixture.manager)).find(({ action }) => action === "booking.reassigned");
  expect(audit?.changeSummary).toMatchObject({ previousAllocations: [{
    bookingAllocationId: "original-assignment-allocation", targetKind: "RESOURCE", targetId: "resource-a",
    quantity: 1, allocationStartInstant: "2026-07-20T10:00:00.000Z", allocationEndInstant: "2026-07-20T11:00:00.000Z",
  }] });
  const releases = await fixture.dataSource.getRepository("ReserbaseOutboxRecord")
    .findBy({ eventType: "waitlist.promotion.requested" });
  expect(releases.map(({ payload }) => JSON.parse(payload as string))).toEqual([expect.objectContaining({
    releasedQuantity: 1, target: expect.objectContaining({ resourcePreferences: [{ targetKind: "RESOURCE", targetId: "resource-a" }] }),
  })]);
});

test.each(["CONFIRMED", "HOLD"] as const)("retains 64 prior allocations when rescheduling a %s booking", async (status) => {
  const { audit, customer, dataSource, requirements } = await createFixture({ publicBookingCreation: true });
  const service = server.createBookingService({ dataSource });
  const serviceOfferingId = "offering-on-demand";
  const requirementIds = Array.from({ length: 64 }, (_, index) => `allocation-rule-${String(index).padStart(2, "0")}`);
  await dataSource.getRepository("ReserbaseResource").update({
    organizationId: customer.organizationId, resourceId: "resource-a",
  }, { capacityValue: 64 });
  await requirements.replace(customer, assignmentPolicy("ASSIGN_AT_HOLD"), requirementIds.map((requirementId) => (
    requirement(requirementId, {
      targetKind: "RESOURCE", targetId: "resource-a", deferredPoolCapacity: null, eligibleResourceIds: [],
    })
  )));
  if (status === "HOLD") {
    await typeormAdapter.createTypeOrmTenancyRepositories(dataSource).policyAssignments.put(customer, {
      owner: { organizationId: customer.organizationId, kind: "OFFERING", ownerId: serviceOfferingId },
      policyKey: "holdMinutes", value: { state: "VALUE", value: 120 },
    });
  }
  const created = await service.createPublic(customer, {
    serviceOfferingId,
    requestedTime: { kind: "ON_DEMAND", startInstant: "2026-07-20T10:00:00.000Z", endInstant: "2026-07-20T11:00:00.000Z", timeZone: "UTC" },
    partySize: 1, participantIds: [], resourceSelections: [], idempotencyKey: "create-full-allocation-set",
  });
  expect(created.payload).toMatchObject({ status });
  const { bookingId, allocationIds } = created.payload as { bookingId: string; allocationIds: readonly string[] };
  expect(allocationIds).toHaveLength(64);

  const change = {
    bookingId, resourceSelections: [], idempotencyKey: "move-full-allocation-set",
    requestedTime: { kind: "ON_DEMAND" as const, startInstant: "2026-07-20T11:00:00.000Z", endInstant: "2026-07-20T12:00:00.000Z", timeZone: "UTC" },
  };
  const moved = await service.reschedulePublic(customer, change);
  expect(moved.payload).toMatchObject({ status, startInstant: "2026-07-20T11:00:00.000Z" });
  await expect(service.reschedulePublic(customer, change)).resolves.toEqual(moved);

  const entries = await audit.list(customer);
  const [rescheduled] = entries.filter(({ action }) => action === "booking.rescheduled");
  const historyIds = rescheduled?.changeSummary.previousAllocationAuditEntryIds as readonly string[];
  expect(historyIds).toHaveLength(3);
  const history = historyIds.flatMap((auditEntryId) => {
    const entry = entries.find((candidate) => candidate.auditEntryId === auditEntryId);
    expect(entry).toMatchObject({
      action: "booking.allocation.history", target: { type: "booking", id: bookingId },
      changeSummary: { sourceAuditEntryId: rescheduled!.auditEntryId },
    });
    return entry?.changeSummary.previousAllocations as readonly Allocation[];
  });
  expect(history).toHaveLength(64);
  expect(history.map(({ bookingAllocationId }) => bookingAllocationId).sort()).toEqual([...allocationIds].sort());
  expect(history.map(({ resourceRequirementId }) => resourceRequirementId).sort()).toEqual(requirementIds);
  for (const item of history) {
    expect(item).toMatchObject({
      targetKind: "RESOURCE", targetId: "resource-a", quantity: 1, timeZone: "UTC",
      allocationStartInstant: "2026-07-20T10:00:00.000Z", allocationEndInstant: "2026-07-20T11:00:00.000Z",
    });
  }
  expect(entries.filter(({ action }) => action === "booking.allocation.history")).toHaveLength(3);
});

test("publishes occurrences only for fixed inventory offerings", async () => {
  const fixture = await createFixture();
  const repository = typeormAdapter.createTypeOrmPublicOccurrenceRepository(fixture.dataSource);
  const scope = core.createOrganizationOperationScope(fixture.manager);
  const publication = {
    serviceOfferingId: "offering-on-demand", scopeNodeId: "location", timeZone: "UTC",
    startInstant: "2026-07-20T10:00:00.000Z", endInstant: "2026-07-20T11:00:00.000Z",
    capacityState: "FINITE" as const, capacity: 4,
  };
  await expect(repository.insert(scope, { occurrenceId: "on-demand-occurrence", ...publication }))
    .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  await expect(repository.update(scope, "occurrence-one", publication))
    .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
});

test("rejects booking instants outside the shared persistence range", async () => {
  const fixture = await createFixture();
  useFixedDatabaseTime(fixture.dataSource, "0999-12-31T21:00:00.000Z");
  await expect(fixture.service.create(fixture.customer, {
    auditEntryId: "audit-persistence-range",
    booking: booking("outside-persistence-range", {
      allocations: [], startInstant: "0999-12-31T22:00:00.000Z",
      endInstant: "0999-12-31T23:00:00.000Z",
      createdInstant: "0999-12-31T21:00:00.000Z",
    }),
    idempotencyKey: "outside-persistence-range",
  })).rejects.toThrow("Reservation persistence instant must be from");
});

test("fixed transfer reclaims expired destination holds only with a successful transition", async () => {
  const { customer, dataSource, service } = await createFixture({ expiredHoldActorPrincipalId: "manager" });
  const direct = server.createBookingService({ dataSource, expiredHoldActorPrincipalId: "manager" });
  const destination = dataSource.getRepository("ReserbaseOccurrence");
  const scope = { organizationId: "organization-a" };
  const source = await destination.findOneByOrFail({ ...scope, occurrenceId: "occurrence-one" });
  await destination.insert({ ...source, occurrenceId: "occurrence-two" });
  async function reserve(bookingId: string, occurrenceId: string, partySize: number, expiring = false) {
    await service.create(customer, {
      auditEntryId: `audit-${bookingId}`,
      booking: booking(bookingId, {
        allocations: [], occurrenceId, partySize, serviceOfferingId: "offering-fixed",
        holdExpiresInstant: expiring ? "2026-07-16T00:01:00.000Z" as core.UtcInstant : null,
      }),
      idempotencyKey: `seed-${bookingId}`,
    });
  }
  await reserve("moving-booking", "occurrence-one", 2);
  await reserve("destination-hold", "occurrence-two", 1, true);
  await reserve("destination-confirmed", "occurrence-two", 3);
  useFixedDatabaseTime(dataSource, "2026-07-16T00:01:00.000Z");

  const move = (idempotencyKey: string) => direct.reschedulePublic(customer, {
    bookingId: "moving-booking",
    requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-two" },
    resourceSelections: [],
    idempotencyKey,
  });
  await expect(move("insufficient-after-expiry")).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
  const bookings = dataSource.getRepository("ReserbaseBooking");
  const audit = dataSource.getRepository("ReserbaseAuditEntry");
  await expect(bookings.findOneByOrFail({ ...scope, bookingId: "destination-hold" }))
    .resolves.toMatchObject({ status: "HOLD" });
  await expect(audit.countBy({ ...scope, action: "booking.hold.expired" })).resolves.toBe(0);
  await expect(destination.findOneByOrFail({ ...scope, occurrenceId: "occurrence-two" }))
    .resolves.toMatchObject({ reservedQuantity: 4 });

  await direct.cancelPublic(customer, {
    bookingId: "destination-confirmed", reason: null, idempotencyKey: "clear-live-destination",
  });
  // The remaining expired seat contributes to this destination's old 4-seat
  // capacity. A four-seat move succeeds only if it is released.
  await direct.changePartySizePublic(customer, {
    bookingId: "moving-booking", partySize: 4, resourceSelections: [], idempotencyKey: "grow-source",
  });
  await expect(move("move-after-expiry")).resolves.toMatchObject({ category: "VALUE" });
  await expect(bookings.findOneByOrFail({ ...scope, bookingId: "destination-hold" }))
    .resolves.toMatchObject({ status: "EXPIRED" });
  await expect(bookings.findOneByOrFail({ ...scope, bookingId: "moving-booking" }))
    .resolves.toMatchObject({ occurrenceId: "occurrence-two", partySize: 4 });
  await expect(destination.findOneByOrFail({ ...scope, occurrenceId: "occurrence-one" }))
    .resolves.toMatchObject({ reservedQuantity: 0 });
  await expect(destination.findOneByOrFail({ ...scope, occurrenceId: "occurrence-two" }))
    .resolves.toMatchObject({ reservedQuantity: 4 });
  await expect(audit.findOneByOrFail({ ...scope, action: "booking.hold.expired" }))
    .resolves.toMatchObject({ actorPrincipalId: "manager", requestId: customer.requestId });
});
