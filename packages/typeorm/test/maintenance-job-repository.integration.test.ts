import * as core from "@reserbase/core";
import { createDatabaseFixture, type DatabaseFixture } from "@reserbase/testing";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as adapter from "../src/index.js";
import { rateLimitBucketEntityName, type RateLimitBucketRow } from "../src/entities/rate-limit-bucket.js";

const open = new Set<DataSource>();
const networkFixtures = new Set<DatabaseFixture>();
afterEach(async () => {
  for (const dataSource of open) if (dataSource.isInitialized) await dataSource.destroy();
  open.clear();
  for (const database of networkFixtures) await database.dispose();
  networkFixtures.clear();
});

function context(organizationId: string) {
  return core.requireOrganizationContext({
    principal: { kind: "principal", principalId: "maintenance-principal" },
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `maintenance-${organizationId}`,
  });
}

async function fixture(dialect: "sqlite" | "mysql" = "sqlite") {
  const namespace = adapter.createDatabaseNamespace({ dialect, tablePrefix: "maintenance_" });
  const configuration = adapter.createReserbaseDataSourceConfiguration(namespace);
  let dataSource: DataSource;
  if (dialect === "mysql") {
    const database = await createDatabaseFixture(dialect);
    networkFixtures.add(database);
    dataSource = database.createDataSource(configuration);
  } else {
    dataSource = new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [...configuration.entities], migrations: [...configuration.migrations] });
  }
  open.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  const tenancy = adapter.createTypeOrmTenancyRepositories(dataSource);
  for (const organizationId of ["organization-a", "organization-b"]) {
    await tenancy.systemOrganizations.insert({ organizationId, displayName: organizationId, state: "ACTIVE" });
  }
  await dataSource.getRepository("ReserbasePrincipal").insert({ principalId: "maintenance-principal", kind: "principal" });
  for (const organizationId of ["organization-a", "organization-b"]) {
    const active = context(organizationId);
    await tenancy.scopeHierarchy.createScope(active, { scopeNodeId: "location", kind: "LOCATION", displayName: "Location", parentScopeNodeId: null, state: "ACTIVE" });
    await tenancy.resources.insert(active, {
      resourceId: "resource",
      primaryScopeNodeId: "location",
      additionalScopeNodeIds: [],
      displayName: "Resource",
      capacity: { state: "VALUE", value: 1 },
      ownership: { kind: "ORGANIZATION" },
      state: "ACTIVE",
    });
    await tenancy.services.insert(active, { serviceId: "service", displayName: "Service", state: "ACTIVE" });
    await tenancy.serviceOfferings.insert(active, { serviceOfferingId: "offering", serviceId: "service", scopeNodeId: "location", displayName: "Offering", inventoryMode: "ON_DEMAND", ownership: { kind: "ORGANIZATION" }, visibility: "ORGANIZATION", priceDefinition: null, state: "ACTIVE" });
    await tenancy.serviceOfferings.insert(active, { serviceOfferingId: "fixed-offering", serviceId: "service", scopeNodeId: "location", displayName: "Fixed offering", inventoryMode: "FIXED_OCCURRENCE", ownership: { kind: "ORGANIZATION" }, visibility: "ORGANIZATION", priceDefinition: null, state: "ACTIVE" });
    await adapter.createTypeOrmScheduleRepository(dataSource).replace(
      active,
      core.createScheduleOwnerReference({ kind: "RESOURCE", ownerId: "resource" }),
      core.createSchedule({
        timeZone: "UTC",
        rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], intervals: [{ startTime: "00:00", endTime: "23:59" }] }],
        exceptions: [],
        startIncrementMinutes: 1,
        duration: { kind: "FIXED", minutes: 60 },
        setupBufferMinutes: 0,
        cleanupBufferMinutes: 0,
        leadTimeMinutes: 0,
        bookingHorizonMinutes: 525_600,
      }),
    );
  }
  return dataSource;
}

function lifecyclePolicy() {
  return {
    approvalRequirementId: null,
    paymentRequirementId: null,
    paymentTiming: null,
    assignmentRequirementIds: [],
    cancellationCutoffMinutes: null,
    reschedulingCutoffMinutes: null,
  };
}

