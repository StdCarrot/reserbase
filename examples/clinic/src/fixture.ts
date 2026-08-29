import {
  StableError,
  createBookingLifecyclePolicySnapshot,
  createInventoryAllocationInputs,
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  planResourceAllocations,
  requireOrganizationContext,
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
const locationId = "clinic-location";
const offeringId = "consultation-offering";
const timeZone = "UTC";
const evidenceDate = (() => {
  const value = new Date();
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCDate(value.getUTCDate() + 14);
  return value.toISOString().slice(0, 10);
})();
export const clinicEvidenceInstants = Object.freeze({
  start: `${evidenceDate}T10:00:00.000Z`,
  end: `${evidenceDate}T11:00:00.000Z`,
});
const startInstant = clinicEvidenceInstants.start;
const endInstant = clinicEvidenceInstants.end;

type SpecialtyId = "cardiology" | "dermatology" | "general";

export interface ClinicReservationInput {
  readonly bookingId: string;
  readonly practitionerId?: string;
  readonly schedulingFields?: Readonly<{ visitType: "FOLLOW_UP" | "INITIAL" }>;
  readonly specialtyId?: SpecialtyId;
}

interface PractitionerFact {
  readonly configured: boolean;
  readonly practitionerId: string;
  readonly scopeNodeId: string;
  readonly specialties: readonly SpecialtyId[];
}

export interface ClinicReservationResult {
  readonly outcome: StoredIdempotencyOutcome;
  readonly practitionerId: string;
  readonly specialtyId: SpecialtyId;
}

export interface ClinicFixture {
  readonly evidenceSurface: "ENGINE_EVIDENCE";
  readonly evidenceLimitations: readonly string[];
  allocations(bookingId: string): Promise<readonly Readonly<{
    bookingAllocationId: string;
    targetId: string;
  }>[]>;
  auditSummary(bookingId: string): Promise<unknown>;
  availableIneligiblePractitioners(): Promise<readonly string[]>;
  bookingSnapshot(bookingId: string): Promise<Readonly<{
    createdByPrincipalId: string;
    endInstant: string;
    externalIdentifiers: unknown;
    metadata: unknown;
    startInstant: string;
    timeZone: string;
  }> | null>;
  close(): Promise<void>;
  committedAllocationTargets(): Promise<readonly string[]>;
  competeReservations(
    inputs: readonly ClinicReservationInput[],
  ): Promise<PromiseSettledResult<ClinicReservationResult>[]>;
  counts(): Promise<Readonly<{
    allocations: number;
    audits: number;
    bookings: number;
    idempotencyRecords: number;
  }>>;
  generalPool(): readonly string[];
  organizationPractitioners(): readonly string[];
  reserve(input: ClinicReservationInput): Promise<ClinicReservationResult>;
}

function context(principalId: string): TrustedOrganizationContext {
  return requireOrganizationContext(Object.freeze({
    principal: Object.freeze({ kind: "principal" as const, principalId }),
    organizationId,
    locale: "en",
    timeZone,
    permissions: Object.freeze([]),
    requestId: `clinic-${principalId}`,
  }));
}

function schedule() {
  return createSchedule({
    timeZone,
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

function lifecyclePolicy() {
  return createBookingLifecyclePolicySnapshot({
    approvalRequirementId: null,
    paymentRequirementId: null,
    paymentTiming: null,
    assignmentRequirementIds: ["practitioner"],
    assignmentPolicy: "ASSIGN_AT_HOLD",
    cancellationCutoffMinutes: null,
    reschedulingCutoffMinutes: null,
  });
}

function eligibilityFailure() {
  return new StableError(
    "PRACTITIONER_ELIGIBILITY_REJECTED",
    "The practitioner and specialty pairing is not eligible.",
  );
}

async function runFromBarrier<T, R>(
  inputs: readonly T[],
  operation: (input: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  let release: (() => void) | undefined;
  let markReady: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const allReady = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  let ready = 0;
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

export async function createClinicFixture(): Promise<ClinicFixture> {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "clinic_",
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
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId,
    displayName: "Clinic Organization",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "customer",
    kind: "principal",
  });
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId: locationId,
    kind: "LOCATION",
    displayName: "Clinic",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId: "other-clinic-location",
    kind: "LOCATION",
    displayName: "Other Clinic",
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

  const practitionerFacts = Object.freeze<readonly PractitionerFact[]>([
    Object.freeze({
      configured: true,
      practitionerId: "practitioner-cardiology",
      scopeNodeId: locationId,
      specialties: Object.freeze<SpecialtyId[]>(["cardiology"]),
    }),
    Object.freeze({
      configured: true,
      practitionerId: "practitioner-general",
      scopeNodeId: locationId,
      specialties: Object.freeze<SpecialtyId[]>(["general"]),
    }),
    Object.freeze({
      configured: true,
      practitionerId: "practitioner-dermatology",
      scopeNodeId: locationId,
      specialties: Object.freeze<SpecialtyId[]>(["dermatology"]),
    }),
    Object.freeze({
      configured: true,
      practitionerId: "practitioner-outside-scope",
      scopeNodeId: "other-clinic-location",
      specialties: Object.freeze<SpecialtyId[]>(["cardiology"]),
    }),
    Object.freeze({
      configured: false,
      practitionerId: "practitioner-unlisted",
      scopeNodeId: locationId,
      specialties: Object.freeze<SpecialtyId[]>(["general"]),
    }),
  ]);
  for (const practitioner of practitionerFacts) {
    await tenancy.resources.insert(customer, {
      resourceId: practitioner.practitionerId,
      primaryScopeNodeId: practitioner.scopeNodeId,
      additionalScopeNodeIds: [],
      displayName: practitioner.practitionerId,
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
  }
  const configuredPractitionerIds = practitionerFacts
    .filter(({ configured }) => configured)
    .map(({ practitionerId }) => practitionerId);
  await tenancy.resourcePools.insert(customer, {
    resourcePoolId: "practitioners",
    displayName: "Configured Practitioners",
    resourceIds: configuredPractitionerIds,
    state: "ACTIVE",
  });
  await tenancy.services.insert(customer, {
    serviceId: "consultation",
    displayName: "Consultation",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(customer, {
    serviceOfferingId: offeringId,
    serviceId: "consultation",
    scopeNodeId: locationId,
    displayName: "Clinic Consultation",
    inventoryMode: "ON_DEMAND",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: null,
    state: "ACTIVE",
  });

  const schedules = createTypeOrmScheduleRepository(dataSource);
  for (const practitioner of practitionerFacts) {
    await schedules.replace(
      customer,
      createScheduleOwnerReference({
        kind: "RESOURCE",
        ownerId: practitioner.practitionerId,
      }),
      schedule(),
    );
  }
  await schedules.replace(
    customer,
    createScheduleOwnerReference({ kind: "OFFERING", ownerId: offeringId }),
    schedule(),
  );

  const assignmentPolicy = createOfferingAssignmentPolicy({
    organizationId,
    serviceOfferingId: offeringId,
    assignmentPolicy: "ASSIGN_AT_HOLD",
  });
  const persistedRequirement = createResourceRequirement({
    organizationId,
    resourceRequirementId: "practitioner",
    serviceOfferingId: offeringId,
    targetKind: "RESOURCE_POOL",
    targetId: "practitioners",
    resourceCount: 1,
    capacityUnitsPerResource: 1,
    customerSelectionAllowed: true,
    deferredPoolCapacity: configuredPractitionerIds.length,
    eligibleResourceIds: configuredPractitionerIds,
  });
  await createTypeOrmResourceRequirementRepository(dataSource).replace(
    customer,
    assignmentPolicy,
    [persistedRequirement],
  );

  const bookingService = createBookingService({ dataSource });
  const acceptedSpecialties = new Set<SpecialtyId>(["cardiology", "general"]);
  const generalPool = Object.freeze(["practitioner-general"]);

  const selectFacts = (input: ClinicReservationInput) => {
    const selectedPractitioner = input.practitionerId === undefined
      ? undefined
      : practitionerFacts.find(({ practitionerId }) => (
          practitionerId === input.practitionerId
        ));
    const specialtyId = input.specialtyId
      ?? selectedPractitioner?.specialties[0]
      ?? "general";
    if (
      !acceptedSpecialties.has(specialtyId)
      || (
        selectedPractitioner !== undefined
        && (
          !selectedPractitioner.configured
          || selectedPractitioner.scopeNodeId !== locationId
          || !selectedPractitioner.specialties.includes(specialtyId)
        )
      )
      || (input.practitionerId !== undefined && selectedPractitioner === undefined)
    ) {
      throw eligibilityFailure();
    }
    const eligible = specialtyId === "general" && input.specialtyId === undefined
        && input.practitionerId === undefined
      ? practitionerFacts.filter(({ practitionerId }) => (
          generalPool.includes(practitionerId)
        ))
      : practitionerFacts.filter((practitioner) => (
          practitioner.configured
          && practitioner.scopeNodeId === locationId
          && practitioner.specialties.includes(specialtyId)
        ));
    if (eligible.length === 0) {
      throw eligibilityFailure();
    }
    return Object.freeze({ eligible, selectedPractitioner, specialtyId });
  };

  const reserve = async (
    input: ClinicReservationInput,
  ): Promise<ClinicReservationResult> => {
    const facts = selectFacts(input);
    const planningRequirement = createResourceRequirement({
      ...persistedRequirement,
      eligibleResourceIds: facts.eligible.map(({ practitionerId }) => (
        practitionerId
      )),
    });
    const proposal = planResourceAllocations({
      organizationId,
      serviceOfferingId: offeringId,
      scopeNodeId: locationId,
      assignmentPolicy,
      requirements: [planningRequirement],
      candidates: practitionerFacts.filter(({ configured }) => configured).map(
        (practitioner) => ({
          organizationId,
          resourceId: practitioner.practitionerId,
          scopeNodeIds: [practitioner.scopeNodeId],
          resourcePoolIds: ["practitioners"],
          assignmentEligible: true,
          state: "ACTIVE" as const,
          capacity: { state: "VALUE" as const, value: 1 },
        }),
      ),
      requests: [{
        resourceRequirementId: "practitioner",
        bookingAllocationIds: [`${input.bookingId}-practitioner`],
        selectedResourceIds: facts.selectedPractitioner === undefined
          ? []
          : [facts.selectedPractitioner.practitionerId],
      }],
    });
    const selected = proposal.allocations[0];
    if (selected === undefined) {
      throw eligibilityFailure();
    }
    const outcome = await bookingService.create(customer, {
      auditEntryId: `audit-${input.bookingId}`,
      idempotencyKey: input.bookingId,
      booking: {
        organizationId,
        bookingId: input.bookingId,
        serviceOfferingId: offeringId,
        scopeNodeId: locationId,
        createdByPrincipalId: "customer",
        occurrenceId: null,
        bookingSeriesId: null,
        recurrenceId: null,
        startInstant,
        endInstant,
        timeZone,
        partySize: 1,
        participantIds: ["customer"],
        policySnapshot: lifecyclePolicy(),
        priceSnapshot: { amountMinor: 0, currency: "USD" },
        unmetRequirements: ["practitioner"],
        holdExpiresInstant: null,
        externalIdentifiers: {
          clinicIntakeId: `intake-${input.bookingId}`,
        },
        metadata: {
          practitionerId: selected.targetId,
          schedulingFields: input.schedulingFields ?? {},
          specialtyId: facts.specialtyId,
        },
        createdInstant: "2026-07-16T00:00:00.000Z",
        allocations: createInventoryAllocationInputs([{
          bookingAllocationId: selected.bookingAllocationId,
          resourceRequirementId: selected.resourceRequirementId,
          targetKind: selected.targetKind,
          targetId: selected.targetId,
          quantity: selected.quantity,
          allocationStartInstant: startInstant,
          allocationEndInstant: endInstant,
          timeZone,
        }]),
      },
    });
    return Object.freeze({
      outcome,
      practitionerId: selected.targetId,
      specialtyId: facts.specialtyId,
    });
  };

  const allocationRows = (bookingId?: string) => dataSource
    .getRepository("ReserbaseBookingAllocation")
    .find({
      where: {
        organizationId,
        ...(bookingId === undefined ? {} : { bookingId }),
      },
      order: { bookingAllocationId: "ASC" },
    });

  return Object.freeze<ClinicFixture>({
    evidenceSurface: "ENGINE_EVIDENCE",
    evidenceLimitations: Object.freeze([
      "REST and public extension contracts remain Stage 3 evidence",
      "HTTP response and structured-log redaction remain later-stage evidence",
      "SQLite contention is single-node engine evidence",
      "The three-dialect contention matrix remains M2-T12 evidence",
    ]),
    async allocations(bookingId) {
      const rows = await allocationRows(bookingId);
      return Object.freeze(rows.map((row) => Object.freeze({
        bookingAllocationId: String(row.bookingAllocationId),
        targetId: String(row.targetId),
      })));
    },
    async auditSummary(bookingId) {
      const row = await dataSource.getRepository("ReserbaseAuditEntry").findOneBy({
        organizationId,
        targetId: bookingId,
      });
      return row === null ? null : JSON.parse(String(row.changeSummary));
    },
    async availableIneligiblePractitioners() {
      const allocated = new Set((await allocationRows()).map(({ targetId }) => (
        String(targetId)
      )));
      return Object.freeze([
        "practitioner-dermatology",
        "practitioner-general",
        "practitioner-outside-scope",
      ].filter((practitionerId) => !allocated.has(practitionerId)));
    },
    async bookingSnapshot(bookingId) {
      const row = await dataSource.getRepository("ReserbaseBooking").findOneBy({
        organizationId,
        bookingId,
      });
      return row === null ? null : Object.freeze({
        createdByPrincipalId: String(row.createdByPrincipalId),
        endInstant: (row.endAt as Date).toISOString(),
        externalIdentifiers: JSON.parse(String(row.externalIdentifiers)),
        metadata: JSON.parse(String(row.metadata)),
        startInstant: (row.startAt as Date).toISOString(),
        timeZone: String(row.timeZone),
      });
    },
    async close() {
      if (dataSource.isInitialized) {
        await dataSource.destroy();
      }
    },
    async committedAllocationTargets() {
      const rows = await allocationRows();
      return Object.freeze(rows.map(({ targetId }) => String(targetId)).sort());
    },
    competeReservations(inputs) {
      return runFromBarrier(inputs, reserve);
    },
    async counts() {
      const [allocations, audits, bookings, idempotencyRecords] = await Promise.all([
        dataSource.getRepository("ReserbaseBookingAllocation").countBy({
          organizationId,
        }),
        dataSource.getRepository("ReserbaseAuditEntry").countBy({ organizationId }),
        dataSource.getRepository("ReserbaseBooking").countBy({ organizationId }),
        dataSource.getRepository("ReserbaseIdempotencyRecord").countBy({
          organizationId,
        }),
      ]);
      return Object.freeze({ allocations, audits, bookings, idempotencyRecords });
    },
    generalPool() {
      return generalPool;
    },
    organizationPractitioners() {
      return Object.freeze(practitionerFacts.map(({ practitionerId }) => (
        practitionerId
      )));
    },
    reserve,
  });
}
