import { setTimeout as sleep } from "node:timers/promises";

import * as core from "@reserbase/core";
import {
  createDatabaseFixture,
  type DatabaseFixture,
} from "@reserbase/testing";
import * as typeormAdapter from "@reserbase/typeorm";
import type { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createBookingService,
  createWaitlistPromotionService,
} from "../src/index.js";

type Variant = "postgres" | "mysql-database" | "mysql-prefix";

const variant = process.env.RESERBASE_STAGE5_WAITLIST_VARIANT as Variant | undefined;
if (
  variant !== undefined
  && variant !== "postgres"
  && variant !== "mysql-database"
  && variant !== "mysql-prefix"
) {
  throw new TypeError(
    "RESERBASE_STAGE5_WAITLIST_VARIANT must select a live Stage 5 database tier.",
  );
}

const liveDescribe = variant === undefined ? describe.skip : describe;

function namespace(fixture: DatabaseFixture) {
  if (variant === "postgres") {
    return typeormAdapter.createDatabaseNamespace({
      dialect: "postgres",
      schema: "stage_five_waitlist",
    });
  }
  if (variant === "mysql-database") {
    return typeormAdapter.createDatabaseNamespace({
      dialect: "mysql",
      database: fixture.namespaceDatabaseName,
    });
  }
  return typeormAdapter.createDatabaseNamespace({
    dialect: "mysql",
    tablePrefix: "s5wl_",
  });
}

