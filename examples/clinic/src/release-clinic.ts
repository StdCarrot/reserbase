import {
  CORE_PUBLIC_PERMISSION_IDS,
  StableError,
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
} from "@reserbase/core";
import { randomUUID } from "node:crypto";

import {
  defineReserbaseExtension,
  runExtensionPreCommitValidators,
  type PublicBookingCreationPreparation,
} from "@reserbase/server";
import {
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  type DatabaseNamespace,
} from "@reserbase/typeorm";
import { EntitySchema, Table, type DataSource, type MigrationInterface, type QueryRunner } from "typeorm";

export const clinicIds = {
  organization: "clinic",
  site: "clinic-site",
  outside: "clinic-outside",
  customer: "clinic-customer",
  alternateCustomer: "clinic-alternate-customer",
  admin: "clinic-admin",
  cardiologist: "clinic-cardiologist",
  generalist: "clinic-generalist",
  dermatologist: "clinic-dermatologist",
  outsidePractitioner: "clinic-outside-practitioner",
  outsideOffering: "clinic-outside-cardiology",
  examinationRoom: "clinic-examination-room",
  unlistedPractitioner: "clinic-unlisted-practitioner",
  cardiology: "cardiology",
  general: "general",
  dermatology: "dermatology",
} as const;

const id = clinicIds;
const entity = "ClinicSpecialtyPractitioner";
const table = "clinic_specialty_practitioner";


const columnNames = [
  ["organizationId", "organization_id"],
  ["specialtyId", "specialty_id"],
  ["practitionerId", "practitioner_id"],
  ["offeringId", "offering_id"],
  ["scopeNodeId", "scope_node_id"],
] as const;
interface SpecialtyPractitioner {
  organizationId: string;
  specialtyId: string;
  practitionerId: string;
  offeringId: string;
  scopeNodeId: string;
}

const intakeEntity = "ClinicSchedulingIntake";
const intakeTable = "clinic_scheduling_intake";
const intakeColumns = [
  ["organizationId", "organization_id"], ["intakeId", "intake_id"], ["bookingId", "booking_id"],
  ["specialtyId", "specialty_id"], ["practitionerId", "practitioner_id"], ["visitType", "visit_type"],
] as const;

function namespaced(namespace: DatabaseNamespace, base: string) {
  return namespace.strategy === "prefix" ? namespace.tablePrefix + base : base;
}

function location(namespace: DatabaseNamespace) {
  return namespace.strategy === "schema" ? { schema: namespace.schema }
    : namespace.strategy === "database" ? { database: namespace.database } : {};
}

function createEntity(
  namespace: DatabaseNamespace,
  name: string,
  physicalName: string,
  columns: ReadonlyArray<readonly [string, string]>,
  primaryCount: number,
) {
  return new EntitySchema({
    name,
    tableName: namespaced(namespace, physicalName),
    ...location(namespace),
    columns: Object.fromEntries(columns.map(([property, name], index) => [
      property,
      { name, type: String, length: 64, primary: index < primaryCount, nullable: property === "visitType" },
    ])),
  });
}

function createSpecialtyEntity(namespace: DatabaseNamespace) {
  return createEntity(namespace, entity, table, columnNames, 3);
}

function createIntakeEntity(namespace: DatabaseNamespace) {
  return createEntity(namespace, intakeEntity, intakeTable, intakeColumns, 2);
}

function createClinicMigration(namespace: DatabaseNamespace) {
  const tables = [[table, columnNames, 3], [intakeTable, intakeColumns, 2]] as const;
  return class ClinicSpecialty1000000000002 implements MigrationInterface {
    readonly name = "ClinicSpecialty1000000000002";

    async up(runner: QueryRunner) {
      for (const [base, fields, primaryCount] of tables) {
        await runner.createTable(new Table({
          name: namespaced(namespace, base),
          ...location(namespace),
          columns: fields.map(([field, name], index) => ({
            name, type: "varchar", length: "64", isPrimary: index < primaryCount, isNullable: field === "visitType",
          })),
        }));
      }
    }

    async down(runner: QueryRunner) {
      const owner = namespace.strategy === "schema" ? namespace.schema
        : namespace.strategy === "database" ? namespace.database : undefined;
      for (const [base] of [...tables].reverse()) {
        const physical = namespaced(namespace, base);
        await runner.dropTable(owner === undefined ? physical : `${owner}.${physical}`);
      }
    }
  };
}

type Intake = Readonly<{ specialtyId?: string; practitionerId?: string; visitType?: "INITIAL" | "FOLLOW_UP" }>;

