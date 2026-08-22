import {
  StableError,
  createBookingLifecyclePolicySnapshot,
  createInventoryAllocationInputs,
  createInventoryGuardKeys,
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  planResourceAllocations,
  requireOrganizationContext,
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
  runTypeOrmBookingTransitionTransaction,
} from "@reserbase/typeorm";
import {
  DataSource,
  EntitySchema,
  type MigrationInterface,
  type QueryRunner,
} from "typeorm";

const organizationId = "organization-a";
const locationId = "service-center";
const offeringId = "auto-service-offering";
const timeZone = "UTC";
const startInstant = "2026-07-20T10:00:00.000Z";
const endInstant = "2026-07-20T11:00:00.000Z";

export type AutoServiceKind =
  | "GENERIC_INSPECTION"
  | "CATEGORY_SERVICE"
  | "MANUFACTURER_SERVICE";

export interface VehicleInput {
  readonly vehicleId: string;
  readonly category?: string;
  readonly manufacturer?: string;
  readonly model?: string;
}

export interface AutoServiceReservationInput {
  readonly bookingId: string;
  readonly selectedBayId?: string;
  readonly selectedTechnicianId?: string;
  readonly serviceKind: AutoServiceKind;
  readonly vehicle: VehicleInput;
}

interface HostVehicleRecord {
  readonly organizationId: string;
  readonly vehicleId: string;
  readonly bookingId: string;
  readonly category: string | null;
  readonly manufacturer: string | null;
  readonly model: string | null;
}

const hostVehicleEntityName = "AutoServiceHostVehicle";
const hostVehicleTableName = "auto_service_host_vehicle";

const hostVehicleEntity = new EntitySchema<HostVehicleRecord>({
  name: hostVehicleEntityName,
  tableName: hostVehicleTableName,
  columns: {
    organizationId: {
      name: "organization_id",
      type: String,
      length: 64,
      primary: true,
    },
    vehicleId: {
      name: "vehicle_id",
      type: String,
      length: 64,
      primary: true,
    },
    bookingId: { name: "booking_id", type: String, length: 64 },
    category: { type: String, length: 64, nullable: true },
    manufacturer: { type: String, length: 64, nullable: true },
    model: { type: String, length: 128, nullable: true },
  },
});

