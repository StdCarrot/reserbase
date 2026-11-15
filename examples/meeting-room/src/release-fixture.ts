import {
  CORE_PUBLIC_PERMISSION_IDS,
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  localDateTimeForInstant,
  requireOrganizationContext,
  type PolicyAssignment,
} from "@reserbase/core";
import {
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  readDatabaseTime,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";

export const meetingRoomIds = {
  organization: "meeting-room",
  foreignOrganization: "meeting-room-other",
  location: "mr-location",
  region: "mr-region",
  outside: "mr-outside",
  foreignScope: "mr-foreign",
  room: "mr-room",
  alternateRoom: "mr-room-alternate",
  sameTenantRoom: "mr-room-outside",
  foreignRoom: "mr-room-foreign",
  employeeRoom: "mr-room-employee",
  offering: "mr-offering",
  alternateOffering: "mr-offering-alternate",
  overnightOffering: "mr-offering-overnight",
  daylightOffering: "mr-offering-daylight",
  overnightRoom: "mr-room-overnight",
  daylightRoom: "mr-room-daylight",
  overnightCompanionRoom: "mr-room-overnight-companion",
  customer: "mr-customer",
  secondCustomer: "mr-second-customer",
  employee: "mr-employee",
  manager: "mr-manager",
  admin: "mr-admin",
  foreignAdmin: "mr-foreign-admin",
} as const;

export const meetingRoomTimeZone = "America/New_York";
const id = meetingRoomIds;

function context(organizationId: string) {
  return requireOrganizationContext({
    organizationId,
    locale: "en",
    timeZone: meetingRoomTimeZone,
    requestId: "meeting-room-setup",
    principal: { kind: "principal", principalId: id.admin },
    permissions: [],
  });
}

export function meetingRoomSchedule(
  intervals: readonly { startTime: string; endTime: string }[] = [
    { startTime: "09:10", endTime: "17:10" },
  ],
  { timeZone = meetingRoomTimeZone, setup = 10, cleanup = 20 } = {},
) {
  return createSchedule({
    timeZone,
    rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], intervals }],
    exceptions: [],
    startIncrementMinutes: 30,
    duration: { kind: "RANGE", minimumMinutes: 30, maximumMinutes: 120, incrementMinutes: 30 },
    setupBufferMinutes: setup,
    cleanupBufferMinutes: cleanup,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 730 * 24 * 60,
  });
}

export async function meetingRoomDate(dataSource: DataSource) {
  const now = await readDatabaseTime(dataSource.manager);
  now.setUTCDate(now.getUTCDate() + 10);
  return localDateTimeForInstant({ instant: now.toISOString(), timeZone: meetingRoomTimeZone }).localDate;
}

