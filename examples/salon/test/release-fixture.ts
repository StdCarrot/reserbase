import {
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSystemOperationScope,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
  type PublicPermissionId,
} from "@reserbase/core";
import {
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";

import { createExampleProductionHost } from "@reserbase/example-shared";
import { provisionReferenceDeliveryServiceAuthority } from "@reserbase/example-shared/reference";
import {
  eligibleStylistId,
  ineligibleStylistId,
  modes,
  offeringId,
  organizationId,
  poolId,
  requirementId,
  salonScopeId,
} from "../src/catalog.js";

const actors = [
  "customer", "customer-two", "customer-three",
  "employee", "manager", "outside-manager", "administrator",
] as const;
export type SalonActor = typeof actors[number];

const customerPermissions = [
  "reserbase.catalog.read",
  "reserbase.booking.create",
  "reserbase.booking.read",
  "reserbase.waitlist.join",
  "reserbase.waitlist.read",
  "reserbase.payment.create",
] as const satisfies readonly PublicPermissionId[];
const assignmentPermission = "reserbase.booking.assign" satisfies PublicPermissionId;

function schedule(startTime: string, endTime: string) {
  return createSchedule({
    timeZone: "UTC",
    rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], intervals: [{ startTime, endTime }] }],
    exceptions: [],
    startIncrementMinutes: 30,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

export async function seedSalon(env: Readonly<NodeJS.ProcessEnv>) {
  const host = createExampleProductionHost({ scenario: "salon", env });
  await host.migrateDataSource();
  const { dataSource } = host;
  const context = requireOrganizationContext({
    principal: { kind: "principal", principalId: "manager" },
    organizationId,
    locale: "en",
    timeZone: "UTC",
    requestId: "salon-release-provision",
    permissions: [],
  });
  const tenancy = createTypeOrmTenancyRepositories(dataSource);

  try {
    await tenancy.systemOrganizations.insert({ organizationId, displayName: "Salon", state: "ACTIVE" });
    for (const principalId of actors) {
      await host.authAdapter.identity.createUser({ principalId });
    }
    for (const scopeNodeId of [salonScopeId, "separate-location"]) {
      await tenancy.scopeHierarchy.createScope(context, {
        scopeNodeId,
        kind: "LOCATION",
        displayName: scopeNodeId,
        parentScopeNodeId: null,
        state: "ACTIVE",
      });
    }
    const tokens = new Map<SalonActor, string>();
    for (const principalId of actors) {
      const manager = principalId === "manager" || principalId === "outside-manager";
      const employee = principalId === "employee";
      const administrator = principalId === "administrator";
      await tenancy.memberships.insert(context, {
        membershipId: `${principalId}-membership`,
        principalId,
        roles: [administrator ? "ORG_ADMIN" : manager ? "MANAGER" : employee ? "EMPLOYEE" : "CUSTOMER"],
        assignedScopeNodeIds: principalId === "manager" ? [salonScopeId]
          : manager || employee ? ["separate-location"] : [],
        permissionIds: manager || administrator
          ? [...customerPermissions, "reserbase.booking.approve", "reserbase.booking.manage",
            "reserbase.membership.manage", "reserbase.payment.manage", "reserbase.refund.manage",
            "reserbase.waitlist.manage", "reserbase.policy.manage", assignmentPermission]
          : employee ? [assignmentPermission]
            : principalId === "customer" ? [...customerPermissions, "reserbase.catalog.publish"] : customerPermissions,
        state: "ACTIVE",
      });
      const session = await host.authAdapter.identity.issueSession({
        expiresInSeconds: 900,
        organizationId,
        permissionVersion: 0,
        principalId,
        source: "PASSWORD",
      });
      tokens.set(principalId, session.token);
    }
    await provisionReferenceDeliveryServiceAuthority(dataSource, organizationId, createSystemOperationScope({
      principal: { kind: "principal", principalId: "administrator" },
      requestId: "salon-release-delivery-provision",
    }));

    await tenancy.services.insert(context, {
      serviceId: "hair-service", displayName: "Hair service", state: "ACTIVE",
    });
    const schedules = createTypeOrmScheduleRepository(dataSource);
    for (const resourceId of [eligibleStylistId, ineligibleStylistId]) {
      await tenancy.resources.insert(context, {
        resourceId,
        primaryScopeNodeId: salonScopeId,
        additionalScopeNodeIds: [],
        displayName: resourceId,
        capacity: { state: "VALUE", value: 1 },
        ownership: { kind: "ORGANIZATION" },
        state: "ACTIVE",
      });
      await schedules.replace(
        context,
        createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
        resourceId === eligibleStylistId ? schedule("10:00", "18:00") : schedule("08:00", "18:00"),
      );
    }
    await tenancy.resourcePools.insert(context, {
      resourcePoolId: poolId,
      displayName: "Stylists",
      resourceIds: [eligibleStylistId, ineligibleStylistId],
      state: "ACTIVE",
    });

    const requirements = createTypeOrmResourceRequirementRepository(dataSource);
    for (const mode of modes) {
      const serviceOfferingId = offeringId(mode);
      await tenancy.serviceOfferings.insert(context, {
        serviceOfferingId,
        serviceId: "hair-service",
        scopeNodeId: salonScopeId,
        displayName: `${mode} stylist`,
        inventoryMode: "ON_DEMAND",
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: mode === "payment" ? { amountMinor: 5_000, currency: "USD" } : null,
        state: "ACTIVE",
      });
      await schedules.replace(
        context,
        createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }),
        schedule("08:00", "18:00"),
      );
      await requirements.replace(
        context,
        createOfferingAssignmentPolicy({
          organizationId,
          serviceOfferingId,
          assignmentPolicy: mode === "deferred" ? "ASSIGN_AT_APPROVAL"
            : mode === "manual" ? "MANUAL_ASSIGNMENT" : "ASSIGN_AT_HOLD",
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
      const owner = { organizationId, kind: "OFFERING" as const, ownerId: serviceOfferingId };
      if (mode === "deferred" || mode === "payment") await tenancy.policyAssignments.put(context, {
        owner, policyKey: "approval", value: { state: "VALUE", value: true },
      });
      if (mode === "hold") await tenancy.policyAssignments.put(context, {
        owner, policyKey: "holdMinutes", value: { state: "VALUE", value: 10 },
      });
      if (mode === "payment") {
        await tenancy.policyAssignments.put(context, {
          owner, policyKey: "refundPolicy", value: { state: "VALUE", value: { mode: "FULL_OR_PARTIAL" } },
        });
        await tenancy.policyAssignments.put(context, {
          owner,
          policyKey: "payment",
          value: { state: "VALUE", value: { required: true, timing: "BEFORE_APPROVAL" } },
        });
        await tenancy.policyAssignments.put(context, {
          owner, policyKey: "holdMinutes", value: { state: "VALUE", value: 20 },
        });
      }
    }
    return { host, tokens };
  } catch (error) {
    await dataSource.destroy();
    throw error;
  }
}