const clinicExtension = defineReserbaseExtension({
  name: "clinic",
  entities: [
    { name: "specialty-practitioner", declaration: createSpecialtyEntity },
    { name: "scheduling-intake", declaration: createIntakeEntity },
  ],
  migrations: [{ name: "scheduling-tables", declaration: createClinicMigration }],
  preCommitValidators: [{
    name: "scheduling-intake",
    timeoutMilliseconds: 250,
    validate(input) {
      if (input === null || typeof input !== "object" || Array.isArray(input)) throw invalidIntake();
      const record = input as Record<string, unknown>;
      if (Object.keys(record).some((key) => !["specialtyId", "practitionerId", "visitType"].includes(key))) {
        throw invalidIntake();
      }
      for (const key of ["specialtyId", "practitionerId"]) {
        if (record[key] !== undefined && (typeof record[key] !== "string"
          || !/^[a-z0-9-]{1,64}$/u.test(record[key] as string))) throw invalidIntake();
      }
      if (record.visitType !== undefined && record.visitType !== "INITIAL" && record.visitType !== "FOLLOW_UP") {
        throw invalidIntake();
      }
    },
  }],
});

function invalidIntake() {
  return new StableError("CLINIC_SCHEDULING_INPUT_INVALID", "Clinic scheduling choices are invalid.");
}

export function clinicDatabaseExtensions(namespace: DatabaseNamespace) {
  return {
    extensionEntities: [createSpecialtyEntity(namespace), createIntakeEntity(namespace)],
    extensionMigrations: [createClinicMigration(namespace)],
  };
}

export const prepareClinicBooking: PublicBookingCreationPreparation = async ({
  context, manager, offering, extensionData, series,
}) => {
  if (extensionData !== undefined && (Object.keys(extensionData).length !== 1 || !Object.hasOwn(extensionData, "clinic"))) {
    throw invalidIntake();
  }
  const supplied = extensionData === undefined ? {} : extensionData.clinic;
  await runExtensionPreCommitValidators(clinicExtension.preCommitValidators, supplied);
  const repository = manager.getRepository<{
    organizationId: string;
    intakeId: string;
    bookingId: string;
    specialtyId: string;
    practitionerId: string;
    visitType: Intake["visitType"] | null;
  }>(intakeEntity);
  const previous = series?.replacesBookingId === undefined ? null : await repository.findOneBy({
    organizationId: context.organizationId,
    bookingId: series.replacesBookingId,
  });
  if (series?.replacesBookingId !== undefined && previous === null) {
    throw new StableError("CLINIC_SCHEDULING_INPUT_INVALID", "The booking has no scheduling intake to carry forward.");
  }
  const choices = supplied as Intake;
  const specialtyId = choices.specialtyId ?? previous?.specialtyId;
  const practitionerId = choices.practitionerId ?? previous?.practitionerId;
  const visitType = choices.visitType ?? previous?.visitType;
  const matches = await manager.getRepository<SpecialtyPractitioner>(entity).findBy({
    organizationId: context.organizationId,
    scopeNodeId: offering.scopeNodeId,
    offeringId: offering.serviceOfferingId,
    ...(specialtyId === undefined ? {} : { specialtyId }),
    ...(practitionerId === undefined ? {} : { practitionerId }),
  });
  if (matches.length === 0 || (extensionData !== undefined
    && specialtyId === undefined && practitionerId === undefined && offering.serviceOfferingId !== clinicOffering(id.general))) {
    throw new StableError("PRACTITIONER_ELIGIBILITY_REJECTED", "The practitioner is unavailable for this specialty and scope.");
  }
  const intakeId = randomUUID();
  return {
    externalIdentifiers: { clinicIntakeId: intakeId },
    async persist(bookingId) {
      const allocation = await manager.getRepository("ReserbaseBookingAllocation").findOneByOrFail({
        organizationId: context.organizationId,
        bookingId,
        targetKind: "RESOURCE",
        resourceRequirementId: `${offering.serviceOfferingId}-practitioner`,
      });
      const chosen = matches.find(({ practitionerId }) => practitionerId === allocation.targetId);
      if (chosen === undefined) {
        throw new StableError("PRACTITIONER_ELIGIBILITY_REJECTED", "The practitioner is unavailable for this specialty and scope.");
      }
      await repository.insert({
        organizationId: context.organizationId,
        intakeId,
        bookingId,
        specialtyId: chosen.specialtyId,
        practitionerId: chosen.practitionerId,
        visitType: visitType ?? null,
      });
    },
  };
};

export const clinicOffering = (specialtyId: string) => `clinic-${specialtyId}`;
export const clinicRoute = "/bookings";

