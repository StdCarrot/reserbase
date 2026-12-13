import { setTimeout as delay } from "node:timers/promises";

import {
  createBookingLifecyclePolicySnapshot,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
  type BookingStartInput,
} from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmMaintenanceJobRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  readDatabaseTime,
} from "@reserbase/typeorm";
import { expect, test } from "vitest";

import { createBookingService } from "../src/bookings/booking-service.js";

for (const dialect of ["postgres", "mysql"] as const) {
  const port = dialect === "postgres" ? process.env.RESERBASE_POSTGRES_PORT : process.env.RESERBASE_MYSQL_PORT;
  test.runIf(port !== undefined).each(["public", "typed with rollback"] as const)(
    `reclaims a hold that expires during an occurrence lock wait on ${dialect} for %s creation`,
    async (creation) => {
      const fixture = await createDatabaseFixture(dialect);
      const namespace = createDatabaseNamespace(dialect === "postgres"
        ? { dialect, schema: "fixed_hold_reclamation" }
        : { dialect, database: fixture.namespaceDatabaseName });
      const configuration = createReserbaseDataSourceConfiguration(namespace);
      const writer = fixture.createDataSource(configuration);
      const contender = fixture.createDataSource(configuration);
      const lock = writer.createQueryRunner();
      let pending: ReturnType<ReturnType<typeof createBookingService>["createPublic"]> | undefined;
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
          locale: "en", timeZone: "UTC", requestId: "fixed-hold-reclamation",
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
          state: "PUBLISHED", capacityState: "FINITE", capacity: 2, reservedQuantity: 0,
        });
        const createdAt = await readDatabaseTime(writer.manager, { wallClock: true });
        const expiry = new Date(createdAt.getTime() + 3_000);
        const booking: BookingStartInput = {
          organizationId, bookingId: heldBookingId, serviceOfferingId, scopeNodeId, occurrenceId,
          createdByPrincipalId: principalId, bookingSeriesId: null, recurrenceId: null,
          startInstant: startAt.toISOString(), endInstant: endAt.toISOString(), timeZone: "UTC",
          partySize: 2, participantIds: [principalId], allocations: [], holdExpiresInstant: expiry.toISOString(),
          createdInstant: createdAt.toISOString(), unmetRequirements: [],
          policySnapshot: createBookingLifecyclePolicySnapshot({
            approvalRequirementId: null, paymentRequirementId: null, paymentTiming: null,
            assignmentRequirementIds: [], cancellationCutoffMinutes: null, reschedulingCutoffMinutes: null,
          }),
          priceSnapshot: null, externalIdentifiers: {}, metadata: {},
        };
        await createBookingService({ dataSource: writer }).create(actor, {
          auditEntryId: "hold-audit", idempotencyKey: "create-hold", booking,
        });
        await lock.startTransaction();
        await lock.manager.getRepository("ReserbaseOccurrence").findOneOrFail({
          where: occurrenceKey, lock: { mode: "pessimistic_write" },
        });
        const retryDelays: number[] = [];
        const beforeCommitAttempts: number[] = [];
        const rollback = new Error("Rollback after reclaiming expired hold");
        let abortBeforeCommit = creation === "typed with rollback";
        const service = createBookingService({
          dataSource: contender,
          retryOptions: { baseDelayMilliseconds: 0, delay: async (milliseconds) => { retryDelays.push(milliseconds); } },
          async transactionProbe({ attempt }) {
            beforeCommitAttempts.push(attempt);
            if (abortBeforeCommit) {
              abortBeforeCommit = false;
              throw rollback;
            }
          },
        });
        const command = {
          serviceOfferingId, requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId },
          partySize: 2, participantIds: [], resourceSelections: [], idempotencyKey: "competing-reservation",
        } as const;
        const reserve = creation === "public"
          ? () => service.createPublic(actor, command)
          : () => service.create(actor, {
              auditEntryId: "competing-reservation-audit", idempotencyKey: command.idempotencyKey,
              booking: { ...booking, bookingId: "competing-booking", holdExpiresInstant: null },
            });
        pending = reserve();
        void pending.catch(() => undefined);
        await expect.poll(async () => {
          if (dialect === "postgres") await lock.query("SELECT pg_stat_clear_snapshot()");
          const [observation] = await (dialect === "postgres"
            ? lock.query(`SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
                  AND query LIKE '%FROM%occurrence%FOR UPDATE%'
              ) AS waiting`)
            : lock.query(`SELECT EXISTS (
                SELECT 1 FROM performance_schema.data_lock_waits AS waits
                JOIN performance_schema.threads AS blocker ON blocker.THREAD_ID = waits.BLOCKING_THREAD_ID
                JOIN performance_schema.data_locks AS requested
                  ON requested.ENGINE_LOCK_ID = waits.REQUESTING_ENGINE_LOCK_ID
                WHERE blocker.PROCESSLIST_ID = CONNECTION_ID() AND requested.OBJECT_NAME = 'occurrence'
              ) AS waiting`)) as [{ waiting: boolean | number }];
          const observedAt = await readDatabaseTime(lock.manager, { wallClock: true });
          return Boolean(observation.waiting) && observedAt < expiry;
        }, { timeout: 2_000 }).toBe(true);
        const remaining = expiry.getTime() - (await readDatabaseTime(lock.manager, { wallClock: true })).getTime();
        if (remaining >= 0) await delay(remaining + 5);
        expect((await readDatabaseTime(lock.manager, { wallClock: true })).getTime()).toBeGreaterThanOrEqual(expiry.getTime());
        await lock.commitTransaction();

        const bookings = writer.getRepository("ReserbaseBooking");
        const audits = writer.getRepository("ReserbaseAuditEntry");
        const outbox = writer.getRepository("ReserbaseOutboxRecord");
        const receipts = writer.getRepository("ReserbaseIdempotencyRecord");
        const expiryAction = "booking.hold.expired";
        const promotion = { eventType: "waitlist.promotion.requested", aggregateId: heldBookingId };
        let created;
        if (creation === "public") {
          created = await pending;
          expect(beforeCommitAttempts).toEqual([2]);
        } else {
          await expect(pending).rejects.toBe(rollback);
          expect(beforeCommitAttempts).toEqual([2]);
          await expect(bookings.findBy(occurrenceKey)).resolves.toMatchObject([{ bookingId: heldBookingId, status: "HOLD" }]);
          await expect(occurrences.findOneByOrFail(occurrenceKey)).resolves.toMatchObject({ reservedQuantity: 2 });
          await expect(audits.countBy({ action: expiryAction, targetId: heldBookingId })).resolves.toBe(0);
          await expect(outbox.countBy({ eventType: expiryAction, aggregateId: heldBookingId })).resolves.toBe(0);
          await expect(outbox.countBy(promotion)).resolves.toBe(0);
          await expect(receipts.countBy({ operation: "booking.create" })).resolves.toBe(1);
          created = await reserve();
          expect(beforeCommitAttempts).toEqual([2, 1]);
        }
        expect(created).toMatchObject({ category: "CREATED", payload: { status: "CONFIRMED", partySize: 2 } });
        await expect(reserve()).resolves.toEqual(created);
        await expect(service.createPublic(actor, { ...command, idempotencyKey: "over-capacity" }))
          .rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
        expect(retryDelays).toEqual([0]);
        await expect(createTypeOrmMaintenanceJobRepository(writer, { actorPrincipalId: principalId })
          .expireBookingHolds({ batchSize: 10 })).resolves.toEqual({ affected: 0, hasMore: false });
        await expect(bookings.findOneByOrFail({ ...occurrenceKey, bookingId: heldBookingId }))
          .resolves.toMatchObject({ status: "EXPIRED" });
        await expect(bookings.countBy({ ...occurrenceKey, status: "CONFIRMED" })).resolves.toBe(1);
        await expect(occurrences.findOneByOrFail(occurrenceKey)).resolves.toMatchObject({ reservedQuantity: 2 });
        await expect(audits.countBy({ action: expiryAction, targetId: heldBookingId })).resolves.toBe(1);
        await expect(outbox.countBy({ eventType: expiryAction, aggregateId: heldBookingId })).resolves.toBe(1);
        await expect(outbox.countBy(promotion)).resolves.toBe(1);
        await expect(receipts.countBy({ operation: "booking.create", status: "COMPLETED" })).resolves.toBe(2);
        await expect(receipts.countBy({ operation: "booking.create" })).resolves.toBe(2);
      } finally {
        if (lock.isTransactionActive) await lock.rollbackTransaction();
        await lock.release();
        await pending?.catch(() => undefined);
        if (contender.isInitialized) await contender.destroy();
        if (writer.isInitialized) await writer.destroy();
        await fixture.dispose();
      }
    },
    60_000,
  );
}
