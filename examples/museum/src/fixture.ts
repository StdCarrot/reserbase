import {
  StableError,
  calculateScheduleAvailability,
  createBookingLifecyclePolicySnapshot,
  createFixedOccurrenceWaitlistTarget,
  createInventoryAllocationInputs,
  createSchedule,
  createScheduleOwnerReference,
  createWaitlistEntry,
  requireOrganizationContext,
  type BookingStartInput,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
  type WaitlistEntry,
} from "@reserbase/core";
import { createBookingService } from "@reserbase/server";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  createTypeOrmWaitlistRepository,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";

const organizationId = "organization-a";
const scopeNodeId = "museum";
const customerId = "customer";
const evidenceDate = (() => {
  const value = new Date();
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCDate(value.getUTCDate() + 14);
  return value.toISOString().slice(0, 10);
})();
const fixedStart = `${evidenceDate}T10:00:00.000Z`;
const fixedEnd = `${evidenceDate}T11:00:00.000Z`;
const createdInstant = "2026-07-16T00:00:00.000Z";

type FixedKind = "finite" | "unlimited";
type FlexibleKind = "finite" | "unlimited";

export interface MuseumFixture {
  readonly evidenceSurface: "ENGINE_EVIDENCE";
  readonly evidenceLimitations: readonly string[];
  bookingState(bookingId: string): Promise<Readonly<{
    partySize: number;
    status: string;
  }>>;
  changeFixedPartySize(bookingId: string, partySize: number): Promise<void>;
  close(): Promise<void>;
  competeFixedFinite(
    inputs: readonly Readonly<{ bookingId: string; quantity: number }>[],
  ): Promise<PromiseSettledResult<StoredIdempotencyOutcome>[]>;
  joinFixedWaitlist(entryId: string, quantity: number): Promise<WaitlistEntry>;
  occurrenceState(occurrenceId: string): Promise<Readonly<{
    capacity: number | null;
    capacityState: string;
    reservedQuantity: number | null;
  }>>;
  publishedRemaining(occurrenceId: string): number;
  reserveFixed(
    kind: FixedKind,
    bookingId: string,
    quantity: number,
  ): Promise<Readonly<{ status: string }>>;
  reserveFlexible(
    kind: FlexibleKind,
    bookingId: string,
    quantity: number,
    localTime: string,
  ): Promise<Readonly<{ status: string }>>;
  transitionSnapshot(bookingId: string): Promise<unknown>;
  unlimitedWaitlistTarget(): never;
}

function context(): TrustedOrganizationContext {
  return requireOrganizationContext(Object.freeze({
    principal: Object.freeze({ kind: "principal" as const, principalId: customerId }),
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: "museum-customer",
  }));
}

function admissionSchedule() {
  return createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "09:00", endTime: "17:00" }],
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

function policy() {
  return createBookingLifecyclePolicySnapshot({
    approvalRequirementId: null,
    paymentRequirementId: null,
    paymentTiming: null,
    assignmentRequirementIds: [],
    cancellationCutoffMinutes: null,
    reschedulingCutoffMinutes: null,
  });
}

function status(outcome: StoredIdempotencyOutcome) {
  return String((outcome.payload as Readonly<Record<string, unknown>>).status);
}

function occurrenceId(kind: FixedKind) {
  return `fixed-${kind}`;
}

function fixedOfferingId(kind: FixedKind) {
  return `fixed-${kind}-offering`;
}

function flexibleOfferingId(kind: FlexibleKind) {
  return `flexible-${kind}-offering`;
}

function flexibleResourceId(kind: FlexibleKind) {
  return `flexible-${kind}-admission`;
}

async function runFromBarrier<T, R>(
  inputs: readonly T[],
  operation: (input: T) => Promise<R>,
) {
  let release: (() => void) | undefined;
  let ready = 0;
  let markReady: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const allReady = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const attempts = inputs.map(async (input) => {
    ready += 1;
    if (ready === inputs.length) {
      markReady?.();
    }
    await gate;
    return operation(input);
  });
  await allReady;
  release?.();
  return Promise.allSettled(attempts);
}