export async function seedMeetingRoom(dataSource: DataSource, { primaryCapacity = 1 } = {}) {
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  const own = context(id.organization);
  const foreign = context(id.foreignOrganization);
  for (const [organizationId, displayName] of [
    [id.organization, "Meeting Rooms"],
    [id.foreignOrganization, "Other Organization"],
  ]) {
    await tenancy.systemOrganizations.insert({ organizationId, displayName, state: "ACTIVE" });
  }
  const memberships = [
    [id.customer, "CUSTOMER", own, []],
    [id.secondCustomer, "CUSTOMER", own, []],
    [id.employee, "EMPLOYEE", own, []],
    [id.manager, "MANAGER", own, [id.region]],
    [id.admin, "ORG_ADMIN", own, []],
    [id.foreignAdmin, "ORG_ADMIN", foreign, []],
  ] as const;
  await dataSource.getRepository("ReserbasePrincipal").insert(memberships.map(([principalId]) => (
    { principalId, kind: "principal" }
  )));

  for (const [scopeContext, scopeNodeId, kind, parentScopeNodeId, displayName] of [
    [own, id.region, "REGION", null, "Managed Region"],
    [own, id.location, "LOCATION", id.region, "Meeting Center"],
    [own, id.outside, "LOCATION", null, "Outside Region"],
    [foreign, id.foreignScope, "LOCATION", null, "Foreign Center"],
  ] as const) {
    await tenancy.scopeHierarchy.createScope(scopeContext, {
      scopeNodeId, kind, parentScopeNodeId, displayName, state: "ACTIVE",
    });
  }
  for (const [principalId, role, memberContext, assignedScopeNodeIds] of memberships) {
    await tenancy.memberships.insert(memberContext, {
      principalId,
      membershipId: `${principalId}-membership`,
      assignedScopeNodeIds,
      roles: [role],
      permissionIds: role === "ORG_ADMIN" ? CORE_PUBLIC_PERMISSION_IDS : role === "MANAGER" ? [
        "reserbase.catalog.read", "reserbase.catalog.manage", "reserbase.policy.read",
        "reserbase.policy.manage", "reserbase.scope.read", "reserbase.schedule.read",
        "reserbase.schedule.manage", "reserbase.booking.manage", "reserbase.booking.read",
        "reserbase.waitlist.manage",
      ] : role === "EMPLOYEE" ? [
        "reserbase.catalog.read", "reserbase.catalog.publish", "reserbase.schedule.read",
        "reserbase.schedule.manage", "reserbase.booking.manage",
      ] : [
        "reserbase.catalog.read", "reserbase.booking.create", "reserbase.booking.read",
        "reserbase.waitlist.join", "reserbase.waitlist.read",
      ],
      state: "ACTIVE",
    });
  }
  for (const [ownerContext, resourceId, primaryScopeNodeId, displayName] of [
    [own, id.room, id.location, "Main Meeting Room"],
    [own, id.alternateRoom, id.location, "Alternate Meeting Room"],
    [own, id.overnightRoom, id.location, "Overnight Meeting Room"],
    [own, id.overnightCompanionRoom, id.location, "Overnight Companion Room"],
    [own, id.daylightRoom, id.location, "Daylight Meeting Room"],
    [own, id.employeeRoom, id.location, "Employee Room"],
    [own, id.sameTenantRoom, id.outside, "Outside Meeting Room"],
    [foreign, id.foreignRoom, id.foreignScope, "Foreign Meeting Room"],
  ] as const) {
    await tenancy.resources.insert(ownerContext, {
      resourceId, primaryScopeNodeId, displayName, additionalScopeNodeIds: [],
      ownership: resourceId === id.employeeRoom
        ? { kind: "PRINCIPAL", principalId: id.employee }
        : { kind: "ORGANIZATION" },
      capacity: { state: "VALUE", value: resourceId === id.room ? primaryCapacity : 1 },
      state: "ACTIVE",
    });
  }

  const serviceId = "mr-service";
  await tenancy.services.insert(own, { serviceId, displayName: "Room Reservations", state: "ACTIVE" });
  const requirements = createTypeOrmResourceRequirementRepository(dataSource);
  const schedules = createTypeOrmScheduleRepository(dataSource);
  const offeringSchedules = [
    [id.offering, id.room, "Room Reservation", meetingRoomSchedule()],
    [id.alternateOffering, id.alternateRoom, "Alternate Room Reservation", meetingRoomSchedule()],
    [id.overnightOffering, id.overnightRoom, "Overnight Room Reservation",
      meetingRoomSchedule([{ startTime: "00:00", endTime: "03:00" }])],
    [id.daylightOffering, id.daylightRoom, "Daylight Meeting Reservation",
      meetingRoomSchedule([{ startTime: "01:10", endTime: "04:10" }], { setup: 0, cleanup: 0 })],
  ] as const;
  for (const [serviceOfferingId, resourceId, displayName, schedule] of offeringSchedules) {
    await tenancy.serviceOfferings.insert(own, {
      serviceOfferingId,
      serviceId,
      displayName,
      scopeNodeId: id.location,
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    const owner = { organizationId: id.organization, serviceOfferingId };
    const selections = serviceOfferingId === id.overnightOffering
      ? [[resourceId, "room"], [id.overnightCompanionRoom, "companion-room"]] as const
      : [[resourceId, "room"]] as const;
    await requirements.replace(
      own,
      createOfferingAssignmentPolicy({ ...owner, assignmentPolicy: "ASSIGN_AT_HOLD" }),
      selections.map(([targetId, suffix]) => createResourceRequirement({
        ...owner,
        resourceRequirementId: `${serviceOfferingId}-${suffix}`,
        targetKind: "RESOURCE",
        targetId,
        resourceCount: 1,
        capacityUnitsPerResource: 1,
        customerSelectionAllowed: true,
        deferredPoolCapacity: null,
        eligibleResourceIds: [],
      })),
    );
    await schedules.replace(own, createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }), schedule);
    for (const [ownerId] of selections) {
      await schedules.replace(own, createScheduleOwnerReference({ kind: "RESOURCE", ownerId }), schedule);
    }
  }
  const policyKey = "cancellationCutoffMinutes";
  await tenancy.policyAssignments.put(own, {
    owner: { kind: "ORGANIZATION", ownerId: id.organization, organizationId: id.organization },
    policyKey: "timeZone",
    value: { state: "VALUE", value: meetingRoomTimeZone },
  });
  const assignments: Array<Pick<PolicyAssignment, "value"> & { kind: PolicyAssignment["owner"]["kind"]; ownerId: string }> = [
    { kind: "ORGANIZATION", ownerId: id.organization, value: { state: "VALUE", value: 60 } },
    { kind: "SCOPE", ownerId: id.region, value: { state: "INHERIT" } },
    { kind: "SCOPE", ownerId: id.location, value: { state: "INHERIT" } },
    { kind: "RESOURCE", ownerId: id.room, value: { state: "INHERIT" } },
    { kind: "OFFERING", ownerId: id.offering, value: { state: "INHERIT" } },
  ];
  for (const { kind, ownerId, value } of assignments) {
    await tenancy.policyAssignments.put(own, {
      owner: { kind, ownerId, organizationId: id.organization },
      policyKey,
      value,
    });
  }
}
