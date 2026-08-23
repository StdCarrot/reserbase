import {
  bookingConsumesCapacity,
  calculateScheduleAvailability,
  createBookingLifecyclePolicySnapshot,
  createInventoryAllocationInputs,
  createInventoryGuardKeys,
  createPolicyOwnerReference,
  createSchedule,
  createScheduleOwnerReference,
  localDateTimeForInstant,
  requireOrganizationContext,
  resolveInheritedPolicy,
  type AvailabilitySlot,
  type BookingStatus,
  type InventoryGuardKey,
  type PolicyAssignment,
  type ResolvedInheritedPolicy,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { createBookingService } from "@reserbase/server";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  retryInventoryTransaction,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";

const organizationId = "organization-a";
const locationId = "location";
const roomId = "meeting-room";
const offeringId = "meeting-room-on-demand";
const timeZone = "America/New_York";
const nowInstant = "2026-07-01T00:00:00.000Z";

type FixtureActor =
  | "customer"
  | "employee"
  | "manager"
  | "organizationAdmin"
  | "otherOrganizationManager";

export interface MeetingRoomReservationInput {
  readonly auditEntryId?: string;
  readonly bookingId: string;
  readonly durationMinutes: number;
  readonly holdExpiresInstant?: string;
  readonly idempotencyKey: string;
  readonly meetingPurpose?: string;
  readonly startInstant: string;
  readonly status?: "CONFIRMED" | "HOLD";
}

export interface MeetingRoomCancellationInput {
  readonly auditEntryId: string;
  readonly bookingId: string;
  readonly idempotencyKey: string;
  readonly reason: string | null;
}

export interface MeetingRoomRescheduleInput {
  readonly bookingId: string;
  readonly durationMinutes: number;
  readonly idempotencyKey: string;
  readonly startInstant: string;
}

export interface MeetingRoomPartySizeInput {
  readonly bookingId: string;
  readonly durationMinutes: number;
  readonly idempotencyKey: string;
  readonly partySize: number;
  readonly startInstant: string;
}

export interface MeetingRoomFixture {
  readonly evidenceSurface: "ENGINE_EVIDENCE";
  readonly evidenceLimitations: readonly string[];
  activeQuantity(startInstant: string): Promise<number>;
  availability(input: Readonly<{
    displayTimeZone?: string;
    durationMinutes: number;
    localDate: string;
  }>): Promise<readonly AvailabilitySlot[]>;
  bookingStatus(bookingId: string): Promise<BookingStatus | null>;
  cancel(input: MeetingRoomCancellationInput): Promise<StoredIdempotencyOutcome>;
  changePartySize(
    input: MeetingRoomPartySizeInput,
  ): Promise<StoredIdempotencyOutcome>;
  close(): Promise<void>;
  counts(): Promise<Readonly<{
    allocations: number;
    audits: number;
    bookings: number;
    idempotencyRecords: number;
  }>>;
  findRoom(actor: FixtureActor): Promise<unknown>;
  managerCanManage(scopeNodeId: string): Promise<boolean>;
  meetingPurpose(bookingId: string): string | null;
  policyAssignment(
    ownerId: string,
    policyKey: string,
  ): Promise<PolicyAssignment | null>;
  reserve(input: MeetingRoomReservationInput): Promise<StoredIdempotencyOutcome>;
  resolvePolicy(
    policyKey: string,
    target: "offering" | "room",
  ): Promise<ResolvedInheritedPolicy>;
  reschedule(input: MeetingRoomRescheduleInput): Promise<StoredIdempotencyOutcome>;
  retryEvidence(transientFailures: number): Promise<Readonly<{
    attempts: number;
    value: "committed";
  }>>;
  timeEvidence(): Readonly<{
    changedDisplayInstants: readonly string[];
    crossDateGuardKeys: readonly InventoryGuardKey[];
    fallBackStarts: readonly string[];
    originalInstants: readonly string[];
    springForwardStarts: readonly string[];
  }>;
}

function context(
  activeOrganizationId: string,
  principalId: string,
): TrustedOrganizationContext {
  return requireOrganizationContext(Object.freeze({
    principal: Object.freeze({ kind: "principal" as const, principalId }),
    organizationId: activeOrganizationId,
    locale: "en",
    timeZone,
    permissions: Object.freeze([]),
    requestId: `meeting-room-${activeOrganizationId}-${principalId}`,
  }));
}

function meetingRoomSchedule() {
  return createSchedule({
    timeZone,
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "09:10", endTime: "17:10" }],
    }],
    exceptions: [],
    startIncrementMinutes: 30,
    duration: {
      kind: "RANGE",
      minimumMinutes: 30,
      maximumMinutes: 120,
      incrementMinutes: 30,
    },
    setupBufferMinutes: 10,
    cleanupBufferMinutes: 20,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

