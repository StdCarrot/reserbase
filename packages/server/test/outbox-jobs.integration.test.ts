import type {
  MaintenanceJobStore,
  OutboxClaimedRecord,
  OutboxStore,
} from "@reserbase/core";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createDatabaseNamespace, createReserbaseDataSourceConfiguration, createTypeOrmOutboxRepository, createTypeOrmTenancyRepositories } from "@reserbase/typeorm";
import {
  JobPermanentError,
  JobTransientError,
  createAuditRetentionMaintenanceHandler,
  createCalendarSyncCleanupHandler,
  createExpiredHoldCleanupHandler,
  createJobRegistry,
  createJobRunner,
  createOccurrenceTemplateMaterializationHandler,
} from "../src/index.js";
import { absoluteJobDeadline } from "../src/jobs/job-deadline.js";

const open = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of open) if (dataSource.isInitialized) await dataSource.destroy();
  open.clear();
});

async function fixture() {
  const namespace = createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "jobs_" });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({ type: "better-sqlite3", database: ":memory:", entities: [...configuration.entities], migrations: [...configuration.migrations] });
  open.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  await createTypeOrmTenancyRepositories(dataSource).systemOrganizations.insert({
    organizationId: "organization-a",
    displayName: "Organization A",
    state: "ACTIVE",
  });
  return dataSource;
}

async function append(dataSource: DataSource, eventId: string, attemptLimit = 3, jobId = "test.delivery") {
  await dataSource.transaction((manager) => createTypeOrmOutboxRepository(dataSource, manager).append({
    schemaVersion: 1,
    eventId,
    eventType: "booking.created",
    scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
    aggregate: { type: "booking", id: `booking-${eventId}` },
    payload: { status: "PENDING" },
    jobId,
    attemptLimit,
  }));
}

