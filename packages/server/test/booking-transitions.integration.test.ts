import * as core from "@reserbase/core";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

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
  requestId = `request-${organizationId}-${principalId}`,
) {
  return core.requireOrganizationContext(Object.freeze({
    principal: Object.freeze({ kind: "principal" as const, principalId }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId,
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

async function createFixture() {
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

  const customer = context("organization-a", "customer");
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
    permissionIds: [],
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
  await schedules.replace(
    customer,
    core.createScheduleOwnerReference({
      kind: "OFFERING",
      ownerId: "offering-fixed",
    }),
    schedule(),
  );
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
    service: serviceFactory()({ dataSource }),
  };
}

function body(outcome: StoredOutcome) {
  return outcome.payload as Readonly<Record<string, unknown>>;
}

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
  test("derives a booking create command from current transaction state", async () => {
    const fixture = await createFixture();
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

  test("books an available pool alternative when the first resource is occupied", async () => {
    const fixture = await createFixture();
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

  test("automatically assigns an active pool resource associated with the offering scope", async () => {
    const fixture = await createFixture();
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
    const fixture = await createFixture();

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
