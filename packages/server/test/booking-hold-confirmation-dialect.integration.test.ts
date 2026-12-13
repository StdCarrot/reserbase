import { setTimeout as delay } from "node:timers/promises";

import { createBookingLifecyclePolicySnapshot, requireOrganizationContext } from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmBookingTransitionRepository,
  createTypeOrmMaintenanceJobRepository,
  createTypeOrmTenancyRepositories,
  readDatabaseTime,
  runTypeOrmBookingTransitionTransaction,
} from "@reserbase/typeorm";
import type { QueryRunner } from "typeorm";
import { expect, test } from "vitest";

import { createBookingService } from "../src/bookings/booking-service.js";

function deferred() {
  let resolve = () => {};
  const ready = new Promise<void>((done) => { resolve = done; });
  return { ready, resolve: () => resolve() };
}

for (const dialect of ["postgres", "mysql"] as const) {
  const port = dialect === "postgres" ? process.env.RESERBASE_POSTGRES_PORT : process.env.RESERBASE_MYSQL_PORT;
  test.runIf(port !== undefined)(`serializes hold confirmation, expiry and replay on ${dialect}`, async () => {
    const fixture = await createDatabaseFixture(dialect);
    const namespace = createDatabaseNamespace(dialect === "postgres"
      ? { dialect, schema: "hold_confirmation" }
      : { dialect, database: fixture.namespaceDatabaseName });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const writer = fixture.createDataSource(configuration);
    const contender = fixture.createDataSource(configuration);
    const proceed = deferred();
    const committing = deferred();
    const expirySelected = deferred();
    let partyChangeLock: QueryRunner | undefined;
    let partyChange: ReturnType<ReturnType<typeof createBookingService>["changePartySizePublic"]> | undefined;
    try {
      await writer.initialize();
      if (dialect === "mysql") {
        await writer.query(`ALTER DATABASE \`${fixture.namespaceDatabaseName}\` COLLATE utf8mb4_unicode_ci`);
      }
      await writer.runMigrations();
      await contender.initialize();
      const tenancy = createTypeOrmTenancyRepositories(writer);
      const actor = requireOrganizationContext({
        organizationId: "hold-organization", principal: { kind: "principal", principalId: "booked-party" },
        permissions: [{ permissionId: "reserbase.booking.create" }], locale: "en", timeZone: "UTC", requestId: "hold-confirmation",
      });
      await tenancy.systemOrganizations.insert({ organizationId: actor.organizationId, displayName: "Reservation host", state: "ACTIVE" });
      await writer.getRepository("ReserbasePrincipal").insert({ principalId: "booked-party", kind: "principal" });
      await tenancy.memberships.insert(actor, {
        membershipId: "customer", principalId: "booked-party", roles: ["CUSTOMER"], assignedScopeNodeIds: [],
        permissionIds: ["reserbase.booking.create"], state: "ACTIVE",
      });
      await tenancy.scopeHierarchy.createScope(actor, {
        scopeNodeId: "location", displayName: "Location", kind: "LOCATION", parentScopeNodeId: null, state: "ACTIVE",
      });
      await tenancy.services.insert(actor, { serviceId: "service", displayName: "Service", state: "ACTIVE" });
      await tenancy.serviceOfferings.insert(actor, {
        serviceOfferingId: "offering", serviceId: "service", scopeNodeId: "location", displayName: "Offering",
        inventoryMode: "ON_DEMAND", ownership: { kind: "ORGANIZATION" }, visibility: "ORGANIZATION", priceDefinition: null, state: "ACTIVE",
      });
      const service = createBookingService({ dataSource: writer });
      const now = await readDatabaseTime(writer.manager, { wallClock: true });
      const expiry = new Date(now.getTime() + 3_000);
      const reserve = (bookingId: string, holdExpiresAt: Date) => service.create(actor, {
        auditEntryId: `audit-${bookingId}`, idempotencyKey: `reserve-${bookingId}`,
        booking: {
          organizationId: actor.organizationId, bookingId, serviceOfferingId: "offering", scopeNodeId: "location",
          createdByPrincipalId: "booked-party", occurrenceId: null, bookingSeriesId: null, recurrenceId: null,
          startInstant: new Date(now.getTime() + 86_400_000).toISOString(),
          endInstant: new Date(now.getTime() + 90_000_000).toISOString(), timeZone: "UTC",
          partySize: 1, participantIds: ["booked-party"], allocations: [],
          holdExpiresInstant: holdExpiresAt.toISOString(), createdInstant: now.toISOString(), unmetRequirements: [],
          policySnapshot: createBookingLifecyclePolicySnapshot({
            approvalRequirementId: null, paymentRequirementId: null, paymentTiming: null,
            assignmentRequirementIds: [], cancellationCutoffMinutes: null, reschedulingCutoffMinutes: null,
          }),
          priceSnapshot: null, externalIdentifiers: {}, metadata: {},
        },
      });
      await reserve("confirm-first", expiry);
      await reserve("expire-first", expiry);
      if (dialect === "mysql") {
        await runTypeOrmBookingTransitionTransaction(writer, async (manager) => {
          const repository = createTypeOrmBookingTransitionRepository(writer, manager);
          await expect(repository.findById(actor, "confirm-first")).resolves.toMatchObject({ bookingId: "confirm-first" });
          await expect(repository.findById(actor, "CONFIRM-FIRST")).resolves.toBeNull();
          await expect(repository.findById(requireOrganizationContext({
            organizationId: "HOLD-ORGANIZATION", principal: actor.principal, permissions: actor.permissions,
            locale: "en", timeZone: "UTC", requestId: actor.requestId,
          }), "confirm-first")).resolves.toBeNull();
        });
      }
      if (dialect === "postgres") {
        partyChangeLock = writer.createQueryRunner();
        await partyChangeLock.startTransaction();
        await partyChangeLock.manager.getRepository("ReserbaseBooking").findOneOrFail({
          where: { organizationId: actor.organizationId, bookingId: "expire-first" },
          lock: { mode: "pessimistic_write" },
        });
        const [backend] = await partyChangeLock.query("SELECT pg_backend_pid() AS pid") as [{ pid: number }];
        partyChange = createBookingService({ dataSource: contender }).changePartySizePublic(actor, {
          bookingId: "expire-first", partySize: 2, resourceSelections: [], idempotencyKey: "grow-before-expiry",
        });
        void partyChange.catch(() => undefined);
        await expect.poll(async () => {
          const [observation] = await writer.query(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND clock_timestamp() < $2) AS waiting",
            [backend.pid, expiry],
          ) as [{ waiting: boolean }];
          return observation.waiting;
        }, { timeout: 2_000 }).toBe(true);
      }
      const confirm = createBookingService({
        dataSource: writer,
        async transactionProbe() {
          committing.resolve();
          await proceed.ready;
        },
      });
      const command = { bookingId: "confirm-first", idempotencyKey: "confirm-once" };
      const confirmation = confirm.confirmHoldPublic(actor, command);
      await Promise.race([committing.ready, confirmation]);

      const elapsed = expiry.getTime() - (await readDatabaseTime(contender.manager, { wallClock: true })).getTime();
      if (elapsed >= 0) await delay(elapsed + 5);
      if (partyChangeLock !== undefined) {
        await partyChangeLock.rollbackTransaction();
        await partyChangeLock.release();
        partyChangeLock = undefined;
        await expect(partyChange).rejects.toThrow("Booking hold has expired.");
        await expect(writer.getRepository("ReserbaseBooking").findOneByOrFail({
          organizationId: actor.organizationId, bookingId: "expire-first",
        })).resolves.toMatchObject({ status: "HOLD", partySize: 1 });
      }
      const createQueryRunner = contender.createQueryRunner.bind(contender);
      contender.createQueryRunner = (mode) => {
        const runner = createQueryRunner(mode);
        const query = runner.query.bind(runner);
        runner.query = (async (...args: Parameters<typeof runner.query>) => {
          const result = await query(...args);
          if (args[0].includes("expiry_conflict_order")) expirySelected.resolve();
          return result;
        }) as typeof runner.query;
        return runner;
      };
      const sweep = createTypeOrmMaintenanceJobRepository(contender, { actorPrincipalId: "booked-party" })
        .expireBookingHolds({ batchSize: 10 });
      const replay = createBookingService({ dataSource: contender }).confirmHoldPublic(actor, command);
      await Promise.race([expirySelected.ready, sweep]);
      proceed.resolve();
      const result = await confirmation;
      expect(result).toMatchObject({ payload: { status: "CONFIRMED" } });
      await expect(replay).resolves.toEqual(result);
      await expect(sweep).resolves.toEqual({ affected: 1, hasMore: false });
      await expect(service.confirmHoldPublic(actor, { bookingId: "expire-first", idempotencyKey: "after-expiry" }))
        .rejects.toMatchObject({ code: "BOOKING_HOLD_CONFIRMATION_CONFLICT" });
      await expect(writer.getRepository("ReserbaseOutboxRecord").countBy({ eventType: "booking.hold.confirmed" })).resolves.toBe(1);
      await expect(writer.getRepository("ReserbaseOutboxRecord").countBy({ eventType: "booking.hold.expired" })).resolves.toBe(1);
    } finally {
      proceed.resolve();
      if (partyChangeLock?.isTransactionActive) await partyChangeLock.rollbackTransaction();
      await partyChangeLock?.release();
      await partyChange?.catch(() => undefined);
      if (contender.isInitialized) await contender.destroy();
      if (writer.isInitialized) await writer.destroy();
      await fixture.dispose();
    }
  }, 60_000);
}