export async function createMuseumFixture(): Promise<MuseumFixture> {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "museum_",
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

  const customer = context();
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId,
    displayName: "Museum",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: customerId,
    kind: "principal",
  });
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId,
    kind: "LOCATION",
    displayName: "Museum",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(customer, {
    membershipId: "customer-membership",
    principalId: customerId,
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: [],
    permissionIds: [],
    state: "ACTIVE",
  });
  await tenancy.services.insert(customer, {
    serviceId: "museum-admission",
    displayName: "Museum admission",
    state: "ACTIVE",
  });

  for (const kind of ["finite", "unlimited"] as const) {
    await tenancy.serviceOfferings.insert(customer, {
      serviceOfferingId: fixedOfferingId(kind),
      serviceId: "museum-admission",
      scopeNodeId,
      displayName: `Fixed ${kind} admission`,
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(customer, {
      serviceOfferingId: flexibleOfferingId(kind),
      serviceId: "museum-admission",
      scopeNodeId,
      displayName: `Flexible ${kind} admission`,
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    await tenancy.resources.insert(customer, {
      resourceId: flexibleResourceId(kind),
      primaryScopeNodeId: scopeNodeId,
      additionalScopeNodeIds: [],
      displayName: `${kind} admission capacity`,
      capacity: kind === "finite"
        ? { state: "VALUE", value: 3 }
        : { state: "UNLIMITED" },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
  }

  await dataSource.getRepository("ReserbaseOccurrence").insert([
    {
      organizationId,
      occurrenceId: occurrenceId("finite"),
      serviceOfferingId: fixedOfferingId("finite"),
      scopeNodeId,
      startAt: new Date(fixedStart),
      endAt: new Date(fixedEnd),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 4,
      reservedQuantity: 0,
    },
    {
      organizationId,
      occurrenceId: occurrenceId("unlimited"),
      serviceOfferingId: fixedOfferingId("unlimited"),
      scopeNodeId,
      startAt: new Date(fixedStart),
      endAt: new Date(fixedEnd),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "UNLIMITED",
      capacity: null,
      reservedQuantity: null,
    },
  ]);
  const schedules = createTypeOrmScheduleRepository(dataSource);
  for (const kind of ["finite", "unlimited"] as const) {
    await schedules.replace(
      customer,
      createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: fixedOfferingId(kind),
      }),
      admissionSchedule(),
    );
    await schedules.replace(
      customer,
      createScheduleOwnerReference({
        kind: "RESOURCE",
        ownerId: flexibleResourceId(kind),
      }),
      admissionSchedule(),
    );
  }

  const service = createBookingService({ dataSource });

  function booking(
    bookingId: string,
    serviceOfferingId: string,
    partySize: number,
    startInstant: string,
    endInstant: string,
    targetOccurrenceId: string | null,
    resourceId: string | null,
  ): BookingStartInput {
    return {
      organizationId,
      bookingId,
      serviceOfferingId,
      scopeNodeId,
      createdByPrincipalId: customerId,
      occurrenceId: targetOccurrenceId,
      bookingSeriesId: null,
      recurrenceId: null,
      startInstant,
      endInstant,
      timeZone: "UTC",
      partySize,
      participantIds: [customerId],
      policySnapshot: policy(),
      priceSnapshot: { amountMinor: 1_000, currency: "USD" },
      unmetRequirements: [],
      holdExpiresInstant: null,
      externalIdentifiers: {},
      metadata: {},
      createdInstant,
      allocations: resourceId === null ? [] : createInventoryAllocationInputs([{
        bookingAllocationId: `${bookingId}-admission`,
        resourceRequirementId: null,
        targetKind: "RESOURCE",
        targetId: resourceId,
        quantity: partySize,
        allocationStartInstant: startInstant,
        allocationEndInstant: endInstant,
        timeZone: "UTC",
      }]),
    };
  }

  async function reserveFixed(
    kind: FixedKind,
    bookingId: string,
    quantity: number,
  ) {
    const outcome = await service.create(customer, {
      auditEntryId: `audit-${bookingId}`,
      booking: booking(
        bookingId,
        fixedOfferingId(kind),
        quantity,
        fixedStart,
        fixedEnd,
        occurrenceId(kind),
        null,
      ),
      idempotencyKey: `create-${bookingId}`,
    });
    return Object.freeze({ status: status(outcome) });
  }

  async function occurrenceState(targetOccurrenceId: string) {
    const row = await dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ organizationId, occurrenceId: targetOccurrenceId });
    return Object.freeze({
      capacity: row.capacity === null ? null : Number(row.capacity),
      capacityState: String(row.capacityState),
      reservedQuantity: row.reservedQuantity === null
        ? null
        : Number(row.reservedQuantity),
    });
  }

  return Object.freeze<MuseumFixture>({
    evidenceSurface: "ENGINE_EVIDENCE",
    evidenceLimitations: Object.freeze([
      "Browser admission presentation remains Stage 3 evidence",
      "Waitlist promotion remains Stage 5 evidence",
      "Payment and outbox behavior are not executed",
      "The three-dialect contention matrix remains M2-T12 evidence",
    ]),
    async bookingState(bookingId) {
      const row = await dataSource.getRepository("ReserbaseBooking")
        .findOneByOrFail({ organizationId, bookingId });
      return Object.freeze({ partySize: Number(row.partySize), status: String(row.status) });
    },
    async changeFixedPartySize(bookingId, partySize) {
      await service.changePartySize(customer, {
        allocations: [],
        auditEntryId: `audit-party-size-${bookingId}`,
        bookingId,
        changedInstant: "2026-07-16T01:00:00.000Z",
        idempotencyKey: `party-size-${bookingId}`,
        partySize,
      });
    },
    async close() {
      if (dataSource.isInitialized) {
        await dataSource.destroy();
      }
    },
    competeFixedFinite(inputs) {
      return runFromBarrier(inputs, ({ bookingId, quantity }) => (
        service.create(customer, {
          auditEntryId: `audit-${bookingId}`,
          booking: booking(
            bookingId,
            fixedOfferingId("finite"),
            quantity,
            fixedStart,
            fixedEnd,
            occurrenceId("finite"),
            null,
          ),
          idempotencyKey: `create-${bookingId}`,
        })
      ));
    },
    async joinFixedWaitlist(entryId, quantity) {
      const entry = createWaitlistEntry({
        organizationId,
        waitlistEntryId: entryId,
        createdByPrincipalId: customerId,
        target: createFixedOccurrenceWaitlistTarget({
          kind: "FIXED_OCCURRENCE",
          serviceOfferingId: fixedOfferingId("finite"),
          scopeNodeId,
          occurrenceId: occurrenceId("finite"),
          bookingSeriesId: null,
          recurrenceId: null,
          capacityState: "FINITE",
        }),
        quantity,
        promotionPolicy: "FIFO_HOLD",
        state: "WAITING",
        eligibility: { status: "ELIGIBLE" },
        offerExpiresAt: null,
        promotionClaim: null,
        createdAt: "2026-07-16T00:10:00.000Z",
        updatedAt: "2026-07-16T00:10:00.000Z",
      });
      await createTypeOrmWaitlistRepository(dataSource).insert(customer, entry);
      return (await createTypeOrmWaitlistRepository(dataSource).findById(
        customer,
        entryId,
      ))!;
    },
    occurrenceState,
    publishedRemaining(targetOccurrenceId) {
      return targetOccurrenceId === occurrenceId("finite") ? 4 : Infinity;
    },
    reserveFixed,
    async reserveFlexible(kind, bookingId, quantity, localTime) {
      const start = `${evidenceDate}T${localTime}:00.000Z`;
      const candidates = calculateScheduleAvailability({
        schedule: admissionSchedule(),
        startLocalDate: evidenceDate,
        endLocalDate: evidenceDate,
        durationMinutes: 60,
        nowInstant: createdInstant,
      });
      const candidate = candidates.find(({ startInstant }) => startInstant === start);
      if (candidate === undefined) {
        throw new StableError(
          "SCHEDULE_NOT_AVAILABLE",
          "The requested admission time is not available.",
        );
      }
      const outcome = await service.create(customer, {
        auditEntryId: `audit-${bookingId}`,
        booking: booking(
          bookingId,
          flexibleOfferingId(kind),
          quantity,
          candidate.startInstant,
          candidate.endInstant,
          null,
          flexibleResourceId(kind),
        ),
        idempotencyKey: `create-${bookingId}`,
      });
      return Object.freeze({ status: status(outcome) });
    },
    async transitionSnapshot(bookingId) {
      const bookingRow = await dataSource.getRepository("ReserbaseBooking")
        .findOneByOrFail({ organizationId, bookingId });
      const allocations = await dataSource.getRepository("ReserbaseBookingAllocation")
        .find({ where: { organizationId, bookingId } });
      return Object.freeze({
        allocations: allocations.map(({ bookingAllocationId, quantity, targetId }) => ({
          bookingAllocationId,
          quantity: Number(quantity),
          targetId,
        })),
        audits: await dataSource.getRepository("ReserbaseAuditEntry")
          .countBy({ organizationId }),
        booking: { partySize: Number(bookingRow.partySize), status: bookingRow.status },
        idempotencyRecords: await dataSource.getRepository("ReserbaseIdempotencyRecord")
          .countBy({ organizationId }),
        occurrence: await occurrenceState(occurrenceId("finite")),
      });
    },
    unlimitedWaitlistTarget(): never {
      const createTarget = createFixedOccurrenceWaitlistTarget as unknown as (
        value: Readonly<{
          bookingSeriesId: null;
          capacityState: "UNLIMITED";
          kind: "FIXED_OCCURRENCE";
          occurrenceId: string;
          recurrenceId: null;
          scopeNodeId: string;
          serviceOfferingId: string;
        }>,
      ) => never;
      return createTarget({
        kind: "FIXED_OCCURRENCE",
        serviceOfferingId: fixedOfferingId("unlimited"),
        scopeNodeId,
        occurrenceId: occurrenceId("unlimited"),
        bookingSeriesId: null,
        recurrenceId: null,
        capacityState: "UNLIMITED",
      });
    },
  });
}
