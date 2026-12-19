import * as core from "@reserbase/core";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as notifications from "../../notifications/src/index.js";
import {
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  WAITLIST_PROMOTION_JOB_ID,
  createBookingDomainDeliveryHandler,
  createBookingService,
  createJobRegistry,
  createJobRunner,
  createSmtpNotificationDeliveryEffect,
  createWaitlistPromotionJob,
  createWaitlistPromotionService,
} from "../src/index.js";
import { withDiagnosticMetrics } from "../src/diagnostics/metrics.js";
import { appendWaitlistPromotionTargetRequest } from "../src/waitlist/promotion-outbox.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
  openDataSources.clear();
});

function context(principalId: string, permissionIds: readonly string[] = []) {
  return core.requireOrganizationContext({
    principal: { kind: "principal", principalId },
    organizationId: "organization-a",
    locale: "en",
    timeZone: "UTC",
    permissions: permissionIds.map((permissionId) => ({ permissionId })),
    requestId: `request-${principalId}`,
  });
}

function schedule() {
  return core.createSchedule({
    timeZone: "UTC",
    rules: [{
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      intervals: [{ startTime: "00:00", endTime: "23:59" }],
    }],
    exceptions: [],
    startIncrementMinutes: 1,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 525_600,
  });
}

async function fixture(input: Readonly<{
  paymentRequired?: boolean;
  policies?: readonly core.WaitlistPromotionPolicy[];
}> = {}) {
  const namespace = typeormAdapter.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "waitlist_promotion_",
  });
  const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(
    namespace,
  );
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  const customer = context("customer");
  const manager = context("manager");
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId: "organization-a",
    displayName: "Organization A",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert([
    { principalId: "customer", kind: "principal" },
    { principalId: "manager", kind: "principal" },
  ]);
  await tenancy.scopeHierarchy.createScope(customer, {
    scopeNodeId: "location",
    kind: "LOCATION",
    displayName: "Location",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(manager, {
    membershipId: "manager-membership",
    principalId: "manager",
    roles: ["MANAGER"],
    assignedScopeNodeIds: ["location"],
    permissionIds: ["reserbase.waitlist.manage"],
    state: "ACTIVE",
  });
  await tenancy.memberships.insert(manager, {
    membershipId: "customer-membership",
    principalId: "customer",
    roles: ["CUSTOMER"],
    assignedScopeNodeIds: [],
    permissionIds: ["reserbase.booking.create"],
    state: "ACTIVE",
  });
  await tenancy.services.insert(customer, {
    serviceId: "service-a",
    displayName: "Service",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(customer, {
    serviceOfferingId: "offering-fixed",
    serviceId: "service-a",
    scopeNodeId: "location",
    displayName: "Fixed offering",
    inventoryMode: "FIXED_OCCURRENCE",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: input.paymentRequired
      ? { amountMinor: 5_000, currency: "USD" }
      : null,
    state: "ACTIVE",
  });
  if (input.paymentRequired) {
    await tenancy.policyAssignments.put(customer, {
      owner: {
        organizationId: "organization-a",
        kind: "OFFERING",
        ownerId: "offering-fixed",
      },
      policyKey: "payment",
      value: {
        state: "VALUE",
        value: {
          required: true,
          requirementId: "payment",
          timing: "BEFORE_APPROVAL",
        },
      },
    });
  }
  await typeormAdapter.createTypeOrmScheduleRepository(dataSource).replace(
    customer,
    core.createScheduleOwnerReference({
      kind: "OFFERING",
      ownerId: "offering-fixed",
    }),
    schedule(),
  );
  await dataSource.getRepository("ReserbaseOccurrence").insert({
    organizationId: "organization-a",
    occurrenceId: "occurrence-one",
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    startAt: new Date("2027-07-20T09:00:00.000Z"),
    endAt: new Date("2027-07-20T10:00:00.000Z"),
    timeZone: "UTC",
    state: "PUBLISHED",
    capacityState: "FINITE",
    capacity: 1,
    reservedQuantity: 0,
  });
  const target = core.createFixedOccurrenceWaitlistTarget({
    kind: "FIXED_OCCURRENCE",
    serviceOfferingId: "offering-fixed",
    scopeNodeId: "location",
    occurrenceId: "occurrence-one",
    bookingSeriesId: null,
    recurrenceId: null,
    capacityState: "FINITE",
  });
  const repository = typeormAdapter.createTypeOrmWaitlistRepository(dataSource);
  const policies = input.policies ?? ["FIFO_HOLD"];
  for (const [index, promotionPolicy] of policies.entries()) {
    await repository.insert(customer, core.createWaitlistEntry({
      organizationId: "organization-a",
      waitlistEntryId: `entry-${index + 1}`,
      createdByPrincipalId: "customer",
      target,
      quantity: 1,
      promotionPolicy,
      state: "WAITING",
      eligibility: { status: "ELIGIBLE" },
      offerExpiresAt: null,
      promotionClaim: null,
      createdAt: `2026-07-29T00:00:0${index}.000Z`,
      updatedAt: `2026-07-29T00:00:0${index}.000Z`,
    }));
  }
  return {
    bookingCustomer: context("customer", ["reserbase.booking.create"]),
    customer,
    dataSource,
    manager,
    repository,
    service: createWaitlistPromotionService({ dataSource }),
    target,
  };
}

describe("waitlist promotion", () => {
  test("uses the offering policy for public joins and checks disablement", async () => {
    const current = await fixture();
    const entry = core.createWaitlistEntry({
      ...(await current.repository.findById(current.customer, "entry-1"))!,
      waitlistEntryId: "configured-join",
      promotionPolicy: "AUTO_CONFIRM",
    });
    await expect(current.repository.insertConfigured(current.customer, entry))
      .resolves.toMatchObject({ promotionPolicy: "FIFO_HOLD" });
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(current.dataSource);
    await tenancy.policyAssignments.put(current.customer, {
      owner: { organizationId: "organization-a", kind: "OFFERING", ownerId: "offering-fixed" },
      policyKey: "waitlist",
      value: { state: "VALUE", value: "MANUAL" },
    });
    await expect(current.repository.insertConfigured(current.customer, core.createWaitlistEntry({
      ...entry,
      waitlistEntryId: "manual-join",
    }))).resolves.toMatchObject({ promotionPolicy: "MANUAL" });
    await tenancy.policyAssignments.put(current.customer, {
      owner: { organizationId: "organization-a", kind: "OFFERING", ownerId: "offering-fixed" },
      policyKey: "waitlist",
      value: { state: "DISABLED" },
    });
    await expect(current.repository.insertConfigured(current.customer, core.createWaitlistEntry({
      ...entry,
      waitlistEntryId: "disabled-join",
    }))).rejects.toMatchObject({ code: "WAITLIST_NOT_AVAILABLE" });
  });

  test("dead-letters a malformed promotion event without reserving capacity", async () => {
    const current = await fixture({ policies: ["FIFO_HOLD"] });
    await typeormAdapter.createTypeOrmOutboxRepository(current.dataSource).append({
      schemaVersion: 1,
      eventId: "malformed-promotion-event",
      eventType: "waitlist.promotion.requested",
      scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
      aggregate: { type: "booking", id: "released-booking" },
      payload: {
        releasedQuantity: 0,
        sourceEventId: "source-event",
        target: {
          kind: "FIXED_OCCURRENCE",
          serviceOfferingId: "offering-fixed",
          scopeNodeId: "location",
          occurrenceId: "occurrence-one",
          bookingSeriesId: null,
          recurrenceId: null,
          capacityState: "FINITE",
        },
      },
      jobId: WAITLIST_PROMOTION_JOB_ID,
      attemptLimit: 1,
    });
    const runner = createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(
        current.dataSource,
      ),
      registry: createJobRegistry([createWaitlistPromotionJob({
        actorPrincipalId: "manager",
        dataSource: current.dataSource,
      })]),
    });

    await expect(runner.runOnce({
      batchSize: 1,
      attemptLimit: 1,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 10,
      leaseOwner: "malformed-worker",
      jobId: WAITLIST_PROMOTION_JOB_ID,
    })).resolves.toMatchObject({ deadLettered: 1, succeeded: 0 });
    await expect(current.repository.findById(current.customer, "entry-1"))
      .resolves.toMatchObject({ state: "WAITING" });
    await expect(current.dataSource.getRepository("ReserbaseBooking").count())
      .resolves.toBe(0);
  });

  test("queues promotion with cancellation and processes it once after commit", async () => {
    const current = await fixture({ policies: ["FIFO_HOLD"] });
    const bookingService = createBookingService({ dataSource: current.dataSource });
    const created = await bookingService.createPublic(current.bookingCustomer, {
      serviceOfferingId: "offering-fixed",
      requestedTime: {
        kind: "FIXED_OCCURRENCE",
        occurrenceId: "occurrence-one",
      },
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "capacity-owner",
    });
    const bookingId = (created.payload as { bookingId: string }).bookingId;

    await bookingService.cancelPublic(current.customer, {
      bookingId,
      reason: "release capacity",
      idempotencyKey: "capacity-release",
    });

    const promotionEvents = await current.dataSource
      .getRepository("ReserbaseOutboxRecord")
      .findBy({ jobId: WAITLIST_PROMOTION_JOB_ID });
    expect(promotionEvents).toHaveLength(1);
    expect(JSON.parse(promotionEvents[0]!.payload)).toMatchObject({
      releasedQuantity: 1,
      target: {
        kind: "FIXED_OCCURRENCE",
        occurrenceId: "occurrence-one",
      },
    });

    const runner = createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(
        current.dataSource,
      ),
      registry: createJobRegistry([createWaitlistPromotionJob({
        actorPrincipalId: "manager",
        dataSource: current.dataSource,
      })]),
    });
    const runInput = {
      batchSize: 10,
      attemptLimit: 8,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 10,
      leaseOwner: "waitlist-worker",
      jobId: WAITLIST_PROMOTION_JOB_ID,
    } as const;
    await expect(runner.runOnce(runInput)).resolves.toMatchObject({
      claimed: 1,
      succeeded: 1,
    });
    await expect(runner.runOnce(runInput)).resolves.toMatchObject({
      claimed: 0,
      succeeded: 0,
    });
    await expect(current.repository.findById(current.customer, "entry-1"))
      .resolves.toMatchObject({ state: "OFFERED" });
    await expect(current.dataSource.getRepository("ReserbaseBooking").count())
      .resolves.toBe(2);
  });

  test("queues one promotion when a fixed-occurrence party size releases capacity", async () => {
    const current = await fixture({ policies: ["FIFO_HOLD"] });
    await current.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-one",
    }, { capacity: 2 });
    const bookingService = createBookingService({ dataSource: current.dataSource });
    const created = await bookingService.createPublic(current.bookingCustomer, {
      serviceOfferingId: "offering-fixed",
      requestedTime: {
        kind: "FIXED_OCCURRENCE",
        occurrenceId: "occurrence-one",
      },
      partySize: 2,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "party-size-owner",
    });
    const bookingId = (created.payload as { bookingId: string }).bookingId;

    await bookingService.changePartySizePublic(current.customer, {
      bookingId,
      partySize: 1,
      resourceSelections: [],
      idempotencyKey: "party-size-release",
    });

    const events = await current.dataSource
      .getRepository("ReserbaseOutboxRecord")
      .findBy({ jobId: WAITLIST_PROMOTION_JOB_ID });
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload)).toMatchObject({
      releasedQuantity: 1,
      target: { occurrenceId: "occurrence-one" },
    });
  });

  test.each([
    "cancel", "reschedule", "reject", "cancel-buffered", "cancel-without-preference",
    "cancel-shared-resource", "cancel-fixed-shared-resource", "cancel-waiting-offering-buffer", "cancel-fixed-waiting-resource-buffer",
  ] as const)("promotes an overlapping on-demand waitlist target after %s", async (release) => {
    const current = await fixture({ policies: [] });
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(
      current.dataSource,
    );
    await tenancy.resources.insert(current.customer, {
      resourceId: "resource-on-demand",
      primaryScopeNodeId: "location",
      additionalScopeNodeIds: [],
      displayName: "On-demand resource",
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
    await tenancy.resources.insert(current.customer, {
      resourceId: "resource-alternate",
      primaryScopeNodeId: "location",
      additionalScopeNodeIds: [],
      displayName: "Alternate resource",
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(current.customer, {
      serviceOfferingId: "offering-on-demand",
      serviceId: "service-a",
      scopeNodeId: "location",
      displayName: "On-demand offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    const fixed = release === "cancel-fixed-shared-resource" || release === "cancel-fixed-waiting-resource-buffer";
    const bookingOffering = fixed ? "offering-fixed" : "offering-on-demand";
    const waitlistedOffering = fixed || release === "cancel-shared-resource" || release === "cancel-waiting-offering-buffer"
      ? "offering-shared-resource" : "offering-on-demand";
    if (waitlistedOffering === "offering-shared-resource") {
      await tenancy.serviceOfferings.insert(current.customer, {
        serviceOfferingId: waitlistedOffering, serviceId: "service-a", scopeNodeId: "location",
        displayName: "Second offering with shared resource", inventoryMode: "ON_DEMAND",
        ownership: { kind: "ORGANIZATION" }, visibility: "ORGANIZATION", priceDefinition: null, state: "ACTIVE",
      });
    }
    const schedules = typeormAdapter.createTypeOrmScheduleRepository(
      current.dataSource,
    );
    await schedules.replace(current.customer, core.createScheduleOwnerReference({
      kind: "OFFERING",
      ownerId: "offering-on-demand",
    }), schedule());
    if (waitlistedOffering === "offering-shared-resource") {
      await schedules.replace(current.customer, core.createScheduleOwnerReference({
        kind: "OFFERING", ownerId: waitlistedOffering,
      }), release === "cancel-waiting-offering-buffer"
        ? core.createSchedule({ ...schedule(), setupBufferMinutes: 15 })
        : schedule());
    }
    await schedules.replace(current.customer, core.createScheduleOwnerReference({
      kind: "RESOURCE",
      ownerId: "resource-on-demand",
    }), release === "cancel-buffered"
      ? core.createSchedule({ ...schedule(), cleanupBufferMinutes: 30 })
      : release === "cancel-fixed-waiting-resource-buffer"
        ? core.createSchedule({ ...schedule(), setupBufferMinutes: 15 })
        : schedule());
    await schedules.replace(current.customer, core.createScheduleOwnerReference({
      kind: "RESOURCE",
      ownerId: "resource-alternate",
    }), schedule());
    if (fixed) {
      await typeormAdapter.createTypeOrmPublicOccurrenceRepository(current.dataSource).update(
        core.createOrganizationOperationScope(current.manager), "occurrence-one", {
          serviceOfferingId: bookingOffering, scopeNodeId: "location", timeZone: "UTC",
          startInstant: "2027-07-20T11:00:00.000Z", endInstant: "2027-07-20T12:00:00.000Z",
          capacityState: "FINITE", capacity: 1,
        },
      );
    }
    await typeormAdapter.createTypeOrmResourceRequirementRepository(
      current.dataSource,
    ).replace(
      current.customer,
      core.createOfferingAssignmentPolicy({
        organizationId: "organization-a",
        serviceOfferingId: bookingOffering,
        assignmentPolicy: "ASSIGN_AT_HOLD",
      }),
      [core.createResourceRequirement({
        organizationId: "organization-a",
        resourceRequirementId: "on-demand-requirement",
        serviceOfferingId: bookingOffering,
        targetKind: "RESOURCE",
        targetId: "resource-on-demand",
        resourceCount: 1,
        capacityUnitsPerResource: 1,
        capacityUnitBasis: "PER_PARTICIPANT",
        customerSelectionAllowed: true,
        deferredPoolCapacity: null,
        eligibleResourceIds: [],
      })],
    );
    if (waitlistedOffering === "offering-shared-resource") {
      await typeormAdapter.createTypeOrmResourceRequirementRepository(current.dataSource).replace(
        current.customer,
        core.createOfferingAssignmentPolicy({
          organizationId: "organization-a", serviceOfferingId: waitlistedOffering, assignmentPolicy: "ASSIGN_AT_HOLD",
        }),
        [core.createResourceRequirement({
          organizationId: "organization-a", resourceRequirementId: "shared-requirement", serviceOfferingId: waitlistedOffering,
          targetKind: "RESOURCE", targetId: "resource-on-demand", resourceCount: 1, capacityUnitsPerResource: 1,
          capacityUnitBasis: "PER_PARTICIPANT", customerSelectionAllowed: true,
          deferredPoolCapacity: null, eligibleResourceIds: [],
        })],
      );
    }
    const touchesRelease = release === "cancel-buffered"
      || release === "cancel-waiting-offering-buffer" || release === "cancel-fixed-waiting-resource-buffer";
    const target = core.createOnDemandWaitlistTarget({
      kind: "ON_DEMAND",
      serviceOfferingId: waitlistedOffering,
      scopeNodeId: "location",
      startInstant: touchesRelease ? "2027-07-20T12:00:00.000Z" : "2027-07-20T11:30:00.000Z",
      endInstant: touchesRelease ? "2027-07-20T13:00:00.000Z" : "2027-07-20T12:30:00.000Z",
      timeZone: "UTC",
      resourcePreferences: release === "cancel-without-preference" ? [] : [{
        targetKind: "RESOURCE",
        targetId: "resource-on-demand",
      }, {
        targetKind: "RESOURCE",
        targetId: "resource-alternate",
      }],
    });
    await current.repository.insert(current.customer, core.createWaitlistEntry({
      organizationId: "organization-a",
      waitlistEntryId: "entry-on-demand",
      createdByPrincipalId: "customer",
      target,
      quantity: 1,
      promotionPolicy: "FIFO_HOLD",
      state: "WAITING",
      eligibility: { status: "ELIGIBLE" },
      offerExpiresAt: null,
      promotionClaim: null,
      createdAt: "2026-07-29T00:00:00.000Z",
      updatedAt: "2026-07-29T00:00:00.000Z",
    }));
    await current.repository.insert(current.customer, core.createWaitlistEntry({
      organizationId: "organization-a",
      waitlistEntryId: "entry-oversized",
      createdByPrincipalId: "customer",
      target,
      quantity: 2,
      promotionPolicy: "FIFO_HOLD",
      state: "WAITING",
      eligibility: { status: "ELIGIBLE" },
      offerExpiresAt: null,
      promotionClaim: null,
      createdAt: "2026-07-28T00:00:00.000Z",
      updatedAt: "2026-07-28T00:00:00.000Z",
    }));
    const bookingService = createBookingService({ dataSource: current.dataSource });
    if (release === "reject") {
      await tenancy.policyAssignments.put(current.customer, {
        owner: { organizationId: "organization-a", kind: "OFFERING", ownerId: "offering-on-demand" },
        policyKey: "approval",
        value: { state: "VALUE", value: { required: true, requirementId: "approval", rule: "MANAGER" } },
      });
    }
    const created = await bookingService.createPublic(current.bookingCustomer, {
      serviceOfferingId: bookingOffering,
      requestedTime: fixed ? { kind: "FIXED_OCCURRENCE", occurrenceId: "occurrence-one" } : {
        kind: "ON_DEMAND",
        startInstant: "2027-07-20T11:00:00.000Z",
        endInstant: "2027-07-20T12:00:00.000Z",
        timeZone: target.timeZone,
      },
      partySize: 1,
      participantIds: [],
      resourceSelections: [{
        requirementId: "on-demand-requirement",
        targetKind: "RESOURCE",
        targetId: "resource-on-demand",
      }],
      idempotencyKey: "on-demand-owner",
    });
    const bookingId = (created.payload as { bookingId: string }).bookingId;
    if (release === "reschedule") {
      await bookingService.reschedulePublic(current.customer, {
        bookingId,
        requestedTime: {
          kind: "ON_DEMAND",
          startInstant: "2027-07-20T13:00:00.000Z",
          endInstant: "2027-07-20T14:00:00.000Z",
          timeZone: "UTC",
        },
        resourceSelections: [],
        idempotencyKey: "on-demand-release",
      });
    } else if (release === "reject") {
      await bookingService.rejectPublic(current.manager, { bookingId, reason: null, idempotencyKey: "on-demand-release" });
    } else {
      const cancel = {
        bookingId,
        reason: "release on-demand resource",
        idempotencyKey: "on-demand-release",
      };
      const cancelled = await bookingService.cancelPublic(current.customer, cancel);
      if (fixed) {
        await expect(bookingService.cancelPublic(current.customer, cancel)).resolves.toEqual(cancelled);
        await expect(current.dataSource.getRepository("ReserbaseOutboxRecord").countBy({ jobId: WAITLIST_PROMOTION_JOB_ID }))
          .resolves.toBe(2);
      }
    }

    const runner = createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(
        current.dataSource,
      ),
      registry: createJobRegistry([createWaitlistPromotionJob({
        actorPrincipalId: "manager",
        dataSource: current.dataSource,
      })]),
    });
    await expect(runner.runOnce({
      batchSize: 10,
      attemptLimit: 8,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 10,
      leaseOwner: "on-demand-worker",
      jobId: WAITLIST_PROMOTION_JOB_ID,
    })).resolves.toMatchObject({ succeeded: fixed ? 2 : 1 });
    await expect(current.repository.findById(
      current.customer,
      "entry-on-demand",
    )).resolves.toMatchObject({ state: "OFFERED" });
    await expect(current.repository.findById(current.customer, "entry-oversized"))
      .resolves.toMatchObject({
        state: "WAITING",
        eligibility: { status: "INELIGIBLE", reason: "INVENTORY_CAPACITY_CONFLICT" },
      });
  });

  test("serializes competing cancellations and promotions without overbooking", async () => {
    const current = await fixture({ policies: ["FIFO_HOLD", "FIFO_HOLD"] });
    await current.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-one",
    }, { capacity: 2 });
    const bookingService = createBookingService({ dataSource: current.dataSource });
    const bookings = await Promise.all(["a", "b"].map(async (suffix) => {
      const created = await bookingService.createPublic(current.bookingCustomer, {
        serviceOfferingId: "offering-fixed",
        requestedTime: {
          kind: "FIXED_OCCURRENCE",
          occurrenceId: "occurrence-one",
        },
        partySize: 1,
        participantIds: [],
        resourceSelections: [],
        idempotencyKey: `contention-owner-${suffix}`,
      });
      return (created.payload as { bookingId: string }).bookingId;
    }));

    await Promise.all(bookings.map((bookingId, index) => (
      bookingService.cancelPublic(current.customer, {
        bookingId,
        reason: "contention release",
        idempotencyKey: `contention-release-${index}`,
      })
    )));
    await expect(current.dataSource.getRepository("ReserbaseOutboxRecord")
      .countBy({ jobId: WAITLIST_PROMOTION_JOB_ID })).resolves.toBe(2);

    const runner = createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(
        current.dataSource,
      ),
      registry: createJobRegistry([createWaitlistPromotionJob({
        actorPrincipalId: "manager",
        dataSource: current.dataSource,
      })]),
    });
    await expect(runner.runOnce({
      batchSize: 10,
      attemptLimit: 8,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 10,
      leaseOwner: "contention-worker",
      jobId: WAITLIST_PROMOTION_JOB_ID,
    })).resolves.toMatchObject({ claimed: 2, succeeded: 2 });
    await expect(current.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({
        organizationId: "organization-a",
        occurrenceId: "occurrence-one",
      })).resolves.toMatchObject({ capacity: 2, reservedQuantity: 2 });
    await expect(Promise.all(["entry-1", "entry-2"].map((entryId) => (
      current.repository.findById(current.customer, entryId)
    )))).resolves.toMatchObject([{ state: "OFFERED" }, { state: "OFFERED" }]);
  });

  test("expires a promotion offer and queues the next eligible entry", async () => {
    const current = await fixture({ policies: ["FIFO_HOLD", "FIFO_HOLD"] });
    await current.service.promote(current.manager, {
      target: current.target,
      idempotencyKey: "expiring-promotion",
    });
    const promotedBooking = await current.dataSource
      .getRepository("ReserbaseBooking")
      .findOneByOrFail({ organizationId: "organization-a" });
    await current.dataSource.getRepository("ReserbaseBooking").update({
      organizationId: "organization-a",
      bookingId: promotedBooking.bookingId,
    }, {
      createdAt: new Date("2026-07-27T00:00:00.000Z"),
      updatedAt: new Date("2026-07-27T00:00:00.000Z"),
      holdExpiresAt: new Date("2026-07-28T00:00:00.000Z"),
    });
    await current.dataSource.getRepository("ReserbaseWaitlistEntry").update({
      organizationId: "organization-a",
      waitlistEntryId: "entry-1",
    }, {
      createdAt: new Date("2026-07-27T00:00:00.000Z"),
      updatedAt: new Date("2026-07-27T00:00:00.000Z"),
      offerExpiresAt: new Date("2026-07-28T00:00:00.000Z"),
    });

    await typeormAdapter.createTypeOrmMaintenanceJobRepository(
      current.dataSource,
      { actorPrincipalId: "manager" },
    ).expireBookingHolds({ batchSize: 10 });

    await expect(current.repository.findById(current.customer, "entry-1"))
      .resolves.toMatchObject({ state: "EXPIRED", offerExpiresAt: null });
    await expect(current.dataSource.getRepository("ReserbaseOutboxRecord")
      .countBy({ jobId: WAITLIST_PROMOTION_JOB_ID })).resolves.toBe(1);
  });

  test.each(["manual", "job"] as const)("reclaims an expired fixed hold before %s promotion", async (path) => {
    const current = await fixture({
      policies: ["FIFO_HOLD", path === "manual" ? "MANUAL" : "AUTO_CONFIRM"],
    });
    const previous = await current.service.promote(current.manager, {
      target: current.target, idempotencyKey: "initial-hold",
    });
    expect(previous.payload).toMatchObject({ state: "OFFERED" });
    const bookingId = (previous.payload as { bookingId: string }).bookingId;
    const organizationId = current.manager.organizationId;
    const bookings = current.dataSource.getRepository("ReserbaseBooking");
    const entries = current.dataSource.getRepository("ReserbaseWaitlistEntry");
    const outbox = current.dataSource.getRepository("ReserbaseOutboxRecord");
    const dbNow = await typeormAdapter.readDatabaseTime(current.dataSource.manager);
    const createdAt = new Date(dbNow.getTime() - 3_600_000);
    const expiresAt = new Date(dbNow.getTime() - 60_000);
    await bookings.update({ organizationId, bookingId }, {
      createdAt, updatedAt: createdAt, holdExpiresAt: expiresAt,
    });
    await entries.update({ organizationId, waitlistEntryId: "entry-1" }, {
      createdAt, updatedAt: createdAt, offerExpiresAt: expiresAt,
    });

    if (path === "manual") {
      const input = { waitlistEntryId: "entry-2", idempotencyKey: "manual-after-expiry" };
      const promoted = await current.service.promote(current.manager, input);
      expect(promoted.payload).toMatchObject({ state: "PROMOTED", waitlistEntryId: "entry-2" });
      await expect(current.service.promote(current.manager, input)).resolves.toEqual(promoted);
    } else {
      await current.dataSource.transaction((manager) => appendWaitlistPromotionTargetRequest(
        current.dataSource, manager, {
          aggregateId: bookingId, organizationId, releasedQuantity: 1,
          sourceEventId: "older-capacity-release", target: current.target,
        },
      ));
      const runner = createJobRunner({
        outboxStore: typeormAdapter.createTypeOrmOutboxRepository(current.dataSource),
        registry: createJobRegistry([createWaitlistPromotionJob({
          actorPrincipalId: "manager", dataSource: current.dataSource,
        })]),
      });
      const runInput = {
        batchSize: 10, attemptLimit: 8, deadlineMilliseconds: 5_000,
        leaseDurationSeconds: 10, leaseOwner: "waitlist-worker", jobId: WAITLIST_PROMOTION_JOB_ID,
      } as const;
      await expect(runner.runOnce(runInput)).resolves.toMatchObject({ claimed: 1, succeeded: 1 });
      await expect(current.repository.findById(current.customer, "entry-2"))
        .resolves.toMatchObject({ state: "PROMOTED" });
      await expect(runner.runOnce(runInput)).resolves.toMatchObject({ claimed: 1, succeeded: 1 });
      await expect(runner.runOnce(runInput)).resolves.toMatchObject({ claimed: 0 });
    }

    await typeormAdapter.createTypeOrmMaintenanceJobRepository(
      current.dataSource, { actorPrincipalId: "manager" },
    ).expireBookingHolds({ batchSize: 10 });
    await expect(current.repository.findById(current.customer, "entry-1"))
      .resolves.toMatchObject({ state: "EXPIRED" });
    await expect(bookings.findOneByOrFail({ organizationId, bookingId }))
      .resolves.toMatchObject({ status: "EXPIRED" });
    await expect(bookings.countBy({ organizationId })).resolves.toBe(2);
    await expect(current.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ organizationId, occurrenceId: "occurrence-one" }))
      .resolves.toMatchObject({ reservedQuantity: 1 });
    await expect(outbox.countBy({ eventType: "booking.hold.expired", aggregateId: bookingId })).resolves.toBe(1);
    await expect(outbox.countBy({ eventType: "waitlist.promoted" })).resolves.toBe(1);
    await expect(current.dataSource.getRepository("ReserbaseAuditEntry")
      .countBy({ action: "booking.hold.expired" })).resolves.toBe(1);
  });

  test("continues fixed-occurrence promotion until released capacity is filled", async () => {
    const current = await fixture({
      policies: ["FIFO_HOLD", "FIFO_HOLD", "FIFO_HOLD"],
    });
    await current.dataSource.getRepository("ReserbaseOccurrence").update({
      organizationId: "organization-a",
      occurrenceId: "occurrence-one",
    }, { capacity: 3 });
    const bookingService = createBookingService({ dataSource: current.dataSource });
    const created = await bookingService.createPublic(current.bookingCustomer, {
      serviceOfferingId: "offering-fixed",
      requestedTime: {
        kind: "FIXED_OCCURRENCE",
        occurrenceId: "occurrence-one",
      },
      partySize: 3,
      participantIds: [],
      resourceSelections: [],
      idempotencyKey: "multi-capacity-owner",
    });
    await bookingService.cancelPublic(current.customer, {
      bookingId: (created.payload as { bookingId: string }).bookingId,
      reason: "release three places",
      idempotencyKey: "multi-capacity-release",
    });
    const runner = createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(
        current.dataSource,
      ),
      registry: createJobRegistry([createWaitlistPromotionJob({
        actorPrincipalId: "manager",
        dataSource: current.dataSource,
      })]),
    });
    const runInput = {
      batchSize: 10,
      attemptLimit: 8,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 10,
      leaseOwner: "multi-capacity-worker",
      jobId: WAITLIST_PROMOTION_JOB_ID,
    } as const;
    for (let index = 0; index < 3; index += 1) {
      await expect(runner.runOnce(runInput)).resolves.toMatchObject({
        claimed: 1,
        succeeded: 1,
      });
    }
    await expect(current.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-one" }))
      .resolves.toMatchObject({ capacity: 3, reservedQuantity: 3 });
    await expect(Promise.all([1, 2, 3].map((index) => (
      current.repository.findById(current.customer, `entry-${index}`)
    )))).resolves.toMatchObject([
      { state: "OFFERED" },
      { state: "OFFERED" },
      { state: "OFFERED" },
    ]);
  });

  test("offers the oldest FIFO entry for the 15-minute promotion hold", async () => {
    const current = await fixture({ policies: ["FIFO_HOLD", "FIFO_HOLD"] });
    const promoted = await current.service.promote(current.manager, {
      target: current.target,
      idempotencyKey: "promotion-fifo",
    });
    expect(promoted).toMatchObject({
      category: "ACCEPTED",
      payload: {
        waitlistEntryId: "entry-1",
        bookingId: expect.any(String),
        state: "OFFERED",
      },
    });
    const booking = await current.dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ organizationId: "organization-a" });
    expect(booking.status).toBe("HOLD");
    expect(booking.holdExpiresAt!.getTime() - booking.createdAt.getTime())
      .toBe(15 * 60_000);
    await expect(current.repository.findById(current.customer, "entry-1"))
      .resolves.toMatchObject({ state: "OFFERED" });
    await expect(current.service.promote(current.manager, {
      target: current.target,
      idempotencyKey: "promotion-fifo",
    })).resolves.toEqual(promoted);
    await expect(current.dataSource.getRepository("ReserbaseBooking").count())
      .resolves.toBe(1);
  });

  test("delivers and retries a FIFO offer notice for the persisted booking owner", async () => {
    const { customer, dataSource, manager, repository: waitlist, service, target } = await fixture();
    const nextCustomer = context("next-customer");
    await dataSource.getRepository("ReserbasePrincipal").insert({ principalId: "next-customer", kind: "principal" });
    await typeormAdapter.createTypeOrmTenancyRepositories(dataSource).memberships.insert(manager, {
      membershipId: "next-customer-membership",
      principalId: "next-customer",
      roles: ["CUSTOMER"],
      assignedScopeNodeIds: [],
      permissionIds: ["reserbase.booking.create"],
      state: "ACTIVE",
    });
    const firstEntry = (await waitlist.findById(customer, "entry-1"))!;
    await waitlist.insert(nextCustomer, core.createWaitlistEntry({
      ...firstEntry,
      waitlistEntryId: "entry-2",
      createdByPrincipalId: "next-customer",
      createdAt: "2026-07-29T00:00:01.000Z",
      updatedAt: "2026-07-29T00:00:01.000Z",
    }));
    const promoted = await service.promote(manager, { target, idempotencyKey: "offer-email" });
    const { bookingId } = promoted.payload as { bookingId: string };
    await expect(waitlist.findById(nextCustomer, "entry-2")).resolves.toMatchObject({ state: "WAITING" });
    const outbox = dataSource.getRepository("ReserbaseOutboxRecord");
    const { eventId } = await outbox.findOneByOrFail({ eventType: "waitlist.offered", aggregateId: bookingId });
    const addresses = new Map([
      ["organization-a:customer", "customer@example.test"],
      ["organization-a:next-customer", "next-customer@example.test"],
      ["organization-a:manager", "manager@example.test"],
      ["organization-b:customer", "other-organization@example.test"],
    ]);
    const repository = typeormAdapter.createTypeOrmNotificationRepository(dataSource);
    const messages: notifications.SmtpMessage[] = [];
    const audienceCalls: core.NotificationAudienceEvent[] = [];
    const handler = notifications.createNotificationHandler({
      audienceResolver: {
        async resolve(event) {
          audienceCalls.push(event);
          const { organizationId, aggregateId } = event;
          const booking = await dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
            organizationId, bookingId: aggregateId, status: "HOLD",
          });
          const principalId = booking.createdByPrincipalId as string;
          const address = addresses.get(`${organizationId}:${principalId}`);
          return core.createNotificationAudiencePlan({
            eventId: event.eventId,
            organizationId,
            recipients: address === undefined ? [] : [{
              organizationId, stableRecipientId: principalId, address, values: {},
            }],
          });
        },
      },
      templateStore: repository,
      deliveryStore: repository,
      transport: {
        async send(message) {
          messages.push(message);
          if (messages.length === 1) throw new notifications.SmtpTransportError("SMTP_CONNECTION_FAILED");
          return { accepted: true };
        },
      },
    });
    const runner = createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
      registry: createJobRegistry([createBookingDomainDeliveryHandler({
        effects: [createSmtpNotificationDeliveryEffect(handler)],
      })]),
    });
    const run = () => runner.runOnce({
      jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID, batchSize: 1, attemptLimit: 8,
      deadlineMilliseconds: 5_000, leaseDurationSeconds: 30, leaseOwner: "waitlist-notification-worker",
    });

    await expect(run()).resolves.toMatchObject({ claimed: 1, retried: 1 });
    await outbox.update({ eventId }, { availableAt: new Date(0) });
    await expect(run()).resolves.toMatchObject({ claimed: 1, succeeded: 1 });
    expect(audienceCalls).toEqual([{
      eventId, eventType: "waitlist.offered", aggregateType: "booking", aggregateId: bookingId,
      organizationId: manager.organizationId, occurredAt: expect.any(String),
    }]);
    const identity = notifications.createNotificationDeliveryIdentity({ eventId, channel: "SMTP", stableRecipientId: "customer" });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      ...identity, to: "customer@example.test", text: expect.stringContaining(`booking ${bookingId}`),
    });
    expect(messages[0]!.text).toContain("Accept the waitlist offer");
    expect(messages[1]).toEqual(messages[0]);
    await expect(dataSource.getRepository("ReserbaseNotificationDelivery").findOneByOrFail({ eventId }))
      .resolves.toMatchObject({ ...identity, state: "DELIVERED", attemptCount: 2 });
  });

  test.each(["free", "unpaid", "paid"] as const)("accepts and replays a %s FIFO offer", async (payment) => {
    const current = await fixture({ paymentRequired: payment !== "free" });
    const offered = await current.service.promote(current.manager, {
      target: current.target,
      idempotencyKey: "offer-to-accept",
    });
    if (payment === "paid") {
      const { bookingId } = offered.payload as { bookingId: string };
      await typeormAdapter.runTypeOrmBookingTransitionTransaction(current.dataSource, async (manager) => {
        const bookings = typeormAdapter.createTypeOrmBookingTransitionRepository(current.dataSource, manager);
        const booking = await bookings.findById(current.customer, bookingId);
        const satisfiedInstant = (await typeormAdapter.readDatabaseTime(manager)).toISOString();
        const paid = await bookings.apply(current.customer, core.satisfyBookingRequirement(booking!, {
          requirementId: "payment",
          satisfiedInstant,
        }));
        expect(paid.status).toBe("HOLD");
      });
    }
    const input = { waitlistEntryId: "entry-1", idempotencyKey: "accept-fifo" };
    const accepted = await current.service.accept(current.customer, input);
    expect(accepted).toMatchObject({
      category: "VALUE",
      payload: { bookingStatus: payment === "unpaid" ? "PENDING" : "CONFIRMED", state: "PROMOTED" },
    });
    await expect(current.service.accept(current.customer, input)).resolves.toEqual(accepted);
    await expect(current.repository.findById(current.customer, "entry-1"))
      .resolves.toMatchObject({ state: "PROMOTED", offerExpiresAt: null });
    await expect(current.dataSource.getRepository("ReserbaseOccurrence").findOneByOrFail({
      organizationId: "organization-a",
      occurrenceId: "occurrence-one",
    })).resolves.toMatchObject({ reservedQuantity: 1 });
  });

  test("keeps confirmation of a held waitlist offer on the waitlist acceptance operation", async () => {
    const current = await fixture();
    const offered = await current.service.promote(current.manager, { target: current.target, idempotencyKey: "offer-not-ordinary" });
    const { bookingId } = offered.payload as { bookingId: string };
    const actor = core.requireOrganizationContext({
      ...current.customer, permissions: [{ permissionId: "reserbase.booking.create" }],
      locale: "en", timeZone: "UTC",
    });
    await expect(createBookingService({ dataSource: current.dataSource }).confirmHoldPublic(actor, {
      bookingId, idempotencyKey: "confirm-not-ordinary",
    })).rejects.toMatchObject({ code: "BOOKING_HOLD_CONFIRMATION_CONFLICT" });
    await expect(current.service.accept(current.customer, { waitlistEntryId: "entry-1", idempotencyKey: "accept-after-conflict" }))
      .resolves.toMatchObject({ payload: { bookingStatus: "CONFIRMED", state: "PROMOTED" } });
  });

  test.each(["leave", "cancel"] as const)("closes the held booking and offer together on %s", async (operation) => {
    const current = await fixture();
    const offered = await current.service.promote(current.manager, {
      target: current.target, idempotencyKey: "offer-to-close",
    });
    const { bookingId } = offered.payload as { bookingId: string };
    if (operation === "leave") {
      const entry = (await current.repository.findById(current.customer, "entry-1"))!;
      const removedAt = (await typeormAdapter.readDatabaseTime(current.dataSource.manager)).toISOString();
      await current.repository.compareAndSetRemoved(current.customer, core.createWaitlistLeaveCompareAndSetInput({
        expectedState: "OFFERED", expectedUpdatedAt: entry.updatedAt,
        removedEntry: core.leaveWaitlistEntry(entry, { removedAt }),
      }));
    } else {
      await createBookingService({ dataSource: current.dataSource }).cancelPublic(current.customer, {
        bookingId, idempotencyKey: "cancel-unaccepted-offer", reason: null,
      });
    }
    await expect(current.repository.findById(current.customer, "entry-1")).resolves.toMatchObject({
      state: "REMOVED", offerExpiresAt: null,
    });
    await expect(current.dataSource.getRepository("ReserbaseBooking").findOneByOrFail({ bookingId }))
      .resolves.toMatchObject({ status: "CANCELLED" });
    await expect(current.dataSource.getRepository("ReserbaseOccurrence").findOneByOrFail({ occurrenceId: "occurrence-one" }))
      .resolves.toMatchObject({ reservedQuantity: 0 });
    await expect(current.dataSource.getRepository("ReserbaseOutboxRecord").countBy({ jobId: WAITLIST_PROMOTION_JOB_ID }))
      .resolves.toBe(1);
  });

  test("rejects an expired offer and hides an offer from a different principal", async () => {
    const current = await fixture();
    await current.service.promote(current.manager, {
      target: current.target,
      idempotencyKey: "offer-that-expires",
    });
    await expect(current.service.accept(current.manager, {
      waitlistEntryId: "entry-1",
      idempotencyKey: "foreign-offer",
    })).rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    const now = await typeormAdapter.readDatabaseTime(current.dataSource.manager);
    const expiredAt = new Date(now.getTime() - 60_000);
    await current.dataSource.getRepository("ReserbaseWaitlistEntry").update({
      organizationId: "organization-a",
      waitlistEntryId: "entry-1",
    }, { offerExpiresAt: expiredAt, updatedAt: new Date(now.getTime() - 120_000) });
    await current.dataSource.getRepository("ReserbaseBooking").update({
      organizationId: "organization-a",
    }, {
      createdAt: new Date(now.getTime() - 120_000),
      holdExpiresAt: expiredAt,
    });
    await expect(current.service.accept(current.customer, {
      waitlistEntryId: "entry-1",
      idempotencyKey: "expired-offer",
    })).rejects.toMatchObject({ code: "WAITLIST_PROMOTION_CONFLICT" });
  });

  test("observes committed waitlist outcomes once across idempotent replays", async () => {
    const current = await fixture({ policies: ["FIFO_HOLD"] });
    const observations: unknown[] = [];
    const command = { target: current.target, idempotencyKey: "observed-promotion" };
    await withDiagnosticMetrics((metric) => {
      observations.push(metric);
    }, async () => {
      const promoted = await current.service.promote(current.manager, command);
      expect(promoted).toMatchObject({ payload: { state: "OFFERED" } });
      await expect(current.service.promote(current.manager, command))
        .resolves.toEqual(promoted);
      await expect(current.service.promote(current.manager, {
        ...command,
        idempotencyKey: "no-candidate-after-hold",
      })).resolves.toMatchObject({ payload: { state: "NO_CANDIDATE" } });
    });
    expect(observations.filter((metric) => (
      (metric as { name: string }).name === "waitlist.promotion_outcome"
    ))).toEqual([
      { name: "waitlist.promotion_outcome", value: 1, unit: "count", attributes: { outcome: "OFFERED" } },
      { name: "waitlist.promotion_outcome", value: 1, unit: "count", attributes: { outcome: "NO_CANDIDATE" } },
    ]);
  });

  test("auto-confirms only when approval and payment do not block it", async () => {
    const unblocked = await fixture({ policies: ["AUTO_CONFIRM"] });
    await expect(unblocked.service.promote(unblocked.manager, {
      target: unblocked.target,
      idempotencyKey: "promotion-auto",
    })).resolves.toMatchObject({
      payload: { state: "PROMOTED", bookingStatus: "CONFIRMED" },
    });

    const blocked = await fixture({
      paymentRequired: true,
      policies: ["AUTO_CONFIRM"],
    });
    await expect(blocked.service.promote(blocked.manager, {
      target: blocked.target,
      idempotencyKey: "promotion-payment",
    })).resolves.toMatchObject({
      payload: { state: "OFFERED", bookingStatus: "HOLD" },
    });
    await expect(blocked.dataSource.getRepository("ReserbaseOutboxRecord")
      .countBy({ jobId: "delivery.payment-provider" })).resolves.toBe(0);
  });

  test("requires explicit selection for MANUAL and uses the same service", async () => {
    const current = await fixture({ policies: ["MANUAL"] });
    await expect(current.service.promote(current.manager, {
      target: current.target,
      idempotencyKey: "promotion-manual-automatic",
    })).resolves.toMatchObject({ payload: { state: "NO_CANDIDATE" } });
    await expect(current.service.promote(current.manager, {
      waitlistEntryId: "entry-1",
      idempotencyKey: "promotion-manual-selected",
    })).resolves.toMatchObject({
      payload: { waitlistEntryId: "entry-1", state: "PROMOTED" },
    });
  });

  test("skips an oversized FIFO head without overbooking the occurrence", async () => {
    const current = await fixture({ policies: ["FIFO_HOLD", "FIFO_HOLD"] });
    await current.dataSource.getRepository("ReserbaseWaitlistEntry").update({
      organizationId: "organization-a",
      waitlistEntryId: "entry-1",
    }, { quantity: 2 });
    await expect(current.service.promote(current.manager, {
      target: current.target,
      idempotencyKey: "promotion-fitting",
    })).resolves.toMatchObject({
      payload: { waitlistEntryId: "entry-2" },
    });
    await expect(current.dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: "occurrence-one" }))
      .resolves.toMatchObject({ capacity: 1, reservedQuantity: 1 });
    await expect(current.repository.findById(current.customer, "entry-1"))
      .resolves.toMatchObject({
        eligibility: {
          status: "INELIGIBLE",
          reason: "PARTY_SIZE_EXCEEDS_AVAILABLE_CAPACITY",
        },
      });
  });

  test("skips a participant who lost booking permission after admission", async () => {
    const current = await fixture();
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(current.dataSource);
    await current.dataSource.getRepository("ReserbasePrincipal").insert({ principalId: "next", kind: "principal" });
    await tenancy.memberships.insert(current.manager, {
      membershipId: "next-membership", principalId: "next", roles: ["CUSTOMER"],
      assignedScopeNodeIds: [], permissionIds: ["reserbase.booking.create"], state: "ACTIVE",
    });
    await current.repository.insert(context("next"), core.createWaitlistEntry({
      organizationId: "organization-a", waitlistEntryId: "entry-next", createdByPrincipalId: "next",
      target: current.target, quantity: 1, promotionPolicy: "FIFO_HOLD", state: "WAITING",
      eligibility: { status: "ELIGIBLE" }, offerExpiresAt: null, promotionClaim: null,
      createdAt: "2026-07-30T00:00:00.000Z", updatedAt: "2026-07-30T00:00:00.000Z",
    }));
    await current.dataSource.getRepository("ReserbaseMembership").update({
      organizationId: "organization-a", membershipId: "customer-membership",
    }, { permissionIds: [] });
    await expect(current.service.promote(current.manager, {
      target: current.target, idempotencyKey: "promotion-after-permission-change",
    })).resolves.toMatchObject({ payload: { waitlistEntryId: "entry-next" } });
    await expect(current.repository.findById(current.customer, "entry-1")).resolves.toMatchObject({
      eligibility: { status: "INELIGIBLE", reason: "WAITLIST_PARTICIPANT_INELIGIBLE" },
    });
  });
});
