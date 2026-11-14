import {
  createReserbase,
  type MaintenanceJobStore,
  type OutboxStore,
  type ProbeResult,
  type ReserbaseConfig,
} from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmMaintenanceJobRepository,
  createTypeOrmOutboxRepository,
  readDatabaseTime,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  AUDIT_RETENTION_MAINTENANCE_JOB_ID,
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  CALENDAR_SYNC_CLEANUP_JOB_ID,
  EXPIRED_HOLD_CLEANUP_JOB_ID,
  OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID,
  createBookingDomainDeliveryHandler,
  createBoundedJobExecution,
  createJobRegistry,
  createReserbaseServer,
  createSmtpNotificationDeliveryEffect,
} from "../src/index.js";
import { absoluteJobDeadline } from "../src/jobs/job-deadline.js";

const open = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of open) {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
  open.clear();
});

function coreInstance() {
  const available: ProbeResult = { components: [] };
  const config: ReserbaseConfig = {
    authAdapter: {
      managementCapabilities: [],
      async resolve() { return { principal: { kind: "anonymous" }, permissions: [] }; },
      async revokeSession() {},
    },
    requestEnvironment: {
      async resolve() { return { locale: "en", timeZone: "UTC", requestId: "job-entry" }; },
    },
    healthProbe: { async check() { return available; } },
    readinessProbe: { async check() { return available; } },
  };
  return createReserbase(config);
}

function uninitializedDataSource() {
  const namespace = createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "job_entry_" });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  open.add(dataSource);
  return dataSource;
}

