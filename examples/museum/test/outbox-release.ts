import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  startOwnedProcess,
  usingCleanup,
  type ReleaseScenarioCase,
  type ReleaseScenarioContext,
} from "@reserbase/testing";
import { readDatabaseTime } from "@reserbase/typeorm";

import { runBookingInterruption } from "../../shared/test/interruption.js";
import { fixedAdmission, museumRequest, preparedMuseum, runMuseumJob } from "./release-fixture.js";

const deliveryJob = "delivery.booking-domain-event";
type LeaseReport = Readonly<{ eventId: string; leaseExpiresAt: string; pid: number }>;
const leaseWorker = fileURLToPath(new URL("./lease-worker.mjs", import.meta.url));

async function stopAfterClaim(context: ReleaseScenarioContext, eventId: string) {
  const reportPath = join(context.interruptionDirectories[0]!, "lease-reached.json");
  const worker = await startOwnedProcess({
    command: process.execPath,
    args: [leaseWorker],
    cwd: dirname(leaseWorker),
    environment: { ...context.env, RESERBASE_MUSEUM_LEASE_REPORT: reportPath },
    processSignalHandling: "caller",
    temporaryPaths: [reportPath, reportPath + ".tmp"],
  });
  return usingCleanup(async () => {
    let observed: LeaseReport | undefined;
    await worker.waitUntilReady(async () => {
      try {
        observed = JSON.parse(await readFile(reportPath, "utf8")) as LeaseReport;
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }, { description: "museum delivery worker lease", timeoutMs: 10_000 });
    assert(observed);
    assert.equal(observed.eventId, eventId);
    assert.equal(observed.pid, worker.pid);
    assert(Number.isFinite(Date.parse(observed.leaseExpiresAt)));
    return observed;
  }, [() => worker.close()]);
}

async function runMuseumOutbox(context: ReleaseScenarioContext) {
  const { dataSource, manager } = preparedMuseum(context);
  const organizationId = manager.organizationId;
  const bookings = dataSource.getRepository("ReserbaseBooking");
  const events = dataSource.getRepository("ReserbaseOutboxRecord");
  const attempts = dataSource.getRepository("ReserbaseOutboxAttempt");
  const occurrences = dataSource.getRepository("ReserbaseOccurrence");
  async function snapshot() {
    const [bookingRows, eventRows, occurrenceRows, auditCount, idempotencyCount, notificationCount, webhookCount] = await Promise.all([
      bookings.find({ where: { organizationId }, order: { bookingId: "ASC" } }),
      events.find({ where: { organizationId }, order: { eventId: "ASC" } }),
      occurrences.find({ where: { organizationId }, order: { occurrenceId: "ASC" } }),
      dataSource.getRepository("ReserbaseAuditEntry").countBy({ organizationId }),
      dataSource.getRepository("ReserbaseIdempotencyRecord").countBy({ organizationId }),
      dataSource.getRepository("ReserbaseNotificationDelivery").countBy({ organizationId }),
      dataSource.getRepository("ReserbaseWebhookDelivery").countBy({ organizationId }),
    ]);
    return {
      bookings: bookingRows.map(({ bookingId, status }) => ({ bookingId, status })),
      events: eventRows.map(({ eventId, aggregateId, state }) => ({ eventId, aggregateId, state })),
      occurrences: occurrenceRows.map(({ occurrenceId, reservedQuantity }) => ({ occurrenceId, reservedQuantity })),
      auditCount, idempotencyCount, notificationCount, webhookCount,
    };
  }

  function interrupted(phase: "BEFORE_COMMIT" | "AFTER_COMMIT") {
    const idempotencyKey = `cx06-${randomUUID()}`;
    return runBookingInterruption({
      phase,
      directory: context.interruptionDirectories[0]!,
      idempotencyKey,
      request: () => museumRequest(context, "/bookings", {
        method: "POST", body: fixedAdmission("scheduled-visit", 1), key: idempotencyKey,
      }),
      snapshot,
      assertCommitted(before, after, response) {
        assert.equal(response.status, 201);
        assert(response.body !== null && typeof response.body === "object" && "bookingId" in response.body);
        const bookingId = response.body.bookingId;
        assert.equal(typeof bookingId, "string");
        assert.equal(after.bookings.length, before.bookings.length + 1);
        assert.equal(after.events.length, before.events.length + 1);
        assert.equal(after.auditCount, before.auditCount + 1);
        assert.equal(after.idempotencyCount, before.idempotencyCount + 1);
        assert(after.events.some((record) => record.aggregateId === bookingId && record.state === "AVAILABLE"));
        const reserved = (state: Awaited<ReturnType<typeof snapshot>>) => state.occurrences
          .find(({ occurrenceId }) => occurrenceId === "scheduled-visit")?.reservedQuantity;
        assert.equal(Number(reserved(after)), Number(reserved(before)) + 1);
      },
      processId: () => context.originProcessId(0),
      interruptHost: () => context.interruptOrigin(0),
      replaceHost: () => context.replaceOrigin(0),
    });
  }

  const rolledBack = await interrupted("BEFORE_COMMIT");
  assert.equal(rolledBack.atRestart.bookings.length, 0);
  assert.equal(rolledBack.atRestart.events.length, 0);
  assert.equal(rolledBack.atRestart.notificationCount, 0);
  assert.equal(rolledBack.atRestart.webhookCount, 0);

  const first = await runMuseumJob(context, deliveryJob);
  assert(first.kind === "DELIVERY_OUTBOX" && first.claimed === 1 && first.succeeded === 1);
  const committed = await interrupted("AFTER_COMMIT");
  const bookingId = (committed.response.body as { bookingId: string }).bookingId;
  const outbox = await events.findOneByOrFail({ organizationId, aggregateId: bookingId, jobId: deliveryJob });
  assert.equal(outbox.state, "AVAILABLE");
  const eventId = String(outbox.eventId);
  const stopped = await stopAfterClaim(context, eventId);
  const leased = await events.findOneByOrFail({ eventId });
  assert.equal(leased.state, "LEASED");
  assert.equal(String(leased.leaseOwner), "museum-interrupted-worker");
  const expiresAt = Date.parse(stopped.leaseExpiresAt);
  const timeout = AbortSignal.timeout(5_000);
  while ((await readDatabaseTime(dataSource.manager)).getTime() <= expiresAt) {
    await delay(25, undefined, { signal: timeout });
  }
  const recovered = await runMuseumJob(context, deliveryJob);
  assert(recovered.kind === "DELIVERY_OUTBOX" && recovered.claimed === 1 && recovered.succeeded === 1);
  const noRedelivery = await runMuseumJob(context, deliveryJob);
  assert(noRedelivery.kind === "DELIVERY_OUTBOX" && noRedelivery.claimed === 0 && noRedelivery.succeeded === 0);
  const final = await events.findOneByOrFail({ eventId });
  assert.equal(final.state, "COMPLETED");
  const history = await attempts.find({ where: { eventId }, order: { attemptNumber: "ASC" } });
  assert.deepEqual(history.map(({ outcome, errorCode }) => [outcome, errorCode ?? null]), [
    ["RETRY", "LEASE_EXPIRED"], ["SUCCEEDED", null],
  ]);
  const booking = await museumRequest(context, `/bookings/${bookingId}`);
  assert.equal(booking.status, 200);
  assert.equal(booking.body.bookingId, bookingId);
  assert.equal(booking.body.status, "CONFIRMED");
  const settled = await snapshot();
  assert.deepEqual(settled.bookings, committed.after.bookings);
  assert.deepEqual(settled.occurrences, committed.after.occurrences);
  assert.equal(settled.auditCount, committed.after.auditCount);
  assert.equal(settled.idempotencyCount, committed.after.idempotencyCount);
  context.record({
    publicState: { bookingId, bookingStatus: booking.body.status, recovered: recovered.succeeded, redelivered: noRedelivery.succeeded },
    persistedState: {
      rollback: rolledBack.atRestart,
      commit: committed.atRestart,
      eventId, outboxState: final.state,
      outcomes: history.map(({ outcome, errorCode }) => ({ outcome, errorCode })),
      checkoutProcessIds: [rolledBack.workerProcessId, committed.workerProcessId, committed.replacementProcessId],
      deliveryProcessId: stopped.pid,
    },
    locale: "en",
    timeZone: "UTC",
  });
}

export const museumOutboxScenarios: readonly ReleaseScenarioCase[] = [
  { id: "CX-06", surface: "headless", run: runMuseumOutbox },
  { id: "CX-06", surface: "contention", run: runMuseumOutbox },
];