function context(principalId: string) {
  return core.requireOrganizationContext({
    principal: { kind: "principal", principalId },
    organizationId: "organization-waitlist",
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `waitlist-dialect-${principalId}`,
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

function booking(bookingId: string): core.BookingStartInput {
  return {
    organizationId: "organization-waitlist",
    bookingId,
    serviceOfferingId: "offering-waitlist",
    scopeNodeId: "location",
    createdByPrincipalId: "customer",
    occurrenceId: "occurrence-waitlist",
    bookingSeriesId: null,
    recurrenceId: null,
    startInstant: "2027-07-20T09:00:00.000Z",
    endInstant: "2027-07-20T10:00:00.000Z",
    timeZone: "UTC",
    partySize: 1,
    participantIds: ["customer"],
    policySnapshot: core.createBookingLifecyclePolicySnapshot({
      approvalRequirementId: null,
      paymentRequirementId: null,
      paymentTiming: null,
      assignmentRequirementIds: [],
      cancellationCutoffMinutes: null,
      reschedulingCutoffMinutes: null,
    }),
    priceSnapshot: null,
    unmetRequirements: [],
    holdExpiresInstant: null,
    externalIdentifiers: {},
    metadata: {},
    createdInstant: "2026-07-29T00:00:00.000Z",
    allocations: [],
  };
}

async function expectExpiryAfterOfferLockWait(
  source: DataSource,
  contender: DataSource,
  customer: core.TrustedOrganizationContext,
) {
  const { organizationId } = customer;
  const waitlistEntryId = "entry-2";
  const bookingId = typeormAdapter.waitlistOfferBookingId(organizationId, waitlistEntryId);
  const bookings = source.getRepository("ReserbaseBooking");
  const entries = source.getRepository("ReserbaseWaitlistEntry");
  const expiry = new Date((await typeormAdapter.readDatabaseTime(source.manager, { wallClock: true })).getTime() + 3_000);
  await bookings.update({ organizationId, bookingId }, { holdExpiresAt: expiry });
  await entries.update({ organizationId, waitlistEntryId }, { offerExpiresAt: expiry });
  const accept = createWaitlistPromotionService({ dataSource: contender }).accept;
  const input = { waitlistEntryId, idempotencyKey: "accept-during-expiry" };
  const blocker = source.createQueryRunner();
  let pending: ReturnType<typeof accept> | undefined;
  try {
    await blocker.startTransaction();
    await blocker.manager.getRepository("ReserbaseWaitlistEntry").findOneOrFail({
      where: { organizationId, waitlistEntryId }, lock: { mode: "pessimistic_write" },
    });
    const [backend] = await blocker.query("SELECT pg_backend_pid() AS pid") as [{ pid: number }];
    pending = accept(customer, input);
    void pending.catch(() => undefined);

    // Observe the blocked acceptance transaction while the offer remains live.
    const deadline = performance.now() + 2_000;
    let waiting = false;
    while (!waiting && performance.now() < deadline) {
      const [observation] = await source.query(
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND xact_start < $2 AND clock_timestamp() < $2 AND query LIKE '%waitlist_entry%') AS waiting",
        [backend.pid, expiry],
      ) as [{ waiting: boolean }];
      waiting = observation.waiting;
      if (!waiting) await sleep(20);
    }
    expect(waiting).toBe(true);
    // Keep the lock until PostgreSQL has crossed the same expiry used by acceptance.
    await blocker.query("SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM ($1::timestamptz - clock_timestamp()))))", [expiry]);
  } finally {
    if (blocker.isTransactionActive) await blocker.rollbackTransaction();
    await blocker.release();
    await pending?.catch(() => undefined);
  }
  await expect(pending).rejects.toMatchObject({ code: "WAITLIST_PROMOTION_CONFLICT" });
  await expect(accept(customer, input)).rejects.toMatchObject({ code: "WAITLIST_PROMOTION_CONFLICT" });
  await expect(bookings.findOneByOrFail({ organizationId, bookingId }))
    .resolves.toMatchObject({ status: "HOLD", holdExpiresAt: expiry });
  await expect(entries.findOneByOrFail({ organizationId, waitlistEntryId }))
    .resolves.toMatchObject({ state: "OFFERED", offerExpiresAt: expiry });
  const outbox = source.getRepository("ReserbaseOutboxRecord");
  await expect(outbox.countBy({ eventType: "waitlist.promoted", aggregateId: bookingId })).resolves.toBe(0);

  await typeormAdapter.createTypeOrmMaintenanceJobRepository(source, { actorPrincipalId: "manager" })
    .expireBookingHolds({ batchSize: 10 });
  await expect(bookings.findOneByOrFail({ organizationId, bookingId })).resolves.toMatchObject({ status: "EXPIRED" });
  await expect(entries.findOneByOrFail({ organizationId, waitlistEntryId })).resolves.toMatchObject({ state: "EXPIRED" });
  await expect(source.getRepository("ReserbaseOccurrence").findOneByOrFail({
    organizationId, occurrenceId: "occurrence-waitlist",
  })).resolves.toMatchObject({ reservedQuantity: 1 });
}

liveDescribe("waitlist promotion live database contention", () => {
  test(`preserves FIFO capacity on ${variant ?? "disabled"}`, async () => {
    const fixture = await createDatabaseFixture(
      variant === "postgres" ? "postgres" : "mysql",
    );
    let first: DataSource | undefined;
    let second: DataSource | undefined;
    try {
      const configuration = typeormAdapter
        .createReserbaseDataSourceConfiguration(namespace(fixture));
      first = fixture.createDataSource(configuration);
      second = fixture.createDataSource(configuration);
      await first.initialize();
      await first.runMigrations();
      await second.initialize();
      const customer = context("customer");
      const manager = context("manager");
      const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(first);
      await tenancy.systemOrganizations.insert({
        organizationId: "organization-waitlist",
        displayName: "Waitlist organization",
        state: "ACTIVE",
      });
      await first.getRepository("ReserbasePrincipal").insert([
        { principalId: "customer", kind: "principal" },
        { principalId: "manager", kind: "principal" },
      ]);
      await tenancy.memberships.insert(manager, {
        membershipId: "waitlist-customer-membership", principalId: "customer", roles: ["CUSTOMER"],
        assignedScopeNodeIds: [], permissionIds: ["reserbase.booking.create"], state: "ACTIVE",
      });
      await tenancy.scopeHierarchy.createScope(customer, {
        scopeNodeId: "location",
        kind: "LOCATION",
        displayName: "Location",
        parentScopeNodeId: null,
        state: "ACTIVE",
      });
      await tenancy.services.insert(customer, {
        serviceId: "service-waitlist",
        displayName: "Waitlist service",
        state: "ACTIVE",
      });
      await tenancy.serviceOfferings.insert(customer, {
        serviceOfferingId: "offering-waitlist",
        serviceId: "service-waitlist",
        scopeNodeId: "location",
        displayName: "Waitlist offering",
        inventoryMode: "FIXED_OCCURRENCE",
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: null,
        state: "ACTIVE",
      });
      await typeormAdapter.createTypeOrmScheduleRepository(first).replace(
        customer,
        core.createScheduleOwnerReference({
          kind: "OFFERING",
          ownerId: "offering-waitlist",
        }),
        schedule(),
      );
      await first.getRepository("ReserbaseOccurrence").insert({
        organizationId: "organization-waitlist",
        occurrenceId: "occurrence-waitlist",
        serviceOfferingId: "offering-waitlist",
        scopeNodeId: "location",
        startAt: new Date("2027-07-20T09:00:00.000Z"),
        endAt: new Date("2027-07-20T10:00:00.000Z"),
        timeZone: "UTC",
        state: "PUBLISHED",
        capacityState: "FINITE",
        capacity: 2,
        reservedQuantity: 0,
      });
      const target = core.createFixedOccurrenceWaitlistTarget({
        kind: "FIXED_OCCURRENCE",
        serviceOfferingId: "offering-waitlist",
        scopeNodeId: "location",
        occurrenceId: "occurrence-waitlist",
        bookingSeriesId: null,
        recurrenceId: null,
        capacityState: "FINITE",
      });
      const waitlist = typeormAdapter.createTypeOrmWaitlistRepository(first);
      for (const index of [1, 2]) {
        await waitlist.insert(customer, core.createWaitlistEntry({
          organizationId: "organization-waitlist",
          waitlistEntryId: `entry-${index}`,
          createdByPrincipalId: "customer",
          target,
          quantity: 1,
          promotionPolicy: "FIFO_HOLD",
          state: "WAITING",
          eligibility: { status: "ELIGIBLE" },
          offerExpiresAt: null,
          promotionClaim: null,
          createdAt: `2026-07-28T00:00:0${index}.000Z`,
          updatedAt: `2026-07-28T00:00:0${index}.000Z`,
        }));
      }
      await createBookingService({ dataSource: first }).create(customer, {
        auditEntryId: "create-booking-a",
        idempotencyKey: "create-booking-a",
        booking: booking("booking-a"),
      });
      await createBookingService({ dataSource: second }).create(customer, {
        auditEntryId: "create-booking-b",
        idempotencyKey: "create-booking-b",
        booking: booking("booking-b"),
      });

      await Promise.all([
        createBookingService({ dataSource: first }).cancel(customer, {
          auditEntryId: "cancel-booking-a",
          bookingId: "booking-a",
          cancelledInstant: "2026-07-30T00:00:00.000Z",
          idempotencyKey: "cancel-booking-a",
          reason: "release capacity",
        }),
        createBookingService({ dataSource: second }).cancel(customer, {
          auditEntryId: "cancel-booking-b",
          bookingId: "booking-b",
          cancelledInstant: "2026-07-30T00:00:00.000Z",
          idempotencyKey: "cancel-booking-b",
          reason: "release capacity",
        }),
      ]);
      await Promise.all([
        createWaitlistPromotionService({ dataSource: first }).promote(manager, {
          target,
          idempotencyKey: "promote-a",
        }),
        createWaitlistPromotionService({ dataSource: second }).promote(manager, {
          target,
          idempotencyKey: "promote-b",
        }),
      ]);

      await expect(first.getRepository("ReserbaseOccurrence").findOneByOrFail({
        organizationId: "organization-waitlist",
        occurrenceId: "occurrence-waitlist",
      })).resolves.toMatchObject({ capacity: 2, reservedQuantity: 2 });
      await expect(Promise.all(["entry-1", "entry-2"].map((entryId) => (
        waitlist.findById(customer, entryId)
      )))).resolves.toMatchObject([
        { state: "OFFERED" },
        { state: "OFFERED" },
      ]);

      const acceptInput = { waitlistEntryId: "entry-1", idempotencyKey: "accept-offer" };
      const accepted = await Promise.all([
        createWaitlistPromotionService({ dataSource: first }).accept(customer, acceptInput),
        createWaitlistPromotionService({ dataSource: second }).accept(customer, acceptInput),
      ]);
      expect(accepted[0]).toMatchObject({
        payload: { state: "PROMOTED", bookingStatus: "CONFIRMED" },
      });
      expect(accepted[1]).toEqual(accepted[0]);
      await expect(waitlist.findById(customer, "entry-1"))
        .resolves.toMatchObject({ state: "PROMOTED", offerExpiresAt: null });
      await expect(first.getRepository("ReserbaseOccurrence").findOneByOrFail({
        organizationId: "organization-waitlist",
        occurrenceId: "occurrence-waitlist",
      })).resolves.toMatchObject({ capacity: 2, reservedQuantity: 2 });
      if (variant === "postgres") {
        await expectExpiryAfterOfferLockWait(first, second, customer);
      }
    } finally {
      try {
        if (second?.isInitialized) await second.destroy();
        if (first?.isInitialized) await first.destroy();
      } finally {
        await fixture.dispose();
      }
    }
  }, 120_000);
});