describe("bounded leased job runtime", () => {
  test("rejects a lease shorter than the deadline before a direct claim", async () => {
    const claim = vi.fn(async () => []);
    const handler = vi.fn(async () => undefined);
    const runner = createJobRunner({
      outboxStore: { claim } as unknown as OutboxStore,
      registry: createJobRegistry([{
        jobId: "test.delivery",
        run: handler,
      }]),
    });
    const input = {
      jobId: "test.delivery",
      batchSize: 1,
      attemptLimit: 1,
      deadlineMilliseconds: 1_001,
      leaseDurationSeconds: 1,
      leaseOwner: "worker",
    };

    await expect(runner.runOnce(input)).rejects.toThrow(/lease.*deadline/i);
    expect(claim).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();

    await expect(runner.runOnce({
      ...input,
      deadlineMilliseconds: 1_000,
    })).resolves.toMatchObject({ claimed: 0 });
    expect(claim).toHaveBeenCalledTimes(1);
  });

  test("passes the reserved handler cutoff in the execution context", async () => {
    const now = Date.parse("2026-07-29T00:00:00.000Z");
    const deadlineAt = now + 1_000;
    const event: OutboxClaimedRecord = {
      schemaVersion: 1,
      eventId: "cutoff",
      eventType: "cutoff.checked",
      scope: { kind: "SYSTEM", organizationId: null },
      aggregate: { type: "cutoff", id: "cutoff" },
      payload: {},
      jobId: "test.delivery",
      attemptLimit: 1,
      occurredAt: new Date(now).toISOString(),
      availableAt: new Date(now).toISOString(),
      createdAt: new Date(now).toISOString(),
      state: "LEASED",
      attemptCount: 1,
      cycleAttemptCount: 1,
      leaseOwner: "worker",
      leaseToken: "lease-token",
      leaseExpiresAt: new Date(now + 1_000).toISOString(),
      completedAt: null,
      attemptNumber: 1,
    };
    const complete = vi.fn(async () => ({
      ...event,
      state: "COMPLETED" as const,
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      completedAt: new Date(now).toISOString(),
    }));
    const observedDeadline = vi.fn();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await expect(createJobRunner({
        [absoluteJobDeadline]: deadlineAt,
        outboxStore: {
          claim: vi.fn(async () => [event]),
          complete,
        } as unknown as OutboxStore,
        registry: createJobRegistry([{
          jobId: "test.delivery",
          async run(_event, context) {
            observedDeadline(context.deadlineAt);
          },
        }]),
      }).runOnce({
        jobId: "test.delivery",
        batchSize: 1,
        attemptLimit: 1,
        deadlineMilliseconds: 1_000,
        leaseDurationSeconds: 1,
        leaseOwner: "worker",
      })).resolves.toMatchObject({ succeeded: 1 });
    } finally {
      clock.mockRestore();
    }
    expect(observedDeadline).toHaveBeenCalledWith(
      new Date(now + 800).toISOString(),
    );
    expect(complete).toHaveBeenCalledTimes(1);
  });

  test("executes only committed events and completes their lease", async () => {
    const dataSource = await fixture();
    await expect(dataSource.transaction(async (manager) => {
      await createTypeOrmOutboxRepository(dataSource, manager).append({
        schemaVersion: 1,
        eventId: "rolled-back",
        eventType: "booking.created",
        scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
        aggregate: { type: "booking", id: "booking-rollback" },
        payload: {},
        jobId: "test.delivery",
        attemptLimit: 3,
      });
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    await append(dataSource, "committed");
    await append(dataSource, "other-job", 3, "test.other");
    const delivered: string[] = [];
    const registry = createJobRegistry([{
      jobId: "test.delivery",
      run(event: OutboxClaimedRecord) { delivered.push(event.eventId); return Promise.resolve(); },
    }]);
    const result = await createJobRunner({
      outboxStore: createTypeOrmOutboxRepository(dataSource),
      registry,
    }).runOnce({ jobId: "test.delivery", batchSize: 10, attemptLimit: 3, deadlineMilliseconds: 5_000, leaseDurationSeconds: 30, leaseOwner: "worker-a" });
    expect(delivered).toEqual(["committed"]);
    expect(result).toEqual({ claimed: 1, succeeded: 1, retried: 0, deadLettered: 0, timedOut: false });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({ eventId: "other-job" }))
      .resolves.toMatchObject({ state: "AVAILABLE", attemptCount: 0 });
  });

  test("classifies safe failures and applies exponential retry before dead-letter", async () => {
    const dataSource = await fixture();
    await append(dataSource, "retrying", 2);
    let calls = 0;
    const registry = createJobRegistry([{
      jobId: "test.delivery",
      run() {
        calls += 1;
        throw calls === 1
          ? new JobTransientError("API_KEY_raw-provider-secret", "authorization Bearer raw-provider-secret")
          : new JobPermanentError("REJECTED", "smtpPassword=permanent-provider-secret");
      },
    }]);
    const runner = createJobRunner({ outboxStore: createTypeOrmOutboxRepository(dataSource), registry });
    const first = await runner.runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 2, deadlineMilliseconds: 5_000, leaseDurationSeconds: 30, leaseOwner: "worker-a" });
    expect(first.retried).toBe(1);
    await expect(runner.runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 2, deadlineMilliseconds: 5_000, leaseDurationSeconds: 30, leaseOwner: "worker-too-early" }))
      .resolves.toMatchObject({ claimed: 0 });
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { eventId: "retrying" },
      { availableAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    const second = await runner.runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 2, deadlineMilliseconds: 5_000, leaseDurationSeconds: 30, leaseOwner: "worker-b" });
    expect(second.deadLettered).toBe(1);
    const attempts = await createTypeOrmOutboxRepository(dataSource).listAttempts("retrying");
    expect(attempts.map(({ classification, errorCode, outcome }) => ({ classification, errorCode, outcome }))).toEqual([
      { classification: "TRANSIENT", errorCode: "CLASSIFIED_TRANSIENT_JOB_ERROR", outcome: "RETRY" },
      { classification: "PERMANENT", errorCode: "CLASSIFIED_PERMANENT_JOB_ERROR", outcome: "DEAD_LETTER" },
    ]);
    expect(attempts.map(({ errorMessage }) => errorMessage)).toEqual([
      "The job failed with a classified transient error.",
      "The job failed with a classified permanent error.",
    ]);
    expect(JSON.stringify(attempts)).not.toContain("raw-provider-secret");
  });

  test("dead-letters an available event before dispatch when the host attempt limit is lowered", async () => {
    const dataSource = await fixture();
    await append(dataSource, "lowered-host-limit", 3);
    const dispatched: string[] = [];
    const runner = createJobRunner({
      outboxStore: createTypeOrmOutboxRepository(dataSource),
      registry: createJobRegistry([{
        jobId: "test.delivery",
        run(event) {
          dispatched.push(event.eventId);
          if (event.eventId === "permanent-failure") {
            throw new JobPermanentError("REJECTED", "permanent failure");
          }
          throw new JobTransientError("TEMPORARY", "retry later");
        },
      }]),
    });
    await expect(runner.runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 3, deadlineMilliseconds: 5_000, leaseDurationSeconds: 30, leaseOwner: "worker-first" }))
      .resolves.toMatchObject({ claimed: 1, retried: 1 });
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { eventId: "lowered-host-limit" },
      { availableAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    await append(dataSource, "permanent-failure");
    const loweredLimit = {
      jobId: "test.delivery",
      batchSize: 2,
      attemptLimit: 1,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 30,
      leaseOwner: "worker-lowered",
    };
    await expect(runner.runOnce(loweredLimit))
      .resolves.toMatchObject({ claimed: 1, succeeded: 0, retried: 0, deadLettered: 2 });
    await expect(runner.runOnce(loweredLimit))
      .resolves.toMatchObject({ claimed: 0, deadLettered: 0 });
    expect(dispatched).toEqual(["lowered-host-limit", "permanent-failure"]);
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({ eventId: "lowered-host-limit" }))
      .resolves.toMatchObject({ state: "DEAD_LETTER", attemptCount: 1, cycleAttemptCount: 1 });
  });

  test("preserves only library-owned unregistered-job error metadata", async () => {
    const dataSource = await fixture();
    await append(dataSource, "unregistered-job", 1);
    await expect(createJobRunner({
      outboxStore: createTypeOrmOutboxRepository(dataSource),
      registry: createJobRegistry([]),
    }).runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 1, deadlineMilliseconds: 5_000, leaseDurationSeconds: 30, leaseOwner: "worker" }))
      .resolves.toMatchObject({ deadLettered: 1 });
    await expect(createTypeOrmOutboxRepository(dataSource).listAttempts("unregistered-job"))
      .resolves.toMatchObject([{
        errorCode: "JOB_NOT_REGISTERED",
        errorMessage: "The outbox job is not registered.",
        outcome: "DEAD_LETTER",
      }]);
  });

  test("enforces hard ceilings without claiming work", async () => {
    const store = { claim: vi.fn() } as unknown as OutboxStore;
    const runner = createJobRunner({ outboxStore: store, registry: createJobRegistry([]) });
    await expect(runner.runOnce({ jobId: "job", batchSize: 101, attemptLimit: 1, deadlineMilliseconds: 1, leaseDurationSeconds: 1, leaseOwner: "worker" })).rejects.toThrow(/batch/);
    expect(store.claim).not.toHaveBeenCalled();
  });

  test("applies the total deadline while an outbox claim never settles", async () => {
    const store = {
      claim: vi.fn(() => new Promise(() => undefined)),
    } as unknown as OutboxStore;
    const runner = createJobRunner({ outboxStore: store, registry: createJobRegistry([]) });
    const startedAt = Date.now();
    await expect(runner.runOnce({ jobId: "job", batchSize: 1, attemptLimit: 1, deadlineMilliseconds: 25, leaseDurationSeconds: 1, leaseOwner: "worker" }))
      .rejects.toMatchObject({ code: "JOB_DEADLINE_EXCEEDED" });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(store.claim).toHaveBeenCalledTimes(1);
  });

  test("does not spend an attempt on an unstarted batch tail", async () => {
    const dataSource = await fixture();
    await append(dataSource, "a-timeout", 1);
    await append(dataSource, "b-tail", 1);
    const calls: string[] = [];
    const store = createTypeOrmOutboxRepository(dataSource);
    const runner = createJobRunner({
      outboxStore: store,
      registry: createJobRegistry([{
        jobId: "test.delivery",
        async run(event, { signal }) {
          calls.push(event.eventId);
          if (event.eventId === "a-timeout") {
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          }
        },
      }]),
    });
    const input = {
      jobId: "test.delivery", batchSize: 2, attemptLimit: 1,
      deadlineMilliseconds: 250, leaseDurationSeconds: 30, leaseOwner: "worker",
    };
    await expect(runner.runOnce(input)).resolves.toMatchObject({ timedOut: true });
    expect(calls).toEqual(["a-timeout"]);
    await expect(store.listAttempts("b-tail")).resolves.toEqual([]);
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { state: "LEASED" },
      { leaseExpiresAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    await expect(runner.runOnce({ ...input, leaseOwner: "recovery" })).resolves.toMatchObject({
      claimed: 1, succeeded: 1, deadLettered: 1,
    });
    expect(calls).toEqual(["a-timeout", "b-tail"]);
    await expect(store.listAttempts("a-timeout")).resolves.toMatchObject([{
      attemptNumber: 1, outcome: "DEAD_LETTER", errorCode: "LEASE_EXPIRED",
    }]);
    await expect(store.listAttempts("b-tail")).resolves.toMatchObject([{ attemptNumber: 1, outcome: "SUCCEEDED" }]);
  });

  test("keeps the lease when a late handler ignores abort and prevents overlap until lease expiry", async () => {
    const dataSource = await fixture();
    await append(dataSource, "never-settles");
    let releaseLateHandler!: () => void;
    const lateHandler = new Promise<void>((resolve) => { releaseLateHandler = resolve; });
    let calls = 0;
    const runner = createJobRunner({
      outboxStore: createTypeOrmOutboxRepository(dataSource),
      registry: createJobRegistry([{
        jobId: "test.delivery",
        run() {
          calls += 1;
          return calls === 1 ? lateHandler : Promise.resolve();
        },
      }]),
    });
    const startedAt = Date.now();
    await expect(runner.runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 3, deadlineMilliseconds: 250, leaseDurationSeconds: 30, leaseOwner: "deadline-worker" }))
      .resolves.toMatchObject({ claimed: 1, retried: 0, timedOut: true });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({ eventId: "never-settles" }))
      .resolves.toMatchObject({ state: "LEASED", attemptCount: 1, leaseOwner: "deadline-worker" });
    await expect(createTypeOrmOutboxRepository(dataSource).listAttempts("never-settles"))
      .resolves.toMatchObject([{ completedAt: null, errorCode: null, outcome: "STARTED" }]);
    await expect(runner.runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 3, deadlineMilliseconds: 500, leaseDurationSeconds: 30, leaseOwner: "overlap-worker" }))
      .resolves.toMatchObject({ claimed: 0 });
    expect(calls).toBe(1);
    releaseLateHandler();
    await Promise.resolve();
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({ eventId: "never-settles" }))
      .resolves.toMatchObject({ state: "LEASED", attemptCount: 1 });
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { eventId: "never-settles" },
      { leaseExpiresAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    await expect(runner.runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 3, deadlineMilliseconds: 500, leaseDurationSeconds: 30, leaseOwner: "recovery-worker" }))
      .resolves.toMatchObject({ claimed: 1, succeeded: 1 });
    expect(calls).toBe(2);
  });

  test("keeps the lease when completion is late and never calls retry with an uncertain outcome", async () => {
    const dataSource = await fixture();
    await append(dataSource, "late-complete");
    const actual = createTypeOrmOutboxRepository(dataSource);
    let releaseComplete!: () => void;
    const completeGate = new Promise<void>((resolve) => { releaseComplete = resolve; });
    const retry = vi.fn(actual.retry.bind(actual));
    const complete = vi.fn(async (identity: Parameters<OutboxStore["complete"]>[0]) => {
      await completeGate;
      return actual.complete(identity);
    });
    const store: OutboxStore = { ...actual, complete, retry };
    const runner = createJobRunner({
      outboxStore: store,
      registry: createJobRegistry([{ jobId: "test.delivery", async run() {} }]),
    });
    await expect(runner.runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 3, deadlineMilliseconds: 250, leaseDurationSeconds: 30, leaseOwner: "complete-worker" }))
      .rejects.toMatchObject({ code: "JOB_DEADLINE_EXCEEDED" });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({ eventId: "late-complete" }))
      .resolves.toMatchObject({ state: "LEASED", attemptCount: 1, leaseOwner: "complete-worker" });
    await expect(createJobRunner({
      outboxStore: actual,
      registry: createJobRegistry([{ jobId: "test.delivery", async run() {} }]),
    }).runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 3, deadlineMilliseconds: 500, leaseDurationSeconds: 30, leaseOwner: "overlap-worker" }))
      .resolves.toMatchObject({ claimed: 0 });
    releaseComplete();
    await vi.waitFor(async () => {
      await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({ eventId: "late-complete" }))
        .resolves.toMatchObject({ state: "COMPLETED", attemptCount: 1 });
    });
  });

  test("keeps the lease when completion fails before the deadline", async () => {
    const dataSource = await fixture();
    await append(dataSource, "failed-complete");
    const actual = createTypeOrmOutboxRepository(dataSource);
    const retry = vi.fn(actual.retry.bind(actual));
    const complete = vi.fn(async () => {
      throw new Error("uncertain completion result");
    });
    const store = { ...actual, complete, retry } as OutboxStore;
    const runner = createJobRunner({
      outboxStore: store,
      registry: createJobRegistry([{ jobId: "test.delivery", async run() {} }]),
    });

    await expect(runner.runOnce({ jobId: "test.delivery", batchSize: 1, attemptLimit: 3, deadlineMilliseconds: 5_000, leaseDurationSeconds: 30, leaseOwner: "complete-worker" }))
      .rejects.toThrow("uncertain completion result");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({ eventId: "failed-complete" }))
      .resolves.toMatchObject({ state: "LEASED", attemptCount: 1, leaseOwner: "complete-worker" });
    await expect(actual.listAttempts("failed-complete"))
      .resolves.toMatchObject([{ completedAt: null, errorCode: null, outcome: "STARTED" }]);
  });
});