describe("public bounded one-shot job execution", () => {
  test("observes persisted outbox backlog and delivery failure through the bounded job entry", async () => {
    const dataSource = uninitializedDataSource();
    await dataSource.initialize();
    await dataSource.runMigrations();
    const outbox = createTypeOrmOutboxRepository(dataSource);
    for (const eventId of ["private-failed-event", "private-waiting-event"]) {
      await outbox.append({
        schemaVersion: 1,
        eventId,
        eventType: "booking.created",
        scope: { kind: "SYSTEM", organizationId: null },
        aggregate: { type: "booking", id: "private-booking" },
        payload: { reference: "private-payload" },
        jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
        attemptLimit: 1,
      });
    }
    const now = await readDatabaseTime(dataSource.manager);
    const records = dataSource.getRepository("ReserbaseOutboxRecord");
    await records.update({ eventId: "private-waiting-event" }, {
      createdAt: new Date(now.getTime() - 60_000),
      availableAt: new Date(now.getTime() + 60_000),
    });
    const recorded: Array<{ name: string; value: number }> = [];
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource,
      diagnostics: {
        async metrics(sample: { name: string; value: number }) {
          recorded.push(sample);
          throw new Error("sink unavailable");
        },
      },
      jobExecution: {
        delivery: {
          outboxStore: () => outbox,
          registry: createJobRegistry([createBookingDomainDeliveryHandler({
            effects: [createSmtpNotificationDeliveryEffect({
              async handle() { throw new Error("private-recipient"); },
            })],
          })]),
        },
      },
    });
    const input = {
      kind: "DELIVERY_OUTBOX" as const,
      jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
      batchSize: 2,
      attemptLimit: 1,
      deadlineMilliseconds: 2_000,
      leaseDurationSeconds: 5,
      leaseOwner: "private-worker",
    };
    await expect(server.jobExecution!.runOnce(input)).resolves.toMatchObject({
      claimed: 1, deadLettered: 1,
    });
    await expect(server.jobExecution!.runOnce(input)).resolves.toMatchObject({
      claimed: 0, deadLettered: 0,
    });
    const values = (metricName: string) => recorded
      .filter(({ name }) => name === metricName)
      .map(({ value }) => value);
    const ages = values("outbox.oldest_age");
    expect(ages).toHaveLength(2);
    expect(Math.min(...ages)).toBeGreaterThanOrEqual(60_000);
    expect(values("outbox.dead_letter_count")).toEqual([1, 1]);
    expect(values("notification.failure")).toEqual([1]);
    expect(JSON.stringify(recorded)).not.toContain("private-");
  });

  test("rejects a lease shorter than the deadline before public side effects", async () => {
    let initialized = false;
    const dataSource = {
      get isInitialized() { return initialized; },
    };
    const initializeDataSource = vi.fn(async () => {
      initialized = true;
      return dataSource;
    });
    const claim = vi.fn(async () => []);
    const handler = vi.fn(async () => undefined);
    const outboxStore = vi.fn(() => ({ claim } as unknown as OutboxStore));
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource,
      initializeDataSource,
      jobExecution: {
        delivery: {
          outboxStore,
          registry: createJobRegistry([{
            jobId: "delivery.booking-domain-event",
            run: handler,
          }]),
        },
      },
    });
    const input = {
      kind: "DELIVERY_OUTBOX" as const,
      jobId: "delivery.booking-domain-event",
      batchSize: 1,
      attemptLimit: 1,
      deadlineMilliseconds: 1_001,
      leaseDurationSeconds: 1,
      leaseOwner: "worker",
    };

    await expect(server.jobExecution!.runOnce(input)).rejects.toThrow(
      /lease.*deadline/i,
    );
    expect(initializeDataSource).not.toHaveBeenCalled();
    expect(outboxStore).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();

    await expect(server.jobExecution!.runOnce({
      ...input,
      deadlineMilliseconds: 1_000,
    })).resolves.toMatchObject({ claimed: 0 });
    expect(initializeDataSource).toHaveBeenCalledTimes(1);
    expect(outboxStore).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  test("rejects every malformed public input before initialization or store factories", async () => {
    let initialized = false;
    const dataSource = {
      get isInitialized() { return initialized; },
    };
    const initializeDataSource = vi.fn(async () => {
      initialized = true;
      return dataSource;
    });
    const maintenanceStore = vi.fn(() => ({
      expireBookingHolds: vi.fn(),
      materializeOccurrences: vi.fn(),
      deleteCalendarTombstones: vi.fn(),
      deleteAuditAndIdempotencyRecords: vi.fn(),
    } as unknown as MaintenanceJobStore));
    const outboxStore = vi.fn(() => ({
      claim: vi.fn(),
    } as unknown as OutboxStore));
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource,
      initializeDataSource,
      jobExecution: {
        maintenanceStore,
        delivery: {
          outboxStore,
          registry: createJobRegistry([]),
        },
      },
    });
    const maintenance = {
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 1,
      deadlineMilliseconds: 500,
    } as const;
    const delivery = {
      kind: "DELIVERY_OUTBOX",
      jobId: "delivery.booking-domain-event",
      batchSize: 1,
      attemptLimit: 1,
      deadlineMilliseconds: 500,
      leaseDurationSeconds: 30,
      leaseOwner: "worker",
    } as const;
    const malformed: readonly unknown[] = [
      null,
      { kind: "UNKNOWN", deadlineMilliseconds: 500 },
      { ...maintenance, extra: true },
      { ...maintenance, batchSize: 101 },
      { ...maintenance, deadlineMilliseconds: 60_001 },
      { ...maintenance, jobId: "maintenance.unknown" },
      {
        ...maintenance,
        jobId: OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID,
        forwardWindowSeconds: 366 * 24 * 3_600 + 1,
      },
      {
        ...maintenance,
        jobId: CALENDAR_SYNC_CLEANUP_JOB_ID,
        retentionSeconds: 10 * 366 * 24 * 3_600 + 1,
      },
      {
        ...maintenance,
        jobId: AUDIT_RETENTION_MAINTENANCE_JOB_ID,
        auditRetentionSeconds: 10 * 366 * 24 * 3_600 + 1,
        idempotencyRetentionSeconds: 86_400,
      },
      { ...delivery, extra: true },
      { ...delivery, jobId: "" },
      { ...delivery, jobId: "x".repeat(129) },
      { ...delivery, batchSize: 101 },
      { ...delivery, attemptLimit: 101 },
      { ...delivery, deadlineMilliseconds: 60_001 },
      { ...delivery, leaseDurationSeconds: 3_601 },
      { ...delivery, leaseOwner: "" },
      { ...delivery, leaseOwner: "x".repeat(129) },
    ];

    for (const input of malformed) {
      await expect(server.jobExecution!.runOnce(input as never)).rejects.toBeInstanceOf(TypeError);
    }
    expect(initializeDataSource).not.toHaveBeenCalled();
    expect(maintenanceStore).not.toHaveBeenCalled();
    expect(outboxStore).not.toHaveBeenCalled();
  });

  test("shares lazy DataSource initialization and invokes all four maintenance paths once", async () => {
    const dataSource = uninitializedDataSource();
    const initializeDataSource = vi.fn(async () => {
      if (!dataSource.isInitialized) {
        await dataSource.initialize();
        await dataSource.runMigrations();
      }
      return dataSource;
    });
    const calls: string[] = [];
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource,
      initializeDataSource,
      jobExecution: {
        maintenanceStore(initialized) {
          expect(initialized.isInitialized).toBe(true);
          const actual = createTypeOrmMaintenanceJobRepository(initialized, {
            actorPrincipalId: "maintenance-principal",
          });
          return {
            expireBookingHolds(input) { calls.push(EXPIRED_HOLD_CLEANUP_JOB_ID); return actual.expireBookingHolds(input); },
            materializeOccurrences(input) { calls.push(OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID); return actual.materializeOccurrences(input); },
            deleteCalendarTombstones(input) { calls.push(CALENDAR_SYNC_CLEANUP_JOB_ID); return actual.deleteCalendarTombstones(input); },
            deleteAuditAndIdempotencyRecords(input) { calls.push(AUDIT_RETENTION_MAINTENANCE_JOB_ID); return actual.deleteAuditAndIdempotencyRecords(input); },
          } satisfies MaintenanceJobStore;
        },
      },
    });

    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 10,
      deadlineMilliseconds: 5_000,
    })).resolves.toMatchObject({ jobId: EXPIRED_HOLD_CLEANUP_JOB_ID, affected: 0 });
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID,
      batchSize: 10,
      deadlineMilliseconds: 5_000,
      forwardWindowSeconds: 86_400,
    })).resolves.toMatchObject({ jobId: OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID, affected: 0 });
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: CALENDAR_SYNC_CLEANUP_JOB_ID,
      batchSize: 10,
      deadlineMilliseconds: 5_000,
      retentionSeconds: 86_400,
    })).resolves.toMatchObject({ jobId: CALENDAR_SYNC_CLEANUP_JOB_ID, affected: 0 });
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: AUDIT_RETENTION_MAINTENANCE_JOB_ID,
      batchSize: 10,
      deadlineMilliseconds: 5_000,
      auditRetentionSeconds: 86_400,
      idempotencyRetentionSeconds: 86_400,
    })).resolves.toMatchObject({ jobId: AUDIT_RETENTION_MAINTENANCE_JOB_ID, affected: 0 });

    expect(calls).toEqual([
      EXPIRED_HOLD_CLEANUP_JOB_ID,
      OCCURRENCE_TEMPLATE_MATERIALIZATION_JOB_ID,
      CALENDAR_SYNC_CLEANUP_JOB_ID,
      AUDIT_RETENTION_MAINTENANCE_JOB_ID,
    ]);
    expect(initializeDataSource).toHaveBeenCalledTimes(1);
  });

  test("enforces exact maintenance inputs and hard ceilings before invoking a store", async () => {
    const dataSource = { isInitialized: true };
    const store: MaintenanceJobStore = {
      expireBookingHolds: vi.fn(async () => ({ affected: 1, hasMore: true })),
      materializeOccurrences: vi.fn(async () => ({ affected: 0, hasMore: false })),
      deleteCalendarTombstones: vi.fn(async () => ({ affected: 0, hasMore: false })),
      deleteAuditAndIdempotencyRecords: vi.fn(async () => ({ affected: 0, hasMore: false })),
    };
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource,
      jobExecution: { maintenanceStore: () => store },
    });
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 101,
      deadlineMilliseconds: 500,
    })).rejects.toThrow(/batch/i);
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 1,
      deadlineMilliseconds: 60_001,
    })).rejects.toThrow(/deadline/i);
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 1,
      deadlineMilliseconds: 500,
      attemptLimit: 999,
    } as never)).rejects.toThrow(/invalid fields/i);
    expect(store.expireBookingHolds).not.toHaveBeenCalled();

    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 1,
      deadlineMilliseconds: 100,
    })).resolves.toEqual({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      affected: 1,
      hasMore: true,
      timedOut: false,
    });
    expect(store.expireBookingHolds).toHaveBeenCalledTimes(1);
  });

  test("returns at the maintenance deadline when the store never settles", async () => {
    const store = {
      expireBookingHolds: vi.fn(() => new Promise(() => undefined)),
      materializeOccurrences: vi.fn(),
      deleteCalendarTombstones: vi.fn(),
      deleteAuditAndIdempotencyRecords: vi.fn(),
    } as unknown as MaintenanceJobStore;
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource: { isInitialized: true },
      jobExecution: { maintenanceStore: () => store },
    });
    const startedAt = Date.now();
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 1,
      deadlineMilliseconds: 25,
    })).rejects.toMatchObject({ code: "JOB_DEADLINE_EXCEEDED" });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(store.expireBookingHolds).toHaveBeenCalledTimes(1);
  });

  test("starts the absolute deadline before a lazy initializer that never settles", async () => {
    const maintenanceStore = vi.fn();
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource: { isInitialized: false },
      initializeDataSource: () => new Promise(() => undefined),
      jobExecution: { maintenanceStore },
    });
    const startedAt = Date.now();
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 1,
      deadlineMilliseconds: 25,
    })).rejects.toMatchObject({ code: "JOB_DEADLINE_EXCEEDED" });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(maintenanceStore).not.toHaveBeenCalled();
  });

  test("keeps the public absolute deadline while an outbox claim never settles", async () => {
    const claim = vi.fn(() => new Promise(() => undefined));
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource: { isInitialized: true },
      jobExecution: {
        delivery: {
          outboxStore: () => ({ claim } as unknown as OutboxStore),
          registry: createJobRegistry([]),
        },
      },
    });
    const startedAt = Date.now();
    await expect(server.jobExecution?.runOnce({
      kind: "DELIVERY_OUTBOX",
      jobId: "delivery.booking-domain-event",
      batchSize: 1,
      attemptLimit: 1,
      deadlineMilliseconds: 25,
      leaseDurationSeconds: 1,
      leaseOwner: "worker",
    })).rejects.toMatchObject({ code: "JOB_DEADLINE_EXCEEDED" });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  test("does not start a store operation after the supplied absolute deadline", async () => {
    const store: MaintenanceJobStore = {
      expireBookingHolds: vi.fn(async () => ({ affected: 0, hasMore: false })),
      materializeOccurrences: vi.fn(async () => ({ affected: 0, hasMore: false })),
      deleteCalendarTombstones: vi.fn(async () => ({ affected: 0, hasMore: false })),
      deleteAuditAndIdempotencyRecords: vi.fn(async () => ({ affected: 0, hasMore: false })),
    };
    const execution = createBoundedJobExecution({
      maintenanceStore: store,
      [absoluteJobDeadline]: Date.now() - 1,
    });
    await expect(execution.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 1,
      deadlineMilliseconds: 5_000,
    })).rejects.toMatchObject({ code: "JOB_DEADLINE_EXCEEDED" });
    expect(store.expireBookingHolds).not.toHaveBeenCalled();
  });

  test("accepts a resolving PromiseLike maintenance store factory", async () => {
    const store: MaintenanceJobStore = {
      expireBookingHolds: vi.fn(async () => ({ affected: 1, hasMore: false })),
      materializeOccurrences: vi.fn(async () => ({ affected: 0, hasMore: false })),
      deleteCalendarTombstones: vi.fn(async () => ({ affected: 0, hasMore: false })),
      deleteAuditAndIdempotencyRecords: vi.fn(async () => ({ affected: 0, hasMore: false })),
    };
    const promisedStore: PromiseLike<MaintenanceJobStore> = Promise.resolve(store);
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource: { isInitialized: true },
      jobExecution: { maintenanceStore: () => promisedStore },
    });
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 1,
      deadlineMilliseconds: 500,
    })).resolves.toMatchObject({ affected: 1, timedOut: false });
    expect(store.expireBookingHolds).toHaveBeenCalledTimes(1);
  });

  test("times out a never-settling PromiseLike maintenance store factory before the job thunk", async () => {
    const job = vi.fn();
    const store = {
      expireBookingHolds: job,
      materializeOccurrences: vi.fn(),
      deleteCalendarTombstones: vi.fn(),
      deleteAuditAndIdempotencyRecords: vi.fn(),
    } as unknown as MaintenanceJobStore;
    const maintenanceStore = vi.fn(async () => {
      await new Promise<void>(() => undefined);
      return store;
    });
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource: { isInitialized: true },
      jobExecution: { maintenanceStore },
    });
    await expect(server.jobExecution?.runOnce({
      kind: "MAINTENANCE",
      jobId: EXPIRED_HOLD_CLEANUP_JOB_ID,
      batchSize: 1,
      deadlineMilliseconds: 25,
    })).rejects.toMatchObject({ code: "JOB_DEADLINE_EXCEEDED" });
    expect(maintenanceStore).toHaveBeenCalledTimes(1);
    expect(job).not.toHaveBeenCalled();
  });

  test("times out a never-settling PromiseLike delivery store factory before claim", async () => {
    const claim = vi.fn();
    const store = { claim } as unknown as OutboxStore;
    const outboxStore = vi.fn(async () => {
      await new Promise<void>(() => undefined);
      return store;
    });
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource: { isInitialized: true },
      jobExecution: {
        delivery: { outboxStore, registry: createJobRegistry([]) },
      },
    });
    await expect(server.jobExecution?.runOnce({
      kind: "DELIVERY_OUTBOX",
      jobId: "delivery.booking-domain-event",
      batchSize: 1,
      attemptLimit: 1,
      deadlineMilliseconds: 25,
      leaseDurationSeconds: 1,
      leaseOwner: "worker",
    })).rejects.toMatchObject({ code: "JOB_DEADLINE_EXCEEDED" });
    expect(outboxStore).toHaveBeenCalledTimes(1);
    expect(claim).not.toHaveBeenCalled();
  });

  test("keeps delivery outbox execution explicitly separate and validates its ceilings", async () => {
    const claim = vi.fn(async () => []);
    const outboxStore = { claim } as unknown as OutboxStore;
    const server = createReserbaseServer({
      core: coreInstance(),
      dataSource: { isInitialized: true },
      jobExecution: {
        delivery: {
          outboxStore: () => outboxStore,
          registry: createJobRegistry([]),
        },
      },
    });
    const valid = {
      kind: "DELIVERY_OUTBOX" as const,
      jobId: "delivery.booking-domain-event",
      batchSize: 1,
      attemptLimit: 1,
      deadlineMilliseconds: 500,
      leaseDurationSeconds: 1,
      leaseOwner: "worker",
    };
    for (const [override, message] of [
      [{ batchSize: 101 }, /batch/i],
      [{ attemptLimit: 101 }, /attempt/i],
      [{ deadlineMilliseconds: 60_001 }, /deadline/i],
      [{ leaseDurationSeconds: 3_601 }, /lease/i],
    ] as const) {
      await expect(server.jobExecution?.runOnce({ ...valid, ...override }))
        .rejects.toThrow(message);
    }
    await expect(server.jobExecution?.runOnce({ ...valid, extra: true } as never))
      .rejects.toThrow(/invalid fields/i);
    expect(claim).not.toHaveBeenCalled();
    await expect(server.jobExecution?.runOnce(valid)).resolves.toEqual({
      kind: "DELIVERY_OUTBOX",
      jobId: "delivery.booking-domain-event",
      claimed: 0,
      succeeded: 0,
      retried: 0,
      deadLettered: 0,
      timedOut: false,
    });
    expect(claim).toHaveBeenCalledTimes(1);
  });
});