export async function seedClinic(
  dataSource: DataSource,
  { primaryCapacity = 1, reserveExaminationRoom = false } = {},
) {
  const own = requireOrganizationContext({
    organizationId: id.organization,
    locale: "en",
    timeZone: "UTC",
    requestId: "clinic-setup",
    principal: { kind: "principal", principalId: id.customer },
    permissions: [],
  });
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  const schedules = createTypeOrmScheduleRepository(dataSource);
  const requirements = createTypeOrmResourceRequirementRepository(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId: id.organization, displayName: "Consultation Clinic", state: "ACTIVE",
  });
  for (const scopeNodeId of [id.site, id.outside]) {
    await tenancy.scopeHierarchy.createScope(own, {
      scopeNodeId, kind: "LOCATION", displayName: scopeNodeId, parentScopeNodeId: null, state: "ACTIVE",
    });
  }
  for (const principalId of [id.customer, id.alternateCustomer, id.admin]) {
    await dataSource.getRepository("ReserbasePrincipal").insert({ principalId, kind: "principal" });
    await tenancy.memberships.insert(own, {
      principalId,
      membershipId: `${principalId}-membership`,
      roles: [principalId === id.admin ? "ORG_ADMIN" : "CUSTOMER"],
      assignedScopeNodeIds: [],
      permissionIds: principalId === id.admin ? CORE_PUBLIC_PERMISSION_IDS : [
        "reserbase.catalog.read", "reserbase.booking.create", "reserbase.booking.read",
        "reserbase.waitlist.join", "reserbase.waitlist.read",
      ],
      state: "ACTIVE",
    });
  }
  const schedule = createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "00:00", endTime: "02:00" }, { startTime: "09:10", endTime: "17:10" }],
    }],
    exceptions: [],
    startIncrementMinutes: 30,
    duration: { kind: "RANGE", minimumMinutes: 30, maximumMinutes: 60, incrementMinutes: 30 },
    setupBufferMinutes: 10,
    cleanupBufferMinutes: 20,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 730 * 24 * 60,
  });
  for (const resourceId of [
    id.cardiologist, id.generalist, id.dermatologist, id.unlistedPractitioner, id.outsidePractitioner,
    ...(reserveExaminationRoom ? [id.examinationRoom] : []),
  ]) {
    await tenancy.resources.insert(own, {
      resourceId, displayName: resourceId,
      primaryScopeNodeId: resourceId === id.outsidePractitioner ? id.outside : id.site,
      additionalScopeNodeIds: [], capacity: { state: "VALUE", value: resourceId === id.cardiologist ? primaryCapacity : 1 },
      ownership: { kind: "ORGANIZATION" }, state: "ACTIVE",
    });
    await schedules.replace(own, createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }), schedule);
  }
  await tenancy.services.insert(own, {
    serviceId: "clinic-consultation", displayName: "Consultation", state: "ACTIVE",
  });
  for (const [specialtyId, practitionerId, scopeNodeId, serviceOfferingId] of [
    [id.cardiology, id.cardiologist, id.site, clinicOffering(id.cardiology)],
    [id.general, id.generalist, id.site, clinicOffering(id.general)],
    [id.dermatology, id.dermatologist, id.site, clinicOffering(id.dermatology)],
    [id.cardiology, id.outsidePractitioner, id.outside, id.outsideOffering],
  ] as const) {
    const poolId = `${serviceOfferingId}-pool`;
    await tenancy.resourcePools.insert(own, {
      resourcePoolId: poolId, displayName: specialtyId, resourceIds: [practitionerId], state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(own, {
      serviceOfferingId, scopeNodeId, serviceId: "clinic-consultation", displayName: specialtyId,
      inventoryMode: "ON_DEMAND", ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION", priceDefinition: null, state: "ACTIVE",
    });
    const owner = { organizationId: id.organization, serviceOfferingId };
    const selection = [createResourceRequirement({
      ...owner,
      resourceRequirementId: `${serviceOfferingId}-practitioner`,
      targetKind: "RESOURCE_POOL", targetId: poolId,
      resourceCount: 1, capacityUnitsPerResource: 1,
      customerSelectionAllowed: true,
      deferredPoolCapacity: practitionerId === id.cardiologist ? primaryCapacity : 1,
      eligibleResourceIds: [practitionerId],
    })];
    if (practitionerId === id.cardiologist && reserveExaminationRoom) {
      selection.push(createResourceRequirement({
        ...owner,
        resourceRequirementId: `${serviceOfferingId}-room`,
        targetKind: "RESOURCE", targetId: id.examinationRoom,
        resourceCount: 1, capacityUnitsPerResource: 1,
        customerSelectionAllowed: true, deferredPoolCapacity: null, eligibleResourceIds: [],
      }));
    }
    await requirements.replace(own,
      createOfferingAssignmentPolicy({ ...owner, assignmentPolicy: "ASSIGN_AT_HOLD" }),
      selection,
    );
    await schedules.replace(own, createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }), schedule);
    await dataSource.getRepository<SpecialtyPractitioner>(entity).insert({
      organizationId: id.organization, specialtyId, practitionerId,
      offeringId: serviceOfferingId, scopeNodeId,
    });
  }
}
