import {
  CORE_PUBLIC_PERMISSION_IDS,
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  createSystemOperationScope,
  requireOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  readDatabaseTime,
} from "@reserbase/typeorm";
import { provisionReferenceDeliveryServiceAuthority } from "@reserbase/example-shared/reference";
import type { DataSource } from "typeorm";

import {
  academyCatalog,
  academyDates,
  academyEnd,
  academyOccurrenceId,
  academyStart,
} from "../src/catalog.js";

const {
  organizationId, otherOrganizationId, scopeNodeId, offeringId, scienceOfferingId,
  otherOfferingId, classroomId, instructorId, labOfferingId, labRoomRequirementId,
  originalLabRoomId, replacementLabRoomId,
} = academyCatalog;

export const academyActors = ["customer", "oldest", "newest", "manager", "administrator"] as const;
export type AcademyActor = typeof academyActors[number];

export async function seedAcademyCatalog(dataSource: DataSource) {
  const dates = academyDates(await readDatabaseTime(dataSource.manager));
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  const context = (activeOrganizationId: string) => requireOrganizationContext({
    principal: { kind: "principal", principalId: "manager" },
    organizationId: activeOrganizationId,
    permissions: [],
    locale: "en",
    timeZone: "UTC",
    requestId: "academy-seed",
  });
  const active = context(organizationId);
  const other = context(otherOrganizationId);

  for (const [current, displayName] of [[active, "Academy"], [other, "Other Academy"]] as const) {
    await tenancy.systemOrganizations.insert({
      organizationId: current.organizationId,
      displayName,
      state: "ACTIVE",
    });
    await tenancy.scopeHierarchy.createScope(current, {
      scopeNodeId,
      kind: "LOCATION",
      displayName,
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
  }

  for (const principalId of academyActors) {
    const manager = principalId === "manager";
    await dataSource.getRepository("ReserbasePrincipal").insert({ principalId, kind: "principal" });
    await tenancy.memberships.insert(active, {
      membershipId: `${principalId}-membership`,
      principalId,
      roles: [principalId === "administrator" ? "ORG_ADMIN" : manager ? "MANAGER" : "CUSTOMER"],
      assignedScopeNodeIds: manager ? [scopeNodeId] : [],
      permissionIds: [...CORE_PUBLIC_PERMISSION_IDS],
      state: "ACTIVE",
    });
  }

  await dataSource.getRepository("ReserbasePrincipalSystemRole").insert({
    principalId: "administrator",
    role: "SYSTEM_ADMIN",
  });
  await provisionReferenceDeliveryServiceAuthority(dataSource, organizationId, createSystemOperationScope({
    principal: { kind: "principal", principalId: "administrator" },
    requestId: "academy-delivery-onboarding",
  }));

  const offerings = [
    [active, offeringId, "Mathematics"],
    [active, scienceOfferingId, "Science"],
    [active, labOfferingId, "Mathematics laboratory"],
    [other, otherOfferingId, "Other Subject"],
  ] as const;
  const schedules = createTypeOrmScheduleRepository(dataSource);
  const schedule = createSchedule({
    timeZone: "UTC",
    rules: [{ weekdays: [1], intervals: [{ startTime: "09:00", endTime: "13:00" }] }],
    exceptions: [],
    startIncrementMinutes: 15,
    duration: { kind: "RANGE", minimumMinutes: 30, maximumMinutes: 90, incrementMinutes: 15 },
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
  });
  for (const [current, serviceOfferingId, displayName] of offerings) {
    const serviceId = `${serviceOfferingId}-subject`;
    await tenancy.services.insert(current, { serviceId, displayName, state: "ACTIVE" });
    await tenancy.serviceOfferings.insert(current, {
      serviceOfferingId,
      serviceId,
      scopeNodeId,
      displayName,
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    await schedules.replace(
      current,
      createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }),
      schedule,
    );
  }

  const resourceIds = [classroomId, instructorId];
  for (const resourceId of resourceIds) {
    await tenancy.resources.insert(active, {
      resourceId,
      displayName: resourceId,
      primaryScopeNodeId: scopeNodeId,
      additionalScopeNodeIds: [],
      ownership: { kind: "ORGANIZATION" },
      capacity: { state: "VALUE", value: 2 },
      state: "ACTIVE",
    });
    await schedules.replace(active, createScheduleOwnerReference({
      kind: "RESOURCE",
      ownerId: resourceId,
    }), schedule);
  }
  await createTypeOrmResourceRequirementRepository(dataSource).replace(active,
    createOfferingAssignmentPolicy({
      organizationId,
      serviceOfferingId: offeringId,
      assignmentPolicy: "ASSIGN_AT_HOLD",
    }),
    resourceIds.map((resourceId) => createResourceRequirement({
      organizationId,
      resourceRequirementId: `${resourceId}-required`,
      serviceOfferingId: offeringId,
      targetKind: "RESOURCE",
      targetId: resourceId,
      resourceCount: 1,
      capacityUnitsPerResource: 1,
      customerSelectionAllowed: true,
      deferredPoolCapacity: null,
      eligibleResourceIds: [],
    })),
  );

  for (const [serviceOfferingId, displayName, timeZone] of [
    ["academy-dst", "Academy scheduling lab", "America/New_York"],
    ["offering-1", "Academy calendar appointments", "UTC"],
  ] as const) {
    const serviceId = `${serviceOfferingId}-subject`;
    await tenancy.services.insert(active, { serviceId, displayName, state: "ACTIVE" });
    await tenancy.serviceOfferings.insert(active, {
      serviceOfferingId,
      serviceId,
      scopeNodeId,
      displayName,
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    const daylightSaving = serviceOfferingId === "academy-dst";
    const adjustedSchedule = createSchedule({
      ...schedule,
      timeZone,
      rules: [{
        weekdays: daylightSaving ? [7] : [1, 2, 3, 4, 5, 6, 7],
        intervals: daylightSaving
          ? [{ startTime: "00:00", endTime: "04:00" }]
          : [{ startTime: "08:00", endTime: "18:00" }],
      }],
      setupBufferMinutes: daylightSaving ? 30 : 0,
      bookingHorizonMinutes: daylightSaving ? 600_000 : 525_600,
    });
    await schedules.replace(active, createScheduleOwnerReference({
      kind: "OFFERING", ownerId: serviceOfferingId,
    }), adjustedSchedule);
    const resourceId = `${serviceOfferingId}-room`;
    await tenancy.resources.insert(active, {
      resourceId,
      displayName: resourceId,
      primaryScopeNodeId: scopeNodeId,
      additionalScopeNodeIds: [],
      ownership: { kind: "ORGANIZATION" },
      capacity: { state: "VALUE", value: 2 },
      state: "ACTIVE",
    });
    await schedules.replace(active, createScheduleOwnerReference({
      kind: "RESOURCE", ownerId: resourceId,
    }), adjustedSchedule);
    await createTypeOrmResourceRequirementRepository(dataSource).replace(active,
      createOfferingAssignmentPolicy({ organizationId, serviceOfferingId, assignmentPolicy: "ASSIGN_AT_HOLD" }),
      [createResourceRequirement({
        organizationId,
        serviceOfferingId,
        resourceRequirementId: `${resourceId}-required`,
        targetKind: "RESOURCE",
        targetId: resourceId,
        resourceCount: 1,
        capacityUnitsPerResource: 1,
        customerSelectionAllowed: false,
        deferredPoolCapacity: null,
        eligibleResourceIds: [],
      })],
    );
  }

  const scienceResourceId = "science-room";
  await tenancy.resources.insert(active, {
    resourceId: scienceResourceId,
    displayName: "Science room",
    primaryScopeNodeId: scopeNodeId,
    additionalScopeNodeIds: [],
    ownership: { kind: "ORGANIZATION" },
    capacity: { state: "VALUE", value: 2 },
    state: "ACTIVE",
  });
  await schedules.replace(active, createScheduleOwnerReference({
    kind: "RESOURCE", ownerId: scienceResourceId,
  }), schedule);
  await createTypeOrmResourceRequirementRepository(dataSource).replace(active,
    createOfferingAssignmentPolicy({
      organizationId, serviceOfferingId: scienceOfferingId, assignmentPolicy: "ASSIGN_AT_HOLD",
    }),
    [createResourceRequirement({
      organizationId, serviceOfferingId: scienceOfferingId,
      resourceRequirementId: "science-room-required", targetKind: "RESOURCE", targetId: scienceResourceId,
      resourceCount: 1, capacityUnitsPerResource: 1, customerSelectionAllowed: false,
      deferredPoolCapacity: null, eligibleResourceIds: [],
    })],
  );

  const labRoomIds = [originalLabRoomId, replacementLabRoomId];
  for (const resourceId of labRoomIds) {
    await tenancy.resources.insert(active, {
      resourceId, displayName: resourceId, primaryScopeNodeId: scopeNodeId,
      additionalScopeNodeIds: [], ownership: { kind: "ORGANIZATION" },
      capacity: { state: "VALUE", value: 2 }, state: "ACTIVE",
    });
    await schedules.replace(active, createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }), schedule);
  }
  const labPoolId = "mathematics-laboratories";
  await tenancy.resourcePools.insert(active, {
    resourcePoolId: labPoolId, displayName: "Mathematics laboratories",
    resourceIds: [...labRoomIds], state: "ACTIVE",
  });
  await createTypeOrmResourceRequirementRepository(dataSource).replace(active,
    createOfferingAssignmentPolicy({
      organizationId, serviceOfferingId: labOfferingId, assignmentPolicy: "ASSIGN_AT_HOLD",
    }),
    [createResourceRequirement({
      organizationId, serviceOfferingId: labOfferingId, resourceRequirementId: labRoomRequirementId,
      targetKind: "RESOURCE_POOL", targetId: labPoolId,
      resourceCount: 1, capacityUnitsPerResource: 1, customerSelectionAllowed: true,
      deferredPoolCapacity: 2, eligibleResourceIds: [...labRoomIds],
    })],
  );

  const occurrence = (
    occurrenceOrganization: string,
    serviceOfferingId: string,
    occurrenceId: string,
    date: string,
  ) => ({
    organizationId: occurrenceOrganization,
    serviceOfferingId,
    occurrenceId,
    scopeNodeId,
    startAt: new Date(academyStart(date)),
    endAt: new Date(academyEnd(date)),
    timeZone: "UTC",
    state: "PUBLISHED",
    capacityState: "FINITE",
    capacity: 2,
    reservedQuantity: 0,
  });
  await dataSource.getRepository("ReserbaseOccurrence").insert([
    ...dates.map((date, index) => occurrence(organizationId, offeringId, academyOccurrenceId(index), date)),
    ...dates.slice(6, 9).map((date, index) => occurrence(organizationId, labOfferingId, `lab-occurrence-${index + 1}`, date)),
    occurrence(organizationId, scienceOfferingId, "science-occurrence-1", dates[0]!),
    occurrence(organizationId, scienceOfferingId, "science-occurrence-2", dates[1]!),
    occurrence(otherOrganizationId, otherOfferingId, "other-occurrence", dates[0]!),
  ]);
  return dates;
}