function booking(
  organizationId: string,
  bookingId: string,
  holdExpiresAt: Date | null,
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    organizationId,
    bookingId,
    serviceOfferingId: "offering",
    scopeNodeId: "location",
    createdByPrincipalId: "maintenance-principal",
    occurrenceId: null,
    bookingSeriesId: null,
    recurrenceId: null,
    startAt: new Date("2030-01-01T00:00:00.000Z"),
    endAt: new Date("2030-01-01T01:00:00.000Z"),
    timeZone: "UTC",
    partySize: 1,
    participantIds: "[]",
    status: "HOLD",
    policySnapshot: JSON.stringify(lifecyclePolicy()),
    priceSnapshot: "{}",
    unmetRequirements: "[]",
    holdExpiresAt,
    cancelledAt: null,
    cancelledByPrincipalId: null,
    cancellationReason: null,
    completedAt: null,
    completedByPrincipalId: null,
    externalIdentifiers: "{}",
    metadata: "{}",
    createdAt: new Date("1999-01-01T00:00:00.000Z"),
    updatedAt: new Date("1999-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

const maintenanceOptions = Object.freeze({ actorPrincipalId: "maintenance-principal" });

describe("TypeORM maintenance repository", () => {
  test.runIf(process.env.RESERBASE_MYSQL_PORT !== undefined)(
    "expires multiple MySQL pages of targeted fixed holds exactly once using the database clock",
    async () => {
      const dataSource = await fixture("mysql");
      const target = {
        organizationId: "organization-a",
        serviceOfferingId: "fixed-offering",
        occurrenceId: "target-occurrence",
      };
      const now = await adapter.readDatabaseTime(dataSource.manager);
      const occurrence = {
        ...target,
        scopeNodeId: "location",
        startAt: new Date(now.getTime() + 7 * 86_400_000),
        endAt: new Date(now.getTime() + 7 * 86_400_000 + 3_600_000),
        timeZone: "UTC",
        state: "PUBLISHED",
        capacityState: "FINITE",
        capacity: 120,
      };
      const occurrences = dataSource.getRepository("ReserbaseOccurrence");
      await occurrences.insert([
        { ...occurrence, reservedQuantity: 102 },
        { ...occurrence, occurrenceId: "other-occurrence", reservedQuantity: 1 },
      ]);
      const expiredAt = new Date(now.getTime() - 60_000);
      const activeAt = new Date(now.getTime() + 86_400_000);
      const bookingTarget = {
        serviceOfferingId: target.serviceOfferingId,
        occurrenceId: target.occurrenceId,
        startAt: occurrence.startAt,
        endAt: occurrence.endAt,
      };
      const bookings = dataSource.getRepository("ReserbaseBooking");
      await bookings.insert([
        ...Array.from({ length: 101 }, (_, index) => booking(
          target.organizationId, `expired-${String(index).padStart(3, "0")}`, expiredAt, bookingTarget,
        )),
        booking(target.organizationId, "future", activeAt, bookingTarget),
        booking(target.organizationId, "other", expiredAt, {
          ...bookingTarget, occurrenceId: "other-occurrence",
        }),
      ]);
      const sweep = () => adapter.runTypeOrmBookingTransitionTransaction(dataSource, async (manager) => (
        adapter.expireFixedOccurrenceHoldsInTransaction(dataSource, manager, {
          ...target,
          ...maintenanceOptions,
          now: await adapter.readDatabaseTime(manager),
          requestId: "scoped-expiry",
        })
      ));
      const affected = await Promise.all([sweep(), sweep()]);
      expect(affected.sort((left, right) => left - right)).toEqual([0, 101]);
      await expect(sweep()).resolves.toBe(0);
      expect(await bookings.countBy({ ...target, status: "EXPIRED" })).toBe(101);
      expect(await bookings.findOneByOrFail({
        organizationId: target.organizationId, bookingId: "future",
      })).toMatchObject({ status: "HOLD" });
      expect(await bookings.findOneByOrFail({
        organizationId: target.organizationId, bookingId: "other",
      })).toMatchObject({ status: "HOLD" });
      expect(await occurrences.findOneByOrFail(target)).toMatchObject({ reservedQuantity: 1 });
      expect(await dataSource.getRepository("ReserbaseAuditEntry").countBy({
        ...maintenanceOptions, organizationId: target.organizationId, action: "booking.hold.expired",
      })).toBe(101);
      expect(await dataSource.getRepository("ReserbaseOutboxRecord").countBy({
        organizationId: target.organizationId, eventType: "booking.hold.expired",
      })).toBe(101);
    },
    60_000,
  );
  test("expires holds with DB time, a global batch ceiling, exact org predicates, and idempotency", async () => {
    const dataSource = await fixture();
    await dataSource.getRepository("ReserbaseBooking").insert([
      booking("organization-a", "expired-a", new Date("2000-01-01T00:00:00.000Z")),
      booking("organization-b", "expired-b", new Date("2000-01-02T00:00:00.000Z")),
      booking("organization-a", "future-a", new Date("2100-01-01T00:00:00.000Z")),
    ]);
    const repository = adapter.createTypeOrmMaintenanceJobRepository(dataSource, maintenanceOptions);
    await expect(repository.expireBookingHolds({ batchSize: 1 })).resolves.toEqual({ affected: 1, hasMore: true });
    expect(await dataSource.getRepository("ReserbaseBooking").countBy({ status: "EXPIRED" })).toBe(1);
    await expect(repository.expireBookingHolds({ batchSize: 1 })).resolves.toEqual({ affected: 1, hasMore: true });
    await expect(repository.expireBookingHolds({ batchSize: 1 })).resolves.toEqual({ affected: 0, hasMore: false });
    expect(await dataSource.getRepository("ReserbaseBooking").findOneByOrFail({ organizationId: "organization-a", bookingId: "future-a" })).toMatchObject({ status: "HOLD" });
    expect(await dataSource.getRepository("ReserbaseAuditEntry").countBy({ action: "booking.hold.expired" })).toBe(2);
    expect(await dataSource.getRepository("ReserbaseOutboxRecord").countBy({ eventType: "booking.hold.expired" })).toBe(2);
  });

  test("keeps occurrence materialization bounded and idempotent when no templates exist", async () => {
    const repository = adapter.createTypeOrmMaintenanceJobRepository(await fixture(), maintenanceOptions);
    await expect(repository.materializeOccurrences({ batchSize: 1, forwardWindowSeconds: 86_400 })).resolves.toEqual({ affected: 0, hasMore: false });
    await expect(repository.materializeOccurrences({ batchSize: 1, forwardWindowSeconds: 86_400 })).resolves.toEqual({ affected: 0, hasMore: false });
    expect(() => repository.materializeOccurrences({ batchSize: 101, forwardWindowSeconds: 86_400 })).toThrow(/batch/);
  });

  test("advances a one-record expiry batch past a previously recorded inventory conflict", async () => {
    const dataSource = await fixture();
    const bookings = dataSource.getRepository("ReserbaseBooking");
    await bookings.insert([
      booking("organization-a", "legacy-hold", new Date("2000-01-01T00:00:00.000Z")),
      booking("organization-b", "separate-hold", new Date("2000-01-02T00:00:00.000Z")),
    ]);
    await dataSource.getRepository("ReserbaseBookingAllocation").insert({
      organizationId: "organization-a", bookingId: "legacy-hold", bookingAllocationId: "retired-allocation",
      resourceRequirementId: null, targetKind: "RESOURCE", targetId: "retired-resource", quantity: 1,
      allocationStartAt: new Date("2030-01-01T00:00:00.000Z"), allocationEndAt: new Date("2030-01-01T01:00:00.000Z"),
      timeZone: "UTC",
    });
    const repository = adapter.createTypeOrmMaintenanceJobRepository(dataSource, maintenanceOptions);
    await expect(repository.expireBookingHolds({ batchSize: 1 })).resolves.toEqual({ affected: 0, hasMore: true });
    await expect(repository.expireBookingHolds({ batchSize: 1 })).resolves.toEqual({ affected: 1, hasMore: true });
    await expect(repository.expireBookingHolds({ batchSize: 1 })).resolves.toEqual({ affected: 0, hasMore: false });
    await expect(bookings.findOneByOrFail({ bookingId: "separate-hold" })).resolves.toMatchObject({ status: "EXPIRED" });
    await expect(dataSource.getRepository("ReserbaseAuditEntry").countBy({ action: "booking.hold.expiry_conflict" }))
      .resolves.toBe(1);
  });

  test("deletes only old calendar tombstones in bounded org-aware batches", async () => {
    const dataSource = await fixture();
    const changes = dataSource.getRepository("ReserbaseCalendarSyncChange");
    await changes.insert([
      { organizationId: "organization-a", principalId: "maintenance-principal", sequence: 1, href: "/a.ics", etag: null, deleted: true, changedAt: new Date("2000-01-01T00:00:00.000Z") },
      { organizationId: "organization-b", principalId: "maintenance-principal", sequence: 1, href: "/b.ics", etag: null, deleted: true, changedAt: new Date("2000-01-02T00:00:00.000Z") },
      { organizationId: "organization-a", principalId: "maintenance-principal", sequence: 2, href: "/live.ics", etag: "\"live\"", deleted: false, changedAt: new Date("2000-01-03T00:00:00.000Z") },
      { organizationId: "organization-a", principalId: "maintenance-principal", sequence: 3, href: "/new.ics", etag: null, deleted: true, changedAt: new Date("2100-01-01T00:00:00.000Z") },
    ]);
    const repository = adapter.createTypeOrmMaintenanceJobRepository(dataSource, maintenanceOptions);
    expect((await repository.deleteCalendarTombstones({ batchSize: 1, retentionSeconds: 86_400 })).affected).toBe(1);
    expect((await repository.deleteCalendarTombstones({ batchSize: 1, retentionSeconds: 86_400 })).affected).toBe(1);
    await expect(repository.deleteCalendarTombstones({ batchSize: 1, retentionSeconds: 86_400 })).resolves.toEqual({ affected: 0, hasMore: false });
    expect((await changes.find()).map(({ href }) => href).sort()).toEqual(["/live.ics", "/new.ics"]);
  });

  test("shares one batch ceiling across audit, idempotency, and rate-limit retention", async () => {
    const dataSource = await fixture();
    const old = new Date("2000-01-01T00:00:00.000Z");
    const future = new Date("2100-01-01T00:00:00.000Z");
    await dataSource.getRepository("ReserbaseAuditEntry").insert([
      { organizationId: "organization-a", auditEntryId: "audit-a", actorPrincipalId: "maintenance-principal", requestId: "request", action: "booking.created", targetType: "booking", targetId: "a", changeSummary: "{}", timestamp: old },
      { organizationId: "organization-b", auditEntryId: "audit-b", actorPrincipalId: "maintenance-principal", requestId: "request", action: "booking.created", targetType: "booking", targetId: "b", changeSummary: "{}", timestamp: old },
      { organizationId: "organization-a", auditEntryId: "audit-new", actorPrincipalId: "maintenance-principal", requestId: "request", action: "booking.created", targetType: "booking", targetId: "new", changeSummary: "{}", timestamp: future },
    ]);
    await dataSource.getRepository("ReserbaseIdempotencyRecord").insert({ claimId: "claim-old", organizationId: "organization-a", principalId: "maintenance-principal", operation: "booking.create", route: "route", keyDigest: "a".repeat(64), requestFingerprint: "b".repeat(64), status: "COMPLETED", createdAt: old, expiresAt: old, outcome: "{}" });
    const buckets = dataSource.getRepository<RateLimitBucketRow>(rateLimitBucketEntityName);
    await buckets.insert({ bucketKey: "a".repeat(64), windowStartedAt: old, expiresAt: old, requestCount: 1 });
    const repository = adapter.createTypeOrmMaintenanceJobRepository(dataSource, maintenanceOptions);
    for (const expected of [1, 1, 1, 1]) {
      const value = await repository.deleteAuditAndIdempotencyRecords({ auditRetentionSeconds: 86_400, idempotencyRetentionSeconds: 86_400, batchSize: 1 });
      expect(value).toEqual({ affected: expected, hasMore: true });
    }
    await expect(repository.deleteAuditAndIdempotencyRecords({ auditRetentionSeconds: 86_400, idempotencyRetentionSeconds: 86_400, batchSize: 1 })).resolves.toEqual({ affected: 0, hasMore: false });
    expect(await dataSource.getRepository("ReserbaseAuditEntry").find()).toHaveLength(1);
    expect(await dataSource.getRepository("ReserbaseIdempotencyRecord").find()).toHaveLength(0);
    expect(await buckets.find()).toHaveLength(0);
  });

  test("prunes the oldest expired rate-limit buckets in bounded batches", async () => {
    const dataSource = await fixture();
    const repository = adapter.createTypeOrmMaintenanceJobRepository(dataSource, maintenanceOptions);
    const buckets = dataSource.getRepository<RateLimitBucketRow>(rateLimitBucketEntityName);
    const oldest = "b".repeat(64);
    const newer = "a".repeat(64);
    const active = "c".repeat(64);
    const windowStartedAt = new Date("2000-01-01T00:00:00.000Z");
    await buckets.insert([
      { bucketKey: oldest, windowStartedAt, requestCount: 1, expiresAt: new Date("2001-01-01T00:00:00.000Z") },
      { bucketKey: newer, windowStartedAt, requestCount: 1, expiresAt: new Date("2002-01-01T00:00:00.000Z") },
      { bucketKey: active, windowStartedAt, requestCount: 1, expiresAt: new Date("2100-01-01T00:00:00.000Z") },
    ]);
    const input = { auditRetentionSeconds: 86_400, idempotencyRetentionSeconds: 86_400, batchSize: 1 };

    await expect(repository.deleteAuditAndIdempotencyRecords(input)).resolves.toEqual({ affected: 1, hasMore: true });
    expect(await buckets.findOneBy({ bucketKey: oldest })).toBeNull();
    expect(await buckets.findOneBy({ bucketKey: newer })).not.toBeNull();
    await expect(repository.deleteAuditAndIdempotencyRecords(input)).resolves.toEqual({ affected: 1, hasMore: true });
    await expect(repository.deleteAuditAndIdempotencyRecords(input)).resolves.toEqual({ affected: 0, hasMore: false });
    expect((await buckets.find()).map(({ bucketKey }) => bucketKey)).toEqual([active]);
  });

  test("expires a finite occurrence hold once and commits one audit and one outbox event", async () => {
    const dataSource = await fixture();
    await dataSource.getRepository("ReserbaseOccurrence").insert({
      organizationId: "organization-a",
      occurrenceId: "occurrence",
      serviceOfferingId: "fixed-offering",
      scopeNodeId: "location",
      startAt: new Date("2030-01-01T00:00:00.000Z"),
      endAt: new Date("2030-01-01T01:00:00.000Z"),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 10,
      reservedQuantity: 2,
    });
    await dataSource.getRepository("ReserbaseBooking").insert(booking(
      "organization-a",
      "finite-hold",
      new Date("2000-01-01T00:00:00.000Z"),
      { serviceOfferingId: "fixed-offering", occurrenceId: "occurrence", partySize: 2 },
    ));
    const repository = adapter.createTypeOrmMaintenanceJobRepository(dataSource, maintenanceOptions);
    const results = await Promise.all([
      repository.expireBookingHolds({ batchSize: 10 }),
      repository.expireBookingHolds({ batchSize: 10 }),
    ]);
    expect(results.map(({ affected }) => affected).sort()).toEqual([0, 1]);
    await expect(repository.expireBookingHolds({ batchSize: 10 })).resolves.toEqual({ affected: 0, hasMore: false });
    expect(await dataSource.getRepository("ReserbaseOccurrence").findOneByOrFail({ organizationId: "organization-a", occurrenceId: "occurrence" })).toMatchObject({ reservedQuantity: 0 });
    expect(await dataSource.getRepository("ReserbaseAuditEntry").countBy({ organizationId: "organization-a", action: "booking.hold.expired", targetId: "finite-hold" })).toBe(1);
    expect(await dataSource.getRepository("ReserbaseOutboxRecord").countBy({ organizationId: "organization-a", eventType: "booking.hold.expired", aggregateId: "finite-hold" })).toBe(1);
    expect(await dataSource.getRepository("ReserbaseOutboxRecord").countBy({
      organizationId: "organization-a",
      jobId: "delivery.waitlist-promotion",
      aggregateId: "finite-hold",
    })).toBe(1);
  });

  test("keeps on-demand allocations for history while making expired capacity reusable", async () => {
    const dataSource = await fixture();
    const startAt = new Date("2026-08-01T10:00:00.000Z");
    const endAt = new Date("2026-08-01T11:00:00.000Z");
    await dataSource.getRepository("ReserbaseBooking").insert(booking(
      "organization-a",
      "on-demand-hold",
      new Date("2000-01-01T00:00:00.000Z"),
      { startAt, endAt },
    ));
    await dataSource.getRepository("ReserbaseBookingAllocation").insert({
      organizationId: "organization-a",
      bookingAllocationId: "allocation-old",
      bookingId: "on-demand-hold",
      resourceRequirementId: null,
      targetKind: "RESOURCE",
      targetId: "resource",
      quantity: 1,
      allocationStartAt: startAt,
      allocationEndAt: endAt,
      timeZone: "UTC",
    });
    const repository = adapter.createTypeOrmMaintenanceJobRepository(dataSource, maintenanceOptions);
    await expect(repository.expireBookingHolds({ batchSize: 10 })).resolves.toEqual({ affected: 1, hasMore: false });
    await expect(adapter.createTypeOrmOnDemandInventoryRepository(dataSource).reserve(context("organization-a"), {
      bookingId: "replacement",
      serviceOfferingId: "offering",
      scopeNodeId: "location",
      startInstant: startAt.toISOString(),
      endInstant: endAt.toISOString(),
      timeZone: "UTC",
      partySize: 1,
      participantIds: [],
      status: "CONFIRMED",
      policySnapshot: lifecyclePolicy(),
      priceSnapshot: {},
      unmetRequirements: [],
      holdExpiresInstant: null,
      externalIdentifiers: {},
      metadata: {},
      allocations: [{
        bookingAllocationId: "allocation-replacement",
        resourceRequirementId: null,
        targetKind: "RESOURCE",
        targetId: "resource",
        quantity: 1,
        allocationStartInstant: startAt.toISOString(),
        allocationEndInstant: endAt.toISOString(),
        timeZone: "UTC",
      }],
    })).resolves.toMatchObject({ bookingId: "replacement" });
    expect(await dataSource.getRepository("ReserbaseBookingAllocation").countBy({ bookingId: "on-demand-hold" })).toBe(1);
  });

  test("rolls back booking, inventory, audit, and outbox together", async () => {
    const dataSource = await fixture();
    await dataSource.getRepository("ReserbaseOccurrence").insert({
      organizationId: "organization-a",
      occurrenceId: "rollback-occurrence",
      serviceOfferingId: "fixed-offering",
      scopeNodeId: "location",
      startAt: new Date("2030-01-01T00:00:00.000Z"),
      endAt: new Date("2030-01-01T01:00:00.000Z"),
      timeZone: "UTC",
      state: "PUBLISHED",
      capacityState: "FINITE",
      capacity: 10,
      reservedQuantity: 2,
    });
    await dataSource.getRepository("ReserbaseBooking").insert(booking(
      "organization-a",
      "rollback-hold",
      new Date("2000-01-01T00:00:00.000Z"),
      { serviceOfferingId: "fixed-offering", occurrenceId: "rollback-occurrence", partySize: 2 },
    ));
    const repository = adapter.createTypeOrmMaintenanceJobRepository(dataSource, {
      actorPrincipalId: "maintenance-principal",
      transactionProbe() { throw new Error("rollback probe"); },
    });
    await expect(repository.expireBookingHolds({ batchSize: 10 })).rejects.toThrow("rollback probe");
    expect(await dataSource.getRepository("ReserbaseBooking").findOneByOrFail({ organizationId: "organization-a", bookingId: "rollback-hold" })).toMatchObject({ status: "HOLD" });
    expect(await dataSource.getRepository("ReserbaseOccurrence").findOneByOrFail({ organizationId: "organization-a", occurrenceId: "rollback-occurrence" })).toMatchObject({ reservedQuantity: 2 });
    expect(await dataSource.getRepository("ReserbaseAuditEntry").count()).toBe(0);
    expect(await dataSource.getRepository("ReserbaseOutboxRecord").count()).toBe(0);
  });
});