describe("bounded maintenance handlers", () => {
  test("pass explicit bounded policy inputs to separate persistence port", async () => {
    const store: MaintenanceJobStore = {
      expireBookingHolds: vi.fn(async () => ({ affected: 1, hasMore: false })),
      materializeOccurrences: vi.fn(async () => ({ affected: 2, hasMore: false })),
      deleteCalendarTombstones: vi.fn(async () => ({ affected: 3, hasMore: false })),
      deleteAuditAndIdempotencyRecords: vi.fn(async () => ({ affected: 4, hasMore: false })),
    };
    await createExpiredHoldCleanupHandler({ store, batchSize: 25 }).run();
    await createOccurrenceTemplateMaterializationHandler({ store, batchSize: 20, forwardWindowSeconds: 86_400 }).run();
    await createCalendarSyncCleanupHandler({ store, batchSize: 15, retentionSeconds: 604_800 }).run();
    await createAuditRetentionMaintenanceHandler({ store, auditRetentionSeconds: 2_592_000, idempotencyRetentionSeconds: 86_400, batchSize: 10 }).run();
    expect(store.expireBookingHolds).toHaveBeenCalledWith({ batchSize: 25 });
    expect(store.materializeOccurrences).toHaveBeenCalledWith({ batchSize: 20, forwardWindowSeconds: 86_400 });
    expect(store.deleteCalendarTombstones).toHaveBeenCalledWith({ batchSize: 15, retentionSeconds: 604_800 });
    expect(store.deleteAuditAndIdempotencyRecords).toHaveBeenCalledWith({ auditRetentionSeconds: 2_592_000, idempotencyRetentionSeconds: 86_400, batchSize: 10 });
  });
});
