import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  executeContentionCommand,
  type ContentionFixture,
} from "../../../packages/testing/src/release/contention.js";

import { runBookingInterruption } from "./interruption.js";

interface InterruptionHost {
  origin(): string;
  readonly directory: string;
  processId(): number;
  interrupt(): Promise<void>;
  replace(): Promise<void>;
}

export function contentionInterruption(fixture: ContentionFixture, host: InterruptionHost): NonNullable<ContentionFixture["interrupt"]> {
  return async (id) => {
    const idempotencyKey = `stage-six-${id}-${randomUUID()}`;
    const request = { ...fixture.primary.command, idempotencyKey };
    const evidence = await runBookingInterruption({
      phase: id === "CC-07" ? "BEFORE_COMMIT" : "AFTER_COMMIT",
      directory: host.directory,
      idempotencyKey,
      request: () => executeContentionCommand(host.origin(), request),
      async snapshot() {
        const { databaseInstant, ...state } = await fixture.inspect();
        return state;
      },
      assertCommitted(before, after, response) {
        assert.equal(response.status, 201);
        assert(response.body !== null && typeof response.body === "object");
        assert("bookingId" in response.body && typeof response.body.bookingId === "string");
        const bookingId = response.body.bookingId;
        assert("status" in response.body && typeof response.body.status === "string");
        const booked = after.bookings.find((item) => item.bookingId === bookingId);
        assert(booked, "recovered HTTP response did not identify the committed booking");
        assert.equal(booked.status, response.body.status);
        assert.equal(after.bookings.length, before.bookings.length + 1);
        assert.equal(after.auditTargets.length, before.auditTargets.length + 1);
        assert.equal(after.outboxTargets.length, before.outboxTargets.length + 1);
        assert.equal(after.idempotencyKeys.length, before.idempotencyKeys.length + 1);
        assert(after.auditTargets.includes(bookingId));
        assert(after.outboxTargets.includes(bookingId));
        const allocations = after.allocations.filter((item) => item.bookingId === bookingId);
        assert.equal(allocations.length, fixture.primary.expectedAllocations.length);
        for (const expected of fixture.primary.expectedAllocations) {
          assert(allocations.some((item) => (
            item.requirementId === expected.requirementId
            && expected.targetIds.includes(item.targetId)
            && item.quantity === expected.quantity
          )), "recovered booking lacks its expected allocation");
        }
        for (const occurrence of after.occurrences) {
          if (occurrence.capacity !== null) {
            assert(occurrence.reserved !== null && occurrence.reserved >= 0 && occurrence.reserved <= occurrence.capacity);
          }
          if (occurrence.occurrenceId === booked.occurrenceId && occurrence.reserved !== null) {
            const previous = before.occurrences.find((item) => item.occurrenceId === occurrence.occurrenceId);
            assert.equal(occurrence.reserved, (previous?.reserved ?? 0) + booked.partySize);
          }
        }
      },
      processId: () => host.processId(),
      interruptHost: () => host.interrupt(),
      replaceHost: () => host.replace(),
    });
    return {
      publicState: {
        status: evidence.response.status,
        bookingId: (evidence.response.body as { bookingId: string }).bookingId,
        phase: evidence.phase,
        workerProcessId: evidence.workerProcessId,
        replacementProcessId: evidence.replacementProcessId,
      },
      persistedState: {
        before: evidence.before,
        atRestart: evidence.atRestart,
        after: evidence.after,
      },
    };
  };
}
