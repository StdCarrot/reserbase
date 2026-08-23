import {
  createOfferingAssignmentPolicy,
  createOrganizationOperationScope,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
} from "@reserbase/core";
import { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmBookingCommandSourceRepository,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
} from "../src/index.js";

function schedule() {
  return createSchedule({
    timeZone: "UTC",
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

describe("booking command source repository", () => {
  test("loads the active command snapshot only inside its transaction", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "command_source_",
    });
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      ...createReserbaseDataSourceConfiguration(namespace),
    });
    await dataSource.initialize();
    try {
      await dataSource.runMigrations();
      const tenancy = createTypeOrmTenancyRepositories(dataSource);
      await tenancy.systemOrganizations.insert({
        organizationId: "organization",
        displayName: "Organization",
        state: "ACTIVE",
      });
      await dataSource.getRepository("ReserbasePrincipal").insert({
        principalId: "operator",
        kind: "principal",
      });
      const context = requireOrganizationContext({
        principal: { kind: "principal", principalId: "operator" },
        organizationId: "organization",
        locale: "en",
        timeZone: "UTC",
        permissions: [],
        requestId: "request",
      });
      const scope = createOrganizationOperationScope(context);
      await tenancy.scopeHierarchy.createScope(context, {
        scopeNodeId: "location",
        displayName: "Location",
        kind: "LOCATION",
        parentScopeNodeId: null,
        state: "ACTIVE",
      });
      await tenancy.services.insert(context, {
        serviceId: "service",
        displayName: "Service",
        state: "ACTIVE",
      });
      await tenancy.serviceOfferings.insert(context, {
        serviceOfferingId: "offering",
        serviceId: "service",
        scopeNodeId: "location",
        displayName: "Offering",
        inventoryMode: "FIXED_OCCURRENCE",
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: { amountMinor: 1_000, currency: "USD" },
        state: "ACTIVE",
      });
      await tenancy.serviceOfferings.insert(context, {
        serviceOfferingId: "offering-without-resources",
        serviceId: "service",
        scopeNodeId: "location",
        displayName: "Offering without resources",
        inventoryMode: "FIXED_OCCURRENCE",
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: null,
        state: "ACTIVE",
      });
      await tenancy.resources.insert(context, {
        resourceId: "resource",
        primaryScopeNodeId: "location",
        additionalScopeNodeIds: [],
        displayName: "Resource",
        capacity: { state: "VALUE", value: 2 },
        ownership: { kind: "ORGANIZATION" },
        state: "ACTIVE",
      });
      await tenancy.policyAssignments.put(context, {
        owner: {
          organizationId: "organization",
          kind: "ORGANIZATION",
          ownerId: "organization",
        },
        policyKey: "approval",
        value: { state: "VALUE", value: { required: true } },
      });
      for (const owner of [
        createScheduleOwnerReference({ kind: "OFFERING", ownerId: "offering" }),
        createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "resource" }),
      ]) {
        await createTypeOrmScheduleRepository(dataSource).replace(
          context,
          owner,
          schedule(),
        );
      }
      await createTypeOrmResourceRequirementRepository(dataSource).replace(
        context,
        createOfferingAssignmentPolicy({
          organizationId: "organization",
          serviceOfferingId: "offering",
          assignmentPolicy: "ASSIGN_AT_HOLD",
        }),
        [createResourceRequirement({
          organizationId: "organization",
          resourceRequirementId: "requirement",
          serviceOfferingId: "offering",
          targetKind: "RESOURCE",
          targetId: "resource",
          resourceCount: 1,
          capacityUnitsPerResource: 1,
          customerSelectionAllowed: true,
          deferredPoolCapacity: null,
          eligibleResourceIds: [],
        })],
      );
      await dataSource.getRepository("ReserbaseOccurrence").insert({
        organizationId: "organization",
        occurrenceId: "occurrence",
        serviceOfferingId: "offering",
        scopeNodeId: "location",
        startAt: new Date("2026-07-22T10:00:00.000Z"),
        endAt: new Date("2026-07-22T11:00:00.000Z"),
        timeZone: "UTC",
        state: "PUBLISHED",
        capacityState: "FINITE",
        capacity: 2,
        reservedQuantity: 0,
      });
      await dataSource.getRepository("ReserbaseOccurrence").insert({
        organizationId: "organization",
        occurrenceId: "occurrence-without-resources",
        serviceOfferingId: "offering-without-resources",
        scopeNodeId: "location",
        startAt: new Date("2026-07-22T12:00:00.000Z"),
        endAt: new Date("2026-07-22T13:00:00.000Z"),
        timeZone: "UTC",
        state: "PUBLISHED",
        capacityState: "FINITE",
        capacity: 2,
        reservedQuantity: 0,
      });

      const snapshot = await dataSource.transaction((manager) => (
        createTypeOrmBookingCommandSourceRepository(dataSource, manager).load(
          scope,
          {
            serviceOfferingId: "offering",
            occurrenceId: "occurrence",
            requestedResourceIds: ["resource"],
          },
        )
      ));

      expect(snapshot).toMatchObject({
        offering: { serviceOfferingId: "offering", state: "ACTIVE" },
        occurrence: { occurrenceId: "occurrence", state: "PUBLISHED" },
        assignmentPolicy: { assignmentPolicy: "ASSIGN_AT_HOLD" },
        resourceRequirements: [{ resourceRequirementId: "requirement" }],
        eligibleResources: [{ resourceId: "resource", state: "ACTIVE" }],
        resourceSchedules: [{ resourceId: "resource" }],
        resolvedPolicies: [{ policyKey: "approval", state: "VALUE" }],
      });
      expect(snapshot.offeringSchedule).not.toBeNull();
      expect(new Date(snapshot.databaseTime).toISOString())
        .toBe(snapshot.databaseTime);
      expect(() => createTypeOrmBookingCommandSourceRepository(
        dataSource,
        dataSource.manager,
      )).toThrow("active transaction");

      await expect(dataSource.transaction((manager) => (
        createTypeOrmBookingCommandSourceRepository(dataSource, manager).load(
          scope,
          {
            serviceOfferingId: "offering-without-resources",
            occurrenceId: "occurrence-without-resources",
            requestedResourceIds: [],
          },
        )
      ))).resolves.toMatchObject({
        assignmentPolicy: null,
        resourceRequirements: [],
        eligibleResources: [],
        resourceSchedules: [],
      });
    } finally {
      await dataSource.destroy();
    }
  });
});
