import { setTimeout as sleep } from "node:timers/promises";

import * as core from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import * as database from "@reserbase/typeorm";
import { expect, test } from "vitest";

import { createPaymentSagaService } from "../src/payments/payment-service.js";

for (const { observeCapture, description } of [
  { observeCapture: true, description: "retains a capture without advancing" },
  { observeCapture: false, description: "rejects a fresh payment intent on" },
]) {
  const name = `${description} a hold that expires while inventory is locked`;
  test.runIf(process.env.RESERBASE_STAGE5_CAPTURE_POSTGRES === "1")(name, async () => {
    const fixture = await createDatabaseFixture("postgres");
    const source = fixture.createDataSource(database.createReserbaseDataSourceConfiguration(
      database.createDatabaseNamespace({ dialect: "postgres", schema: "capture_race" }),
    ));
    try {
      await source.initialize();
      await source.runMigrations();
      const context = core.requireOrganizationContext({
        principal: { kind: "principal", principalId: "customer" },
        organizationId: "capture-race",
        locale: "en",
        timeZone: "UTC",
        permissions: [{ permissionId: "reserbase.payment.manage" }],
        requestId: "capture-race",
      });
      const tenancy = database.createTypeOrmTenancyRepositories(source);
      await tenancy.systemOrganizations.insert({
        organizationId: context.organizationId,
        displayName: "Capture race",
        state: "ACTIVE",
      });
      await source.getRepository("ReserbasePrincipal").insert({
        principalId: "customer", kind: "principal",
      });
      await tenancy.scopeHierarchy.createScope(context, {
        scopeNodeId: "location",
        kind: "LOCATION",
        displayName: "Location",
        parentScopeNodeId: null,
        state: "ACTIVE",
      });
      await tenancy.memberships.insert(context, {
        membershipId: "capture-race-membership", principalId: "customer",
        roles: ["ORG_ADMIN"], assignedScopeNodeIds: [],
        permissionIds: ["reserbase.payment.manage"], state: "ACTIVE",
      });
      await tenancy.services.insert(context, { serviceId: "service", displayName: "Service", state: "ACTIVE" });
      await tenancy.serviceOfferings.insert(context, {
        serviceOfferingId: "offering",
        serviceId: "service",
        scopeNodeId: "location",
        displayName: "Offering",
        inventoryMode: "ON_DEMAND",
        ownership: { kind: "ORGANIZATION" },
        visibility: "ORGANIZATION",
        priceDefinition: { amountMinor: 2500, currency: "USD" },
        state: "ACTIVE",
      });
      await tenancy.resources.insert(context, {
        resourceId: "single-resource",
        primaryScopeNodeId: "location",
        additionalScopeNodeIds: [],
        displayName: "Single resource",
        capacity: { state: "VALUE", value: 1 },
        ownership: { kind: "ORGANIZATION" },
        state: "ACTIVE",
      });
      await database.createTypeOrmScheduleRepository(source).replace(
        context,
        core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "single-resource" }),
        core.createSchedule({
          timeZone: "UTC",
          rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], intervals: [{ startTime: "00:00", endTime: "23:59" }] }],
          exceptions: [],
          startIncrementMinutes: 1,
          duration: { kind: "FIXED", minutes: 60 },
          setupBufferMinutes: 0,
          cleanupBufferMinutes: 0,
          leadTimeMinutes: 0,
          bookingHorizonMinutes: 20_000,
        }),
      );
      const created = await database.readDatabaseTime(source.manager);
      const start = new Date(Math.ceil(created.getTime() / 86_400_000) * 86_400_000 + 10 * 3_600_000);
      const end = new Date(start.getTime() + 3_600_000);
      const holdExpires = new Date(created.getTime() + 4_000);
      const booking = (id: string, hold: boolean) => core.startBooking({
        organizationId: context.organizationId,
        bookingId: id,
        bookingSeriesId: null,
        recurrenceId: null,
        serviceOfferingId: "offering",
        scopeNodeId: "location",
        createdByPrincipalId: "customer",
        occurrenceId: null,
        startInstant: start.toISOString(),
        endInstant: end.toISOString(),
        timeZone: "UTC",
        partySize: 1,
        participantIds: ["customer"],
        policySnapshot: core.createBookingLifecyclePolicySnapshot({
          approvalRequirementId: null,
          paymentRequirementId: hold ? "payment" : null,
          paymentTiming: hold ? "BEFORE_APPROVAL" : null,
          assignmentRequirementIds: [],
          cancellationCutoffMinutes: null,
          reschedulingCutoffMinutes: null,
        }),
        priceSnapshot: { amountMinor: 2500, currency: "USD" },
        unmetRequirements: hold ? ["payment"] : [],
        holdExpiresInstant: hold ? holdExpires.toISOString() : null,
        externalIdentifiers: {},
        metadata: {},
        createdInstant: created.toISOString(),
        allocations: [{
          bookingAllocationId: `allocation-${id}`,
          resourceRequirementId: null,
          targetKind: "RESOURCE",
          targetId: "single-resource",
          quantity: 1,
          allocationStartInstant: start.toISOString(),
          allocationEndInstant: end.toISOString(),
          timeZone: "UTC",
        }],
      });
      const book = (id: string, hold: boolean) => database.runTypeOrmBookingTransitionTransaction(
        source,
        (manager) => database.createTypeOrmBookingTransitionRepository(source, manager)
          .apply(context, booking(id, hold)),
      );
      await expect(book("hold", true)).resolves.toMatchObject({ status: "HOLD" });
      const saga = createPaymentSagaService({ dataSource: source });
      const request = {
        bookingId: "hold",
        idempotencyKey: "create-hold-payment",
      };
      const receipt = observeCapture ? await saga.paymentIntent.create(context, request) : null;
      const event: core.PaymentProviderEvent | null = receipt === null ? null : {
        eventId: "external-capture",
        organizationId: context.organizationId,
        intentKind: "PAYMENT",
        reserbaseIntentId: (receipt.payload as { paymentIntentId: string }).paymentIntentId,
        kind: "CAPTURED",
        amountMinor: 2500,
        currency: "USD",
        providerReference: "live-test-reference",
        providerSequence: 1,
      };

      const blocker = source.createQueryRunner();
      let payment: Promise<core.ApplicationResult> | undefined;
      try {
        await blocker.startTransaction();
        await blocker.manager.getRepository("ReserbaseInventoryGuard")
          .createQueryBuilder("guard").where({ organizationId: context.organizationId })
          .setLock("pessimistic_write").getOneOrFail();
        const [backend] = await blocker.query("SELECT pg_backend_pid() AS pid") as { pid: number }[];
        expect(backend?.pid).toBeTypeOf("number");
        payment = event === null
          ? saga.paymentIntent.create(context, request)
          : saga.reconcileProviderEvent(context, event);
        void payment.catch(() => undefined);
        // Observe the server's actual lock wait before advancing the expiration boundary.
        const waitUntil = performance.now() + 2_000;
        let blockedBeforeExpiry = false;
        while (performance.now() < waitUntil) {
          const [observation] = await source.query(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND xact_start < $2 AND query LIKE '%inventory_guard%') AS blocked",
            [backend!.pid, holdExpires],
          ) as { blocked: boolean }[];
          if (observation?.blocked) {
            blockedBeforeExpiry = true;
            break;
          }
          await sleep(20);
        }
        expect(blockedBeforeExpiry).toBe(true);
        const expiryDeadline = performance.now() + 5_000;
        let wallClock = await database.readDatabaseTime(source.manager, { wallClock: true });
        while (wallClock < holdExpires && performance.now() < expiryDeadline) {
          await sleep(25);
          wallClock = await database.readDatabaseTime(source.manager, { wallClock: true });
        }
        expect(wallClock.getTime()).toBeGreaterThanOrEqual(holdExpires.getTime());
      } finally {
        if (blocker.isTransactionActive) await blocker.rollbackTransaction();
        await blocker.release();
        await payment?.catch(() => undefined);
      }
      if (event === null) {
        await expect(payment).rejects.toMatchObject({ code: "PAYMENT_NOT_REQUIRED" });
        await expect(source.getRepository("ReserbasePaymentIntent").count()).resolves.toBe(0);
      } else {
        await expect(payment).resolves.toMatchObject({ payload: { state: "CAPTURED" } });
        await expect(saga.reconcileProviderEvent(context, event))
          .resolves.toMatchObject({ payload: { state: "CAPTURED" } });
      }
      await expect(source.getRepository("ReserbaseBooking").findOneBy({ bookingId: "hold" }))
        .resolves.toMatchObject({
          status: "HOLD",
          unmetRequirements: JSON.stringify(["payment"]),
        });
      await expect(source.getRepository("ReserbaseOutboxRecord").countBy({
        eventType: "payment.captured",
      })).resolves.toBe(observeCapture ? 1 : 0);
      await expect(book("replacement", false)).resolves.toMatchObject({ status: "CONFIRMED" });
      await expect(book("over-capacity", false)).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    } finally {
      if (source.isInitialized) await source.destroy();
      await fixture.dispose();
    }
  }, 20_000);
}