function lifecyclePolicy() {
  return createBookingLifecyclePolicySnapshot({
    approvalRequirementId: null,
    paymentRequirementId: null,
    paymentTiming: null,
    assignmentRequirementIds: [],
    cancellationCutoffMinutes: 60,
    reschedulingCutoffMinutes: 60,
  });
}

function policy(
  kind: PolicyAssignment["owner"]["kind"],
  ownerId: string,
  policyKey: string,
  value: PolicyAssignment["value"],
): PolicyAssignment {
  return Object.freeze({
    owner: createPolicyOwnerReference({ kind, ownerId, organizationId }),
    policyKey,
    value,
  });
}

function dstSchedule(
  localStart: string,
  localEnd: string,
  startIncrementMinutes: number,
) {
  return createSchedule({
    timeZone,
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: localStart, endTime: localEnd }],
    }],
    exceptions: [],
    startIncrementMinutes,
    duration: { kind: "FIXED", minutes: 30 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

function outcomeBody(outcome: StoredIdempotencyOutcome) {
  return outcome.payload as Readonly<Record<string, unknown>>;
}

export async function createMeetingRoomFixture(): Promise<MeetingRoomFixture> {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "meeting_room_",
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

  const customer = context(organizationId, "customer");
  const employee = context(organizationId, "employee");
  const manager = context(organizationId, "manager");
  const organizationAdmin = context(organizationId, "organization-admin");
  const otherOrganizationManager = context("organization-b", "other-manager");
  const actors = Object.freeze({
    customer,
    employee,
    manager,
    organizationAdmin,
    otherOrganizationManager,
  });
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId,
    displayName: "Meeting Room Organization",
    state: "ACTIVE",
  });
  await tenancy.systemOrganizations.insert({
    organizationId: "organization-b",
    displayName: "Other Organization",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "customer", kind: "principal" },
    { principalId: "employee", kind: "principal" },
    { principalId: "manager", kind: "principal" },
    { principalId: "organization-admin", kind: "principal" },
    { principalId: "other-manager", kind: "principal" },
  ]);
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId: locationId,
    kind: "LOCATION",
    displayName: "Meeting Room Location",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId: "outside-subtree",
    kind: "REGION",
    displayName: "Outside Subtree",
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
  await tenancy.memberships.insert(manager, {
    membershipId: "manager-membership",
    principalId: "manager",
    roles: ["MANAGER"],
    assignedScopeNodeIds: [locationId],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(employee, {
    membershipId: "employee-membership",
    principalId: "employee",
    roles: ["EMPLOYEE"],
    assignedScopeNodeIds: [locationId],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(organizationAdmin, {
    membershipId: "organization-admin-membership",
    principalId: "organization-admin",
    roles: ["ORG_ADMIN"],
    assignedScopeNodeIds: [],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(otherOrganizationManager, {
    membershipId: "other-manager-membership",
    principalId: "other-manager",
    roles: ["ORG_ADMIN"],
    assignedScopeNodeIds: [],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.resources.insert(customer, {
    resourceId: roomId,
    primaryScopeNodeId: locationId,
    additionalScopeNodeIds: [],
    displayName: "Meeting Room",
    capacity: { state: "VALUE", value: 1 },
    ownership: { kind: "ORGANIZATION" },
    state: "ACTIVE",
  });
  await tenancy.services.insert(customer, {
    serviceId: "meeting-room-service",
    displayName: "Meeting Room Reservation",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(customer, {
    serviceOfferingId: offeringId,
    serviceId: "meeting-room-service",
    scopeNodeId: locationId,
    displayName: "Meeting Room On Demand",
    inventoryMode: "ON_DEMAND",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: null,
    state: "ACTIVE",
  });

  const schedules = createTypeOrmScheduleRepository(dataSource);
  const schedule = meetingRoomSchedule();
  await schedules.replace(
    customer,
    createScheduleOwnerReference({ kind: "RESOURCE", ownerId: roomId }),
    schedule,
  );
  await schedules.replace(
    customer,
    createScheduleOwnerReference({ kind: "OFFERING", ownerId: offeringId }),
    schedule,
  );

  for (const assignment of [
    policy("ORGANIZATION", organizationId, "booking-window", {
      state: "VALUE",
      value: 365,
    }),
    policy("SCOPE", locationId, "booking-window", { state: "INHERIT" }),
    policy("OFFERING", offeringId, "booking-window", { state: "INHERIT" }),
    policy("ORGANIZATION", organizationId, "approval", {
      state: "VALUE",
      value: true,
    }),
    policy("SCOPE", locationId, "approval", { state: "DISABLED" }),
    policy("ORGANIZATION", organizationId, "capacity-limit", {
      state: "VALUE",
      value: 1,
    }),
    policy("RESOURCE", roomId, "capacity-limit", { state: "UNLIMITED" }),
  ]) {
    await tenancy.policyAssignments.put(customer, assignment);
  }

  const bookingService = createBookingService({ dataSource });
  const meetingPurposes = new Map<string, string>();

  const availability = async (input: Readonly<{
    displayTimeZone?: string;
    durationMinutes: number;
    localDate: string;
  }>) => {
    const stored = await schedules.find(
      customer,
      createScheduleOwnerReference({ kind: "OFFERING", ownerId: offeringId }),
    );
    if (stored === null) {
      throw new TypeError("Meeting-room schedule is unavailable.");
    }
    return calculateScheduleAvailability({
      schedule: stored,
      startLocalDate: input.localDate,
      endLocalDate: input.localDate,
      durationMinutes: input.durationMinutes,
      nowInstant,
      ...(input.displayTimeZone === undefined
        ? {}
        : { displayTimeZone: input.displayTimeZone }),
    });
  };

  const candidate = async (startInstant: string, durationMinutes: number) => {
    const localDate = localDateTimeForInstant({
      instant: startInstant,
      timeZone,
    }).localDate;
    const candidates = await availability({ localDate, durationMinutes });
    const match = candidates.find((entry) => entry.startInstant === startInstant);
    if (match === undefined) {
      throw new TypeError("Requested start instant is not available in the schedule.");
    }
    return match;
  };

  const reserve = async (input: MeetingRoomReservationInput) => {
    if (
      input.status === "HOLD"
      && input.holdExpiresInstant === undefined
    ) {
      throw new TypeError("HOLD evidence requires an expiration instant.");
    }
    const selected = await candidate(input.startInstant, input.durationMinutes);
    const holdExpiresInstant = input.status === "HOLD"
      ? input.holdExpiresInstant as string
      : null;
    const result = await bookingService.create(customer, {
      auditEntryId: input.auditEntryId ?? `audit-${input.bookingId}`,
      idempotencyKey: input.idempotencyKey,
      booking: {
        organizationId,
        bookingId: input.bookingId,
        serviceOfferingId: offeringId,
        scopeNodeId: locationId,
        createdByPrincipalId: "customer",
        occurrenceId: null,
        bookingSeriesId: null,
        recurrenceId: null,
        startInstant: selected.startInstant,
        endInstant: selected.endInstant,
        timeZone,
        partySize: 1,
        participantIds: ["customer"],
        policySnapshot: lifecyclePolicy(),
        priceSnapshot: { amountMinor: 0, currency: "USD" },
        unmetRequirements: [],
        holdExpiresInstant,
        externalIdentifiers: {},
        metadata: {},
        createdInstant: input.status === "HOLD"
          ? "2026-07-14T00:00:00.000Z"
          : "2026-07-16T00:00:00.000Z",
        allocations: createInventoryAllocationInputs([{
          bookingAllocationId: `allocation-${input.bookingId}`,
          resourceRequirementId: null,
          targetKind: "RESOURCE",
          targetId: roomId,
          quantity: 1,
          allocationStartInstant: selected.allocationStartInstant,
          allocationEndInstant: selected.allocationEndInstant,
          timeZone,
        }]),
      },
    });
    if (input.meetingPurpose !== undefined) {
      meetingPurposes.set(input.bookingId, input.meetingPurpose);
    }
    return result;
  };

  const timeEvidence = () => {
    const springForwardStarts = calculateScheduleAvailability({
      schedule: dstSchedule("02:10", "03:40", 30),
      startLocalDate: "2026-03-08",
      endLocalDate: "2026-03-08",
      durationMinutes: 30,
      nowInstant: "2026-03-01T00:00:00.000Z",
    }).map(({ startInstant }) => startInstant);
    const fallBackStarts = calculateScheduleAvailability({
      schedule: dstSchedule("01:10", "02:10", 60),
      startLocalDate: "2026-11-01",
      endLocalDate: "2026-11-01",
      durationMinutes: 30,
      nowInstant: "2026-10-01T00:00:00.000Z",
    }).map(({ startInstant }) => startInstant);
    const originalInstants = calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 30,
      nowInstant,
    }).map(({ startInstant }) => startInstant);
    const changedDisplayInstants = calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 30,
      nowInstant,
      displayTimeZone: "Asia/Seoul",
    }).map(({ startInstant }) => startInstant);
    const crossDateAllocations = createInventoryAllocationInputs([{
      bookingAllocationId: "cross-date-allocation",
      resourceRequirementId: null,
      targetKind: "RESOURCE",
      targetId: roomId,
      quantity: 1,
      allocationStartInstant: "2026-07-21T03:50:00.000Z",
      allocationEndInstant: "2026-07-21T04:10:00.000Z",
      timeZone,
    }]);
    return Object.freeze({
      changedDisplayInstants: Object.freeze(changedDisplayInstants),
      crossDateGuardKeys: createInventoryGuardKeys(
        organizationId,
        crossDateAllocations,
      ),
      fallBackStarts: Object.freeze(fallBackStarts),
      originalInstants: Object.freeze(originalInstants),
      springForwardStarts: Object.freeze(springForwardStarts),
    });
  };

  return Object.freeze<MeetingRoomFixture>({
    evidenceSurface: "ENGINE_EVIDENCE",
    evidenceLimitations: Object.freeze([
      "This fixture does not exercise REST or browser surfaces",
      "CC-10 waitlist promotion is outside this fixture",
      "CC-12 requires the three-dialect contention matrix",
    ]),
    async activeQuantity(startInstant) {
      const rows = await dataSource.getRepository("ReserbaseBooking").findBy({
        organizationId,
        startAt: new Date(startInstant),
      });
      const [{ databaseTime }] = await dataSource.query(
        "SELECT CURRENT_TIMESTAMP AS databaseTime",
      ) as Array<{ databaseTime: string }>;
      const now = new Date(`${databaseTime.replace(" ", "T")}Z`);
      return rows.reduce((quantity, row) => (
        bookingConsumesCapacity(
          row.status as BookingStatus,
          row.holdExpiresAt as Date | null,
          now,
        )
          ? quantity + Number(row.partySize)
          : quantity
      ), 0);
    },
    availability,
    async bookingStatus(bookingId) {
      const row = await dataSource.getRepository("ReserbaseBooking").findOneBy({
        organizationId,
        bookingId,
      });
      return row === null ? null : row.status as BookingStatus;
    },
    cancel(input) {
      return bookingService.cancel(customer, {
        ...input,
        cancelledInstant: "2026-07-16T01:00:00.000Z",
      });
    },
    async changePartySize(input) {
      const selected = await candidate(input.startInstant, input.durationMinutes);
      return bookingService.changePartySize(customer, {
        allocations: createInventoryAllocationInputs([{
          bookingAllocationId: `allocation-${input.bookingId}-party-size`,
          resourceRequirementId: null,
          targetKind: "RESOURCE",
          targetId: roomId,
          quantity: input.partySize,
          allocationStartInstant: selected.allocationStartInstant,
          allocationEndInstant: selected.allocationEndInstant,
          timeZone,
        }]),
        auditEntryId: `audit-${input.bookingId}-party-size`,
        bookingId: input.bookingId,
        changedInstant: "2026-07-16T00:30:00.000Z",
        idempotencyKey: input.idempotencyKey,
        partySize: input.partySize,
      });
    },
    async close() {
      if (dataSource.isInitialized) {
        await dataSource.destroy();
      }
    },
    async counts() {
      const [allocations, audits, bookings, idempotencyRecords] = await Promise.all([
        dataSource.getRepository("ReserbaseBookingAllocation").count(),
        dataSource.getRepository("ReserbaseAuditEntry").count(),
        dataSource.getRepository("ReserbaseBooking").count(),
        dataSource.getRepository("ReserbaseIdempotencyRecord").count(),
      ]);
      return Object.freeze({ allocations, audits, bookings, idempotencyRecords });
    },
    findRoom(actor) {
      return tenancy.resources.findById(actors[actor], roomId);
    },
    managerCanManage(scopeNodeId) {
      return tenancy.scopeHierarchy.managerCanManageScope(manager, scopeNodeId);
    },
    meetingPurpose(bookingId) {
      return meetingPurposes.get(bookingId) ?? null;
    },
    policyAssignment(ownerId, policyKey) {
      return tenancy.policyAssignments.find(
        customer,
        createPolicyOwnerReference({
          organizationId,
          kind: ownerId === locationId ? "SCOPE" : "ORGANIZATION",
          ownerId,
        }),
        policyKey,
      );
    },
    reserve,
    async resolvePolicy(policyKey, target) {
      const localOwner = target === "offering"
        ? { kind: "OFFERING" as const, ownerId: offeringId }
        : { kind: "RESOURCE" as const, ownerId: roomId };
      const resolutionInput = await tenancy.policyAssignments.loadResolutionInput(
        customer,
        { policyKey, localOwner },
      );
      return resolveInheritedPolicy(resolutionInput);
    },
    async reschedule(input) {
      const selected = await candidate(input.startInstant, input.durationMinutes);
      return bookingService.reschedule(customer, {
        allocations: createInventoryAllocationInputs([{
          bookingAllocationId: `allocation-${input.bookingId}-rescheduled`,
          resourceRequirementId: null,
          targetKind: "RESOURCE",
          targetId: roomId,
          quantity: 1,
          allocationStartInstant: selected.allocationStartInstant,
          allocationEndInstant: selected.allocationEndInstant,
          timeZone,
        }]),
        auditEntryId: `audit-${input.bookingId}-rescheduled`,
        bookingId: input.bookingId,
        endInstant: selected.endInstant,
        idempotencyKey: input.idempotencyKey,
        rescheduledInstant: "2026-07-16T01:00:00.000Z",
        startInstant: selected.startInstant,
        timeZone,
      });
    },
    async retryEvidence(transientFailures) {
      let attempts = 0;
      return retryInventoryTransaction(async () => {
        attempts += 1;
        if (attempts <= transientFailures) {
          throw Object.freeze({ code: "SQLITE_BUSY" });
        }
        return Object.freeze({ attempts, value: "committed" as const });
      }, {
        baseDelayMilliseconds: 0,
        delay: async () => undefined,
        random: () => 0,
      });
    },
    timeEvidence,
  });
}