class CreateAutoServiceVehicle0000000000010 implements MigrationInterface {
  readonly name = "CreateAutoServiceVehicle0000000000010";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "${hostVehicleTableName}" (
        "organization_id" varchar(64) NOT NULL,
        "vehicle_id" varchar(64) NOT NULL,
        "booking_id" varchar(64) NOT NULL,
        "category" varchar(64),
        "manufacturer" varchar(64),
        "model" varchar(128),
        PRIMARY KEY ("organization_id", "vehicle_id")
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "${hostVehicleTableName}"`);
  }
}

export interface AutoServiceFixture {
  readonly evidenceSurface: "ENGINE_EVIDENCE";
  readonly evidenceLimitations: readonly string[];
  allocations(bookingId: string): Promise<readonly Readonly<{
    bookingAllocationId: string;
    targetId: string;
  }>[]>;
  bookingSnapshot(bookingId: string): Promise<Readonly<{
    externalIdentifiers: unknown;
    metadata: unknown;
  }> | null>;
  canonicalGuardTargets(resourceIds: readonly string[]): readonly string[];
  close(): Promise<void>;
  competeReservations(
    inputs: readonly AutoServiceReservationInput[],
  ): Promise<PromiseSettledResult<StoredIdempotencyOutcome>[]>;
  coreBookingColumns(): readonly string[];
  counts(): Promise<Readonly<{
    allocations: number;
    audits: number;
    bookings: number;
    idempotencyRecords: number;
    vehicles: number;
  }>>;
  findVehicleInActiveOrganization(vehicleId: string): Promise<unknown>;
  namespaceEvidence(): Promise<Readonly<{
    migrationNames: readonly string[];
    sqliteCrossProcessSafetyClaimed: false;
    tables: readonly string[];
  }>>;
  reassignTechnician(input: Readonly<{
    bookingId: string;
    replacementTechnicianId: string;
  }>): Promise<StoredIdempotencyOutcome>;
  reserve(input: AutoServiceReservationInput): Promise<StoredIdempotencyOutcome>;
  vehicle(vehicleId: string): Promise<Readonly<{
    bookingId: string;
    category: string | null;
    manufacturer: string | null;
    model: string | null;
    vehicleId: string;
  }> | null>;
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
    requestId: `auto-service-${activeOrganizationId}-${principalId}`,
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
    assignmentRequirementIds: ["bay", "technician"],
    assignmentPolicy: "ASSIGN_AT_HOLD",
    cancellationCutoffMinutes: null,
    reschedulingCutoffMinutes: null,
  });
}

function compatibilityFailure() {
  return new StableError(
    "VEHICLE_COMPATIBILITY_REJECTED",
    "Vehicle facts are not compatible with the selected service.",
  );
}

function validateVehicle(
  serviceKind: AutoServiceKind,
  vehicle: VehicleInput,
) {
  if (
    (serviceKind === "CATEGORY_SERVICE" && vehicle.category !== "CAR")
    || (
      serviceKind === "MANUFACTURER_SERVICE"
      && (
        vehicle.category !== "CAR"
        || vehicle.manufacturer !== "ACME"
      )
    )
  ) {
    throw compatibilityFailure();
  }
}

function allocationInput(
  bookingAllocationId: string,
  resourceRequirementId: string,
  targetId: string,
): InventoryAllocationInput {
  return createInventoryAllocationInputs([{
    bookingAllocationId,
    resourceRequirementId,
    targetKind: "RESOURCE",
    targetId,
    quantity: 1,
    allocationStartInstant: startInstant,
    allocationEndInstant: endInstant,
    timeZone,
  }])[0]!;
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

export async function createAutoServiceFixture(): Promise<AutoServiceFixture> {
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "auto_service_",
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities, hostVehicleEntity],
    migrations: [
      ...configuration.migrations,
      CreateAutoServiceVehicle0000000000010,
    ],
    synchronize: false,
  });
  await dataSource.initialize();
  await dataSource.runMigrations();

  const customer = context(organizationId, "customer");
  const manager = context(organizationId, "manager");
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId,
    displayName: "Auto Service Organization",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "customer", kind: "principal" },
    { principalId: "manager", kind: "principal" },
  ]);
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId: locationId,
    kind: "LOCATION",
    displayName: "Service Center",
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

  const technicianIds = [
    "technician-a",
    "technician-b",
    "technician-c",
  ] as const;
  const bayIds = ["bay-a", "bay-b"] as const;
  for (const resourceId of [...technicianIds, ...bayIds]) {
    await tenancy.resources.insert(customer, {
      resourceId,
      primaryScopeNodeId: locationId,
      additionalScopeNodeIds: [],
      displayName: resourceId,
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
  }
  await tenancy.resourcePools.insert(customer, {
    resourcePoolId: "technicians",
    displayName: "Technicians",
    resourceIds: technicianIds,
    state: "ACTIVE",
  });
  await tenancy.resourcePools.insert(customer, {
    resourcePoolId: "bays",
    displayName: "Service Bays",
    resourceIds: bayIds,
    state: "ACTIVE",
  });
  await tenancy.services.insert(customer, {
    serviceId: "auto-service",
    displayName: "Auto Service",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(customer, {
    serviceOfferingId: offeringId,
    serviceId: "auto-service",
    scopeNodeId: locationId,
    displayName: "Auto Service Appointment",
    inventoryMode: "ON_DEMAND",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: null,
    state: "ACTIVE",
  });

  const schedules = createTypeOrmScheduleRepository(dataSource);
  for (const resourceId of [...technicianIds, ...bayIds]) {
    await schedules.replace(
      customer,
      createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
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
  const requirements = Object.freeze([
    createResourceRequirement({
      organizationId,
      resourceRequirementId: "bay",
      serviceOfferingId: offeringId,
      targetKind: "RESOURCE_POOL",
      targetId: "bays",
      resourceCount: 1,
      capacityUnitsPerResource: 1,
      customerSelectionAllowed: true,
      deferredPoolCapacity: 2,
      eligibleResourceIds: bayIds,
    }),
    createResourceRequirement({
      organizationId,
      resourceRequirementId: "technician",
      serviceOfferingId: offeringId,
      targetKind: "RESOURCE_POOL",
      targetId: "technicians",
      resourceCount: 1,
      capacityUnitsPerResource: 1,
      customerSelectionAllowed: true,
      deferredPoolCapacity: 3,
      eligibleResourceIds: technicianIds,
    }),
  ]);
  await createTypeOrmResourceRequirementRepository(dataSource).replace(
    customer,
    assignmentPolicy,
    requirements,
  );

  const bookingService = createBookingService({ dataSource });
  const vehicles = dataSource.getRepository(hostVehicleEntityName);
  await vehicles.insert({
    organizationId: "organization-b",
    vehicleId: "other-vehicle",
    bookingId: "other-booking",
    category: "CAR",
    manufacturer: "ACME",
    model: "Other",
  });

  const plan = (input: AutoServiceReservationInput) => planResourceAllocations({
    organizationId,
    serviceOfferingId: offeringId,
    scopeNodeId: locationId,
    assignmentPolicy,
    requirements,
    candidates: [
      ...technicianIds.map((resourceId) => ({
        organizationId,
        resourceId,
        scopeNodeIds: [locationId],
        resourcePoolIds: ["technicians"],
        assignmentEligible: true,
        state: "ACTIVE" as const,
        capacity: { state: "VALUE" as const, value: 1 },
      })),
      ...bayIds.map((resourceId) => ({
        organizationId,
        resourceId,
        scopeNodeIds: [locationId],
        resourcePoolIds: ["bays"],
        assignmentEligible: true,
        state: "ACTIVE" as const,
        capacity: { state: "VALUE" as const, value: 1 },
      })),
    ],
    requests: [
      {
        resourceRequirementId: "bay",
        bookingAllocationIds: [`${input.bookingId}-bay`],
        selectedResourceIds: input.selectedBayId === undefined
          ? []
          : [input.selectedBayId],
      },
      {
        resourceRequirementId: "technician",
        bookingAllocationIds: [`${input.bookingId}-technician`],
        selectedResourceIds: input.selectedTechnicianId === undefined
          ? []
          : [input.selectedTechnicianId],
      },
    ],
  });

  const reserve = async (input: AutoServiceReservationInput) => {
    validateVehicle(input.serviceKind, input.vehicle);
    const proposal = plan(input);
    const allocations = createInventoryAllocationInputs(
      proposal.allocations.map((allocation) => ({
        bookingAllocationId: allocation.bookingAllocationId,
        resourceRequirementId: allocation.resourceRequirementId,
        targetKind: allocation.targetKind,
        targetId: allocation.targetId,
        quantity: allocation.quantity,
        allocationStartInstant: startInstant,
        allocationEndInstant: endInstant,
        timeZone,
      })),
    );
    const result = await bookingService.create(customer, {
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
        unmetRequirements: ["bay", "technician"],
        holdExpiresInstant: null,
        externalIdentifiers: { vehicleId: input.vehicle.vehicleId },
        metadata: {},
        createdInstant: "2026-07-16T00:00:00.000Z",
        allocations,
      },
    });
    await runTypeOrmBookingTransitionTransaction(dataSource, async (manager) => {
      await manager.getRepository(hostVehicleEntityName).insert({
        organizationId,
        vehicleId: input.vehicle.vehicleId,
        bookingId: input.bookingId,
        category: input.vehicle.category ?? null,
        manufacturer: input.vehicle.manufacturer ?? null,
        model: input.vehicle.model ?? null,
      });
    });
    return result;
  };

  const bookingAllocations = (bookingId: string) => dataSource
    .getRepository("ReserbaseBookingAllocation")
    .find({
      where: { organizationId, bookingId },
      order: { bookingAllocationId: "ASC" },
    });

  return Object.freeze<AutoServiceFixture>({
    evidenceSurface: "ENGINE_EVIDENCE",
    evidenceLimitations: Object.freeze([
      "REST, extension registration, and browser administration remain Stage 3 evidence",
      "Host vehicle linking follows the booking commit in a separate local transaction",
      "SQLite does not claim cross-process safety",
      "PostgreSQL and MySQL namespace matrices remain M2-T12 evidence",
    ]),
    async allocations(bookingId) {
      const rows = await bookingAllocations(bookingId);
      return Object.freeze(rows.map((row) => Object.freeze({
        bookingAllocationId: String(row.bookingAllocationId),
        targetId: String(row.targetId),
      })));
    },
    async bookingSnapshot(bookingId) {
      const row = await dataSource.getRepository("ReserbaseBooking").findOneBy({
        organizationId,
        bookingId,
      });
      return row === null ? null : Object.freeze({
        externalIdentifiers: JSON.parse(String(row.externalIdentifiers)),
        metadata: JSON.parse(String(row.metadata)),
      });
    },
    canonicalGuardTargets(resourceIds) {
      const allocations = createInventoryAllocationInputs(resourceIds.map(
        (resourceId, index) => ({
          bookingAllocationId: `guard-${index}`,
          resourceRequirementId: null,
          targetKind: "RESOURCE" as const,
          targetId: resourceId,
          quantity: 1,
          allocationStartInstant: startInstant,
          allocationEndInstant: endInstant,
          timeZone,
        }),
      ));
      return createInventoryGuardKeys(organizationId, allocations)
        .map(({ targetId }) => targetId);
    },
    async close() {
      if (dataSource.isInitialized) {
        await dataSource.destroy();
      }
    },
    competeReservations(inputs) {
      return runFromBarrier(inputs, reserve);
    },
    coreBookingColumns() {
      return Object.freeze(dataSource.getMetadata("ReserbaseBooking").columns
        .map(({ propertyName }) => propertyName));
    },
    async counts() {
      const [allocations, audits, bookings, idempotencyRecords, vehicleCount] =
        await Promise.all([
          dataSource.getRepository("ReserbaseBookingAllocation").countBy({
            organizationId,
          }),
          dataSource.getRepository("ReserbaseAuditEntry").countBy({
            organizationId,
          }),
          dataSource.getRepository("ReserbaseBooking").countBy({ organizationId }),
          dataSource.getRepository("ReserbaseIdempotencyRecord").countBy({
            organizationId,
          }),
          vehicles.countBy({ organizationId }),
        ]);
      return Object.freeze({
        allocations,
        audits,
        bookings,
        idempotencyRecords,
        vehicles: vehicleCount,
      });
    },
    findVehicleInActiveOrganization(vehicleId) {
      return vehicles.findOneBy({ organizationId, vehicleId });
    },
    async namespaceEvidence() {
      const tables = await dataSource.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      ) as Array<{ name: string }>;
      const migrations = await dataSource.query(
        "SELECT name FROM migrations ORDER BY timestamp",
      ) as Array<{ name: string }>;
      return Object.freeze({
        migrationNames: Object.freeze(migrations.map(({ name }) => name)),
        sqliteCrossProcessSafetyClaimed: false,
        tables: Object.freeze(tables.map(({ name }) => name)),
      });
    },
    async reassignTechnician(input) {
      const existing = await bookingAllocations(input.bookingId);
      const bay = existing.find((row) => row.resourceRequirementId === "bay");
      if (bay === undefined) {
        throw new TypeError("The existing bay allocation is unavailable.");
      }
      return bookingService.reassign(manager, {
        auditEntryId: `audit-${input.bookingId}-reassign`,
        bookingId: input.bookingId,
        idempotencyKey: `${input.bookingId}-reassign`,
        reassignedInstant: "2026-07-16T00:30:00.000Z",
        replacementAllocations: [
          allocationInput(
            `${input.bookingId}-reassigned-bay`,
            "bay",
            String(bay.targetId),
          ),
          allocationInput(
            `${input.bookingId}-reassigned-technician`,
            "technician",
            input.replacementTechnicianId,
          ),
        ],
      });
    },
    reserve,
    async vehicle(vehicleId) {
      const row = await vehicles.findOneBy({ organizationId, vehicleId });
      return row === null ? null : Object.freeze({
        bookingId: row.bookingId,
        category: row.category,
        manufacturer: row.manufacturer,
        model: row.model,
        vehicleId: row.vehicleId,
      });
    },
  });
}
