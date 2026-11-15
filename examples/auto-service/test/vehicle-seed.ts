import {
  CORE_PUBLIC_PERMISSION_IDS,
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
} from "@reserbase/core";
import { REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID } from "@reserbase/server";
import {
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";

import { vehicleCatalog, vehicleOfferings } from "../src/catalog.js";
import { autoServiceVehicleEntityName } from "../src/extension.js";

const { organizationId, otherOrganizationId, scopeNodeId, bayIds, technicianIds } = vehicleCatalog;

export const vehicleActors = ["customer", "manager", "administrator"] as const;
export type VehicleActor = (typeof vehicleActors)[number];

export async function seedVehicleCatalog(dataSource: DataSource, scenarioId?: string) {
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  const schedules = createTypeOrmScheduleRepository(dataSource);
  const requirements = createTypeOrmResourceRequirementRepository(dataSource);
  const context = (activeOrganizationId: string) => requireOrganizationContext({
    principal: { kind: "principal", principalId: "manager" },
    organizationId: activeOrganizationId,
    permissions: [],
    locale: "en",
    timeZone: "UTC",
    requestId: "vehicle-catalog",
  });
  const active = context(organizationId);
  const other = context(otherOrganizationId);
  for (const [current, displayName] of [[active, "Service Center"], [other, "Other Service Center"]] as const) {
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

  for (const principalId of vehicleActors) {
    const role = principalId === "administrator" ? "ORG_ADMIN"
      : principalId === "manager" ? "MANAGER" : "CUSTOMER";
    await dataSource.getRepository("ReserbasePrincipal").insert({ principalId, kind: "principal" });
    const permissionIds = [...CORE_PUBLIC_PERMISSION_IDS];
    await tenancy.memberships.insert(active, {
      membershipId: `${principalId}-membership`,
      principalId,
      roles: [role],
      assignedScopeNodeIds: role === "MANAGER" ? [scopeNodeId] : [],
      permissionIds: principalId === "administrator"
        ? [...permissionIds, "reserbase.extension.auto-service.manage"]
        : permissionIds,
      state: "ACTIVE",
    });
  }
  const deliveryPrincipalId = REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID;
  await dataSource.getRepository("ReserbasePrincipal").insert({ principalId: deliveryPrincipalId, kind: "principal" });
  await tenancy.memberships.insert(active, {
    membershipId: "delivery-membership",
    principalId: deliveryPrincipalId,
    roles: ["ORG_ADMIN"],
    assignedScopeNodeIds: [],
    permissionIds: ["reserbase.payment.manage", "reserbase.refund.manage"],
    state: "ACTIVE",
  });

  const schedule = createSchedule({
    timeZone: "UTC",
    rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], intervals: [{ startTime: "08:00", endTime: "18:00" }] }],
    exceptions: [],
    startIncrementMinutes: 15,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: scenarioId === "CC-02" ? 15 : 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
  for (const resourceId of [...bayIds, ...technicianIds, "bay-alternate", "technician-alternate"]) {
    await tenancy.resources.insert(active, {
      resourceId,
      displayName: resourceId,
      primaryScopeNodeId: scopeNodeId,
      additionalScopeNodeIds: [],
      ownership: { kind: "ORGANIZATION" },
      capacity: { state: "VALUE", value: scenarioId === "CC-10" ? 2 : 1 },
      state: "ACTIVE",
    });
    await schedules.replace(active,
      createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }), schedule);
  }
  const pools = [
    { kind: "bay", resourcePoolId: "bays", displayName: "Service bays", resourceIds: bayIds },
    { kind: "technician", resourcePoolId: "technicians", displayName: "Technicians", resourceIds: technicianIds },
    { kind: "bay", resourcePoolId: "alternate-bays", displayName: "Alternate service bays", resourceIds: ["bay-alternate"] },
    { kind: "technician", resourcePoolId: "alternate-technicians", displayName: "Alternate technicians", resourceIds: ["technician-alternate"] },
  ] as const;
  for (const { resourcePoolId, displayName, resourceIds } of pools) {
    await tenancy.resourcePools.insert(active, { resourcePoolId, displayName, resourceIds, state: "ACTIVE" });
  }
  await tenancy.services.insert(active, { serviceId: "auto-service", displayName: "Auto Service", state: "ACTIVE" });
  for (const [serviceOfferingId, displayName] of Object.entries(vehicleOfferings)) {
    await tenancy.serviceOfferings.insert(active, {
      serviceOfferingId,
      serviceId: "auto-service",
      displayName,
      scopeNodeId,
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: serviceOfferingId === "vehicle-paid" ? { amountMinor: 10_000, currency: "USD" } : null,
      state: "ACTIVE",
    });
    await schedules.replace(active,
      createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }), schedule);
    await requirements.replace(active, createOfferingAssignmentPolicy({
      organizationId,
      serviceOfferingId,
      assignmentPolicy: "ASSIGN_AT_HOLD",
    }), pools.filter(({ resourcePoolId }) => (
      resourcePoolId.startsWith("alternate-") === (serviceOfferingId === "vehicle-alternate")
    )).map(({ kind, resourcePoolId, resourceIds }) => createResourceRequirement({
      organizationId,
      serviceOfferingId,
      resourceRequirementId: `${serviceOfferingId}-${kind}`,
      targetKind: "RESOURCE_POOL",
      targetId: resourcePoolId,
      customerSelectionAllowed: true,
      resourceCount: 1,
      capacityUnitsPerResource: 1,
      deferredPoolCapacity: resourceIds.length,
      eligibleResourceIds: resourceIds,
    })));
    const owner = { organizationId, kind: "OFFERING" as const, ownerId: serviceOfferingId };
    if (serviceOfferingId === "vehicle-approved") {
      await tenancy.policyAssignments.put(active, { owner, policyKey: "approval", value: { state: "VALUE", value: true } });
    }
    if (serviceOfferingId === "vehicle-paid") {
      await tenancy.policyAssignments.put(active, {
        owner, policyKey: "payment", value: { state: "VALUE", value: { required: true, timing: "BEFORE_APPROVAL" } },
      });
      await tenancy.policyAssignments.put(active, {
        owner, policyKey: "refundPolicy", value: { state: "VALUE", value: { mode: "FULL_OR_PARTIAL" } },
      });
    }
    if (serviceOfferingId === "vehicle-paid") {
      await tenancy.policyAssignments.put(active, { owner, policyKey: "holdMinutes", value: { state: "VALUE", value: 20 } });
    }
  }

  await dataSource.getRepository(autoServiceVehicleEntityName).insert({
    organizationId: otherOrganizationId,
    vehicleId: "other-vehicle",
    bookingId: "other-booking",
    category: "CAR",
    manufacturer: "ACME",
    model: "Roadster",
  });
}
