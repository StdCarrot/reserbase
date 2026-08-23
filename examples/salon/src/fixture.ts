import {
  calculateScheduleAvailability,
  createBookingLifecyclePolicySnapshot,
  createInventoryAllocationInputs,
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  planResourceAllocations,
  requireOrganizationContext,
  type AssignmentPolicy,
  type BookingStartInput,
  type InventoryAllocationInput,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { createBookingService } from "@reserbase/server";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";

const organizationId = "organization-a";
const scopeNodeId = "salon";
const poolId = "stylist-pool";
const eligibleStylistId = "stylist-eligible";
const ineligibleStylistId = "stylist-ineligible";
export const salonEvidenceDate = (() => {
  const value = new Date();
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCDate(value.getUTCDate() + 14);
  return value.toISOString().slice(0, 10);
})();
const startInstant = `${salonEvidenceDate}T10:00:00.000Z`;
const endInstant = `${salonEvidenceDate}T11:00:00.000Z`;
const changedInstant = "2026-07-16T01:00:00.000Z";

type SalonActor = "employee" | "manager";
type SalonMode = "automatic" | "deferred" | "manual" | "selected";

export interface SalonFixture {
  readonly evidenceSurface: "ENGINE_EVIDENCE";
  readonly evidenceLimitations: readonly string[];
  allocationTargets(bookingId: string): Promise<readonly string[]>;
  approveDeferred(bookingId: string): Promise<Readonly<{
    allocationTargets: readonly string[];
    status: string;
  }>>;
  assignManual(actor: SalonActor, bookingId: string): Promise<Readonly<{
    allocationTargets: readonly string[];
    status: string;
  }>>;
  availabilityForStylist(
    stylistId: string,
    localDate: string,
  ): Promise<ReturnType<typeof calculateScheduleAvailability>>;
  bookingState(bookingId: string): Promise<Readonly<{
    allocationTargets: readonly string[];
    status: string;
  }>>;
  close(): Promise<void>;
  committedTargets(): Promise<readonly string[]>;
  competeForLastStylist(): Promise<PromiseSettledResult<StoredIdempotencyOutcome>[]>;
  employeeResources(): readonly string[];
  reserveAutomatic(bookingId: string): Promise<Readonly<{ status: string }>>;
  reserveSelected(bookingId: string): Promise<Readonly<{ status: string }>>;
  submitDeferred(bookingId: string): Promise<Readonly<{
    allocationTargets: readonly string[];
    status: string;
  }>>;
  submitManual(bookingId: string): Promise<Readonly<{
    allocationTargets: readonly string[];
    status: string;
  }>>;
}

function context(principalId: string): TrustedOrganizationContext {
  return requireOrganizationContext(Object.freeze({
    principal: Object.freeze({ kind: "principal" as const, principalId }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: `salon-${principalId}`,
  }));
}

function schedule() {
  return createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "10:00", endTime: "18:00" }],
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

function offeringId(mode: SalonMode) {
  return `salon-${mode}`;
}

function requirementId(mode: SalonMode) {
  return `${mode}-stylist`;
}

function assignmentPolicy(mode: SalonMode): AssignmentPolicy {
  if (mode === "deferred") {
    return "ASSIGN_AT_APPROVAL";
  }
  if (mode === "manual") {
    return "MANUAL_ASSIGNMENT";
  }
  return "ASSIGN_AT_HOLD";
}

function lifecycle(mode: SalonMode) {
  const deferred = mode === "deferred";
  return createBookingLifecyclePolicySnapshot({
    approvalRequirementId: deferred ? "approval" : null,
    approvalRule: deferred ? "MANAGER" : null,
    paymentRequirementId: null,
    paymentTiming: null,
    assignmentPolicy: assignmentPolicy(mode),
    assignmentRequirementIds: [requirementId(mode)],
    cancellationCutoffMinutes: null,
    reschedulingCutoffMinutes: null,
  });
}

function outcomeStatus(outcome: StoredIdempotencyOutcome) {
  const payload = outcome.payload as Readonly<Record<string, unknown>>;
  return String(payload.status);
}

async function runFromBarrier<T>(operations: readonly (() => Promise<T>)[]) {
  let release: (() => void) | undefined;
  let ready = 0;
  let markReady: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const allReady = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const attempts = operations.map(async (operation) => {
    ready += 1;
    if (ready === operations.length) {
      markReady?.();
    }
    await gate;
    return operation();
  });
  await allReady;
  release?.();
  return Promise.allSettled(attempts);
}

export async function createSalonFixture(): Promise<SalonFixture> {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "salon_",
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: false,
  });
  await dataSource.initialize();
  await dataSource.runMigrations();

  const customer = context("customer");
  const employee = context("employee");
  const manager = context("manager");
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId,
    displayName: "Salon",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "customer", kind: "principal" },
    { principalId: "employee", kind: "principal" },
    { principalId: "manager", kind: "principal" },
  ]);
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId,
    kind: "LOCATION",
    displayName: "Salon",
    parentScopeNodeId: null,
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
    assignedScopeNodeIds: [scopeNodeId],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(manager, {
    membershipId: "manager-membership",
    principalId: "manager",
    roles: ["MANAGER"],
    assignedScopeNodeIds: [scopeNodeId],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.services.insert(customer, {
    serviceId: "hair-service",
    displayName: "Hair service",
    state: "ACTIVE",
  });
  for (const resourceId of [eligibleStylistId, ineligibleStylistId]) {
    await tenancy.resources.insert(customer, {
      resourceId,
      primaryScopeNodeId: scopeNodeId,
      additionalScopeNodeIds: [],
      displayName: resourceId,
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
  }
  await tenancy.resourcePools.insert(customer, {
    resourcePoolId: poolId,
    displayName: "Stylists",
    resourceIds: [eligibleStylistId, ineligibleStylistId],
    state: "ACTIVE",
  });

  const schedules = createTypeOrmScheduleRepository(dataSource);
  for (const resourceId of [eligibleStylistId, ineligibleStylistId]) {
    await schedules.replace(
      customer,
      createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
      schedule(),
    );
  }
  const requirements = createTypeOrmResourceRequirementRepository(dataSource);
  for (const mode of ["selected", "automatic", "deferred", "manual"] as const) {
    const serviceOfferingId = offeringId(mode);
    await tenancy.serviceOfferings.insert(customer, {
      serviceOfferingId,
      serviceId: "hair-service",
      scopeNodeId,
      displayName: `${mode} stylist`,
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    await requirements.replace(
      customer,
      createOfferingAssignmentPolicy({
        organizationId,
        serviceOfferingId,
        assignmentPolicy: assignmentPolicy(mode),
      }),
      [createResourceRequirement({
        organizationId,
        resourceRequirementId: requirementId(mode),
        serviceOfferingId,
        targetKind: "RESOURCE_POOL",
        targetId: poolId,
        resourceCount: 1,
        capacityUnitsPerResource: 1,
        customerSelectionAllowed: true,
        deferredPoolCapacity: 1,
        eligibleResourceIds: [eligibleStylistId],
      })],
    );
  }

  const service = createBookingService({ dataSource });

  function plannedAllocations(
    mode: SalonMode,
    bookingId: string,
    selectedResourceIds: readonly string[] = [],
  ): readonly InventoryAllocationInput[] {
    const serviceOfferingId = offeringId(mode);
    const proposal = planResourceAllocations({
      organizationId,
      serviceOfferingId,
      scopeNodeId,
      assignmentPolicy: createOfferingAssignmentPolicy({
        organizationId,
        serviceOfferingId,
        assignmentPolicy: assignmentPolicy(mode),
      }),
      requirements: [createResourceRequirement({
        organizationId,
        resourceRequirementId: requirementId(mode),
        serviceOfferingId,
        targetKind: "RESOURCE_POOL",
        targetId: poolId,
        resourceCount: 1,
        capacityUnitsPerResource: 1,
        customerSelectionAllowed: true,
        deferredPoolCapacity: 1,
        eligibleResourceIds: [eligibleStylistId],
      })],
      candidates: [
        {
          organizationId,
          resourceId: eligibleStylistId,
          scopeNodeIds: [scopeNodeId],
          resourcePoolIds: [poolId],
          assignmentEligible: true,
          state: "ACTIVE",
          capacity: { state: "VALUE", value: 1 },
        },
        {
          organizationId,
          resourceId: ineligibleStylistId,
          scopeNodeIds: [scopeNodeId],
          resourcePoolIds: [poolId],
          assignmentEligible: true,
          state: "ACTIVE",
          capacity: { state: "VALUE", value: 1 },
        },
      ],
      requests: mode === "manual" ? [] : [{
        resourceRequirementId: requirementId(mode),
        bookingAllocationIds: [`${bookingId}-stylist`],
        selectedResourceIds,
      }],
    });
    return createInventoryAllocationInputs(proposal.allocations.map((allocation) => ({
      ...allocation,
      allocationStartInstant: startInstant,
      allocationEndInstant: endInstant,
      timeZone: "UTC",
    })));
  }

  function booking(mode: SalonMode, bookingId: string): BookingStartInput {
    const selected = mode === "selected" ? [eligibleStylistId] : [];
    const allocations = plannedAllocations(mode, bookingId, selected);
    const requirements = mode === "deferred"
        ? ["approval", requirementId(mode)]
        : [requirementId(mode)];
    return {
      organizationId,
      bookingId,
      serviceOfferingId: offeringId(mode),
      scopeNodeId,
      createdByPrincipalId: "customer",
      occurrenceId: null,
      bookingSeriesId: null,
      recurrenceId: null,
      startInstant,
      endInstant,
      timeZone: "UTC",
      partySize: 1,
      participantIds: ["customer"],
      policySnapshot: lifecycle(mode),
      priceSnapshot: { amountMinor: 5_000, currency: "USD" },
      unmetRequirements: requirements,
      holdExpiresInstant: null,
      externalIdentifiers: {},
      metadata: {},
      createdInstant: "2026-07-16T00:00:00.000Z",
      allocations,
    };
  }

  async function create(mode: SalonMode, bookingId: string) {
    return service.create(customer, {
      auditEntryId: `audit-${bookingId}`,
      booking: booking(mode, bookingId),
      idempotencyKey: `create-${bookingId}`,
    });
  }

  async function allocationTargets(bookingId: string) {
    const rows = await dataSource.getRepository("ReserbaseBookingAllocation")
      .find({ where: { organizationId, bookingId }, order: { targetId: "ASC" } });
    return Object.freeze(rows.map(({ targetId }) => String(targetId)));
  }

  async function bookingState(bookingId: string) {
    const row = await dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ organizationId, bookingId });
    return Object.freeze({
      allocationTargets: await allocationTargets(bookingId),
      status: String(row.status),
    });
  }

  return Object.freeze<SalonFixture>({
    evidenceSurface: "ENGINE_EVIDENCE",
    evidenceLimitations: Object.freeze([
      "Browser presentation and administration remain Stage 3 evidence",
      "Payment, outbox, waitlist promotion, and protocol behavior are not executed",
      "The three-dialect contention matrix remains M2-T12 evidence",
    ]),
    allocationTargets,
    async approveDeferred(bookingId) {
      await service.approve(manager, {
        approvedInstant: changedInstant,
        auditEntryId: `audit-approve-${bookingId}`,
        bookingId,
        idempotencyKey: `approve-${bookingId}`,
        replacementAllocations: plannedAllocations(
          "deferred",
          `${bookingId}-approved`,
          [],
        ).map((allocation) => Object.freeze({
          ...allocation,
          targetKind: "RESOURCE" as const,
          targetId: eligibleStylistId,
        })),
        requirementId: "approval",
      });
      return bookingState(bookingId);
    },
    async assignManual(actor, bookingId) {
      await service.assign(actor === "manager" ? manager : employee, {
        assignedInstant: changedInstant,
        auditEntryId: `audit-assign-${actor}-${bookingId}`,
        bookingId,
        idempotencyKey: `assign-${actor}-${bookingId}`,
        replacementAllocations: createInventoryAllocationInputs([{
          bookingAllocationId: `${bookingId}-assigned`,
          resourceRequirementId: requirementId("manual"),
          targetKind: "RESOURCE",
          targetId: eligibleStylistId,
          quantity: 1,
          allocationStartInstant: startInstant,
          allocationEndInstant: endInstant,
          timeZone: "UTC",
        }]),
        requirementId: requirementId("manual"),
      });
      return bookingState(bookingId);
    },
    availabilityForStylist(stylistId, localDate) {
      if (stylistId !== eligibleStylistId) {
        return Promise.resolve(Object.freeze([]));
      }
      return Promise.resolve(calculateScheduleAvailability({
        schedule: schedule(),
        startLocalDate: localDate,
        endLocalDate: localDate,
        durationMinutes: 60,
        nowInstant: "2026-07-16T00:00:00.000Z",
      }));
    },
    bookingState,
    async close() {
      if (dataSource.isInitialized) {
        await dataSource.destroy();
      }
    },
    async committedTargets() {
      const rows = await dataSource.getRepository("ReserbaseBookingAllocation")
        .find({ where: { organizationId, targetKind: "RESOURCE" } });
      return Object.freeze(rows.map(({ targetId }) => String(targetId)).sort());
    },
    competeForLastStylist() {
      return runFromBarrier([
        () => create("selected", "selected-contender"),
        () => create("automatic", "automatic-contender"),
      ]);
    },
    employeeResources() {
      return Object.freeze([eligibleStylistId, ineligibleStylistId]);
    },
    async reserveAutomatic(bookingId) {
      const result = await create("automatic", bookingId);
      return Object.freeze({ status: outcomeStatus(result) });
    },
    async reserveSelected(bookingId) {
      const result = await create("selected", bookingId);
      return Object.freeze({ status: outcomeStatus(result) });
    },
    async submitDeferred(bookingId) {
      await create("deferred", bookingId);
      return bookingState(bookingId);
    },
    async submitManual(bookingId) {
      await create("manual", bookingId);
      return bookingState(bookingId);
    },
  });
}
