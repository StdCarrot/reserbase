import { setTimeout as delay } from "node:timers/promises";

import {
  createBookingLifecyclePolicySnapshot,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
  createFixedOccurrenceWaitlistTarget,
  createWaitlistEntry,
  startBooking,
} from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmMaintenanceJobRepository,
  createTypeOrmBookingTransitionRepository,
  createTypeOrmWaitlistRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  readDatabaseTime,
} from "@reserbase/typeorm";
import { expect, test } from "vitest";

import { createBookingService } from "../src/bookings/booking-service.js";
import { createWaitlistPromotionService } from "../src/waitlist/promotion-service.js";

const scenarios = [
  { name: "promotes the only fitting entry after contention", capacity: 2, firstQuantity: 1, lockWaitlistEntry: false },
  { name: "preserves FIFO after a candidate reservation waits", capacity: 3, firstQuantity: 2, lockWaitlistEntry: false },
  { name: "preserves FIFO after an eligibility update waits", capacity: 2, firstQuantity: 2, lockWaitlistEntry: true },
] as const;

for (const dialect of ["postgres", "mysql"] as const) {
  const port = dialect === "postgres" ? process.env.RESERBASE_POSTGRES_PORT : process.env.RESERBASE_MYSQL_PORT;
  test.runIf(port !== undefined).each(scenarios)(`$name on ${dialect}`, async ({ capacity, firstQuantity, lockWaitlistEntry }) => {
    const fixture = await createDatabaseFixture(dialect);
    const namespace = createDatabaseNamespace(dialect === "postgres"
      ? { dialect, schema: "waitlist_hold_reclamation" }
      : { dialect, database: fixture.namespaceDatabaseName });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const writer = fixture.createDataSource(configuration);
    const contender = fixture.createDataSource(configuration);
    const lock = writer.createQueryRunner();
    let pending: ReturnType<ReturnType<typeof createWaitlistPromotionService>["promote"]> | undefined;
    try {
      await writer.initialize();
      await writer.runMigrations();
      await contender.initialize();
      const organizationId = "organization";
      const principalId = "customer";
      const serviceOfferingId = "offering";
      const scopeNodeId = "location";
      const occurrenceId = "occurrence";
      const heldBookingId = "expiring-hold";
      const actor = requireOrganizationContext({
        organizationId, principal: { kind: "principal", principalId },
        permissions: [{ permissionId: "reserbase.booking.create" }],
        locale: "en", timeZone: "UTC", requestId: "waitlist-hold-reclamation",
      });
      const tenancy = createTypeOrmTenancyRepositories(writer);
      await tenancy.systemOrganizations.insert({ organizationId, displayName: "Organization", state: "ACTIVE" });
      await writer.getRepository("ReserbasePrincipal").insert({ principalId, kind: "principal" });
      await tenancy.memberships.insert(actor, {
        membershipId: "membership", principalId, roles: ["CUSTOMER"], assignedScopeNodeIds: [],
        permissionIds: ["reserbase.booking.create"], state: "ACTIVE",
      });
      await tenancy.scopeHierarchy.createScope(actor, {
        scopeNodeId, displayName: "Location", kind: "LOCATION", parentScopeNodeId: null, state: "ACTIVE",
      });
      await tenancy.services.insert(actor, { serviceId: "service", displayName: "Service", state: "ACTIVE" });
      await tenancy.serviceOfferings.insert(actor, {
        serviceOfferingId, serviceId: "service", scopeNodeId, displayName: "Offering", inventoryMode: "FIXED_OCCURRENCE",
        ownership: { kind: "ORGANIZATION" }, visibility: "ORGANIZATION", priceDefinition: null, state: "ACTIVE",
      });
      await createTypeOrmScheduleRepository(writer).replace(actor, createScheduleOwnerReference({
        kind: "OFFERING", ownerId: serviceOfferingId,
      }), createSchedule({
        timeZone: "UTC", rules: [], exceptions: [], leadTimeMinutes: 0, bookingHorizonMinutes: 10_080,
        setupBufferMinutes: 0, cleanupBufferMinutes: 0, startIncrementMinutes: 1, duration: { kind: "FIXED", minutes: 60 },
      }));
      const now = await readDatabaseTime(writer.manager, { wallClock: true });
      const startAt = new Date(now.getTime() + 86_400_000);
      const endAt = new Date(startAt.getTime() + 3_600_000);
      const occurrenceKey = { organizationId, occurrenceId };
      const occurrences = writer.getRepository("ReserbaseOccurrence");
      await occurrences.insert({
        ...occurrenceKey, serviceOfferingId, scopeNodeId, startAt, endAt, timeZone: "UTC",
        state: "PUBLISHED", capacityState: "FINITE", capacity, reservedQuantity: 0,
      });
      const target = createFixedOccurrenceWaitlistTarget({
        kind: "FIXED_OCCURRENCE", serviceOfferingId, scopeNodeId, occurrenceId,
        bookingSeriesId: null, recurrenceId: null, capacityState: "FINITE",
      });
      const waitlist = createTypeOrmWaitlistRepository(writer);
      const entries = [{ id: "first", quantity: firstQuantity }];
      if (firstQuantity > 1) entries.push({ id: "second", quantity: 1 });
      for (const [index, entry] of entries.entries()) {
        const created = new Date(now.getTime() + index).toISOString();
        await waitlist.insert(actor, createWaitlistEntry({
          organizationId, waitlistEntryId: entry.id, createdByPrincipalId: principalId, target,
          quantity: entry.quantity, promotionPolicy: "AUTO_CONFIRM", state: "WAITING",
          eligibility: { status: "ELIGIBLE" }, offerExpiresAt: null, promotionClaim: null,
          createdAt: created, updatedAt: created,
        }));
      }
      const createdAt = await readDatabaseTime(writer.manager, { wallClock: true });
      const expiry = new Date(createdAt.getTime() + 4_000);
      const booking = {
        organizationId, bookingId: heldBookingId, serviceOfferingId, scopeNodeId, occurrenceId,
        createdByPrincipalId: principalId, bookingSeriesId: null, recurrenceId: null,
        startInstant: startAt.toISOString(), endInstant: endAt.toISOString(), timeZone: "UTC",
        partySize: 1, participantIds: [principalId], allocations: [], holdExpiresInstant: expiry.toISOString(),
        createdInstant: createdAt.toISOString(), unmetRequirements: [],
        policySnapshot: createBookingLifecyclePolicySnapshot({
          approvalRequirementId: null, paymentRequirementId: null, paymentTiming: null,
          assignmentRequirementIds: [], cancellationCutoffMinutes: null, reschedulingCutoffMinutes: null,
        }),
        priceSnapshot: null, externalIdentifiers: {}, metadata: {},
      } as const;
      await createBookingService({ dataSource: writer }).create(actor, {
        auditEntryId: "hold-audit", idempotencyKey: "create-hold", booking,
      });
      await lock.startTransaction();
      if (lockWaitlistEntry) {
        await lock.manager.getRepository("ReserbaseWaitlistEntry").findOneOrFail({
          where: { organizationId, waitlistEntryId: "first" }, lock: { mode: "pessimistic_write" },
        });
      } else {
        await createTypeOrmBookingTransitionRepository(writer, lock.manager).apply(actor, startBooking({
          ...booking, bookingId: "blocking-booking", holdExpiresInstant: null,
        }));
      }
      const service = createWaitlistPromotionService({ dataSource: contender });
      const command = { target, idempotencyKey: "promotion-during-expiry" } as const;
      pending = service.promote(actor, command);
      void pending.catch(() => undefined);
      await expect.poll(async () => {
        if (dialect === "postgres") await lock.query("SELECT pg_stat_clear_snapshot()");
        const [observation] = await (dialect === "postgres"
          ? lock.query(`SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
                AND query LIKE $1
            ) AS waiting`, [lockWaitlistEntry ? "%UPDATE%waitlist_entry%" : "%FROM%occurrence%FOR UPDATE%"])
          : lock.query(`SELECT EXISTS (
              SELECT 1 FROM performance_schema.data_lock_waits AS waits
              JOIN performance_schema.threads AS blocker ON blocker.THREAD_ID = waits.BLOCKING_THREAD_ID
              JOIN performance_schema.data_locks AS requested
                ON requested.ENGINE_LOCK_ID = waits.REQUESTING_ENGINE_LOCK_ID
              WHERE blocker.PROCESSLIST_ID = CONNECTION_ID() AND requested.OBJECT_NAME = ?
            ) AS waiting`, [lockWaitlistEntry ? "waitlist_entry" : "occurrence"])) as [{ waiting: boolean | number }];
        const observedAt = await readDatabaseTime(lock.manager, { wallClock: true });
        return Boolean(observation.waiting) && observedAt < expiry;
      }, { timeout: 2_000 }).toBe(true);
      const remaining = expiry.getTime() - (await readDatabaseTime(lock.manager, { wallClock: true })).getTime();
      if (remaining >= 0) await delay(remaining + 5);
      expect((await readDatabaseTime(lock.manager, { wallClock: true })).getTime()).toBeGreaterThanOrEqual(expiry.getTime());
      await lock.commitTransaction();

      const promoted = await pending;
      const bookings = writer.getRepository("ReserbaseBooking");
      const audits = writer.getRepository("ReserbaseAuditEntry");
      const outbox = writer.getRepository("ReserbaseOutboxRecord");
      const receipts = writer.getRepository("ReserbaseIdempotencyRecord");
      const expiryAction = "booking.hold.expired";
      const first = await waitlist.findById(actor, "first");
      const held = await bookings.findOneByOrFail({ ...occurrenceKey, bookingId: heldBookingId });
      const counter = await occurrences.findOneByOrFail(occurrenceKey);
      const receiptCount = await receipts.countBy({ operation: "waitlist.promote", status: "COMPLETED" });
      const expiryAudits = await audits.countBy({ action: expiryAction, targetId: heldBookingId });
      const expiryEvents = await outbox.countBy({ eventType: expiryAction, aggregateId: heldBookingId });
      await expect(service.promote(actor, command)).resolves.toEqual(promoted);
      expect(promoted.payload).toMatchObject({ state: "PROMOTED", waitlistEntryId: "first" });
      expect(first).toMatchObject({ state: "PROMOTED", eligibility: { status: "ELIGIBLE" } });
      expect(held.status).toBe("EXPIRED");
      expect(counter.reservedQuantity).toBe(capacity);
      if (firstQuantity > 1) {
        await expect(waitlist.findById(actor, "second")).resolves.toMatchObject({
          state: "WAITING", eligibility: { status: "ELIGIBLE" },
        });
      }
      expect(expiryAudits).toBe(1);
      expect(expiryEvents).toBe(1);
      expect(receiptCount).toBe(1);
      await expect(createTypeOrmMaintenanceJobRepository(writer, { actorPrincipalId: principalId })
        .expireBookingHolds({ batchSize: 10 })).resolves.toEqual({ affected: 0, hasMore: false });

      if (firstQuantity === 1) {
        const created = (await readDatabaseTime(writer.manager, { wallClock: true })).toISOString();
        await waitlist.insert(actor, createWaitlistEntry({
          organizationId, waitlistEntryId: "next", createdByPrincipalId: principalId, target,
          quantity: 1, promotionPolicy: "AUTO_CONFIRM", state: "WAITING",
          eligibility: { status: "ELIGIBLE" }, offerExpiresAt: null, promotionClaim: null,
          createdAt: created, updatedAt: created,
        }));
        const noCandidate = { target, idempotencyKey: "genuine-no-candidate" } as const;
        const noCapacity = await service.promote(actor, noCandidate);
        expect(noCapacity.payload).toMatchObject({ state: "NO_CANDIDATE" });
        await createBookingService({ dataSource: writer }).cancelPublic(actor, {
          bookingId: "blocking-booking", reason: null, idempotencyKey: "release-blocker",
        });
        await expect(service.promote(actor, noCandidate)).resolves.toEqual(noCapacity);
        await expect(service.promote(actor, { ...noCandidate, idempotencyKey: "fresh-after-release" }))
          .resolves.toMatchObject({ payload: { state: "PROMOTED", waitlistEntryId: "next" } });
      }
    } finally {
      if (lock.isTransactionActive) await lock.rollbackTransaction();
      await lock.release();
      await pending?.catch(() => undefined);
      if (contender.isInitialized) await contender.destroy();
      if (writer.isInitialized) await writer.destroy();
      await fixture.dispose();
    }
  }, 60_000);
}
