import type { OutboxClaimedRecord } from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import {
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  createBookingDomainDeliveryHandler,
  createJobRegistry,
  createSmtpNotificationDeliveryEffect,
} from "../src/index.js";

function event(): OutboxClaimedRecord {
  return Object.freeze({
    schemaVersion: 1,
    eventId: "event-notification-job",
    eventType: "booking.created",
    scope: Object.freeze({
      kind: "ORGANIZATION" as const,
      organizationId: "organization-a",
    }),
    aggregate: Object.freeze({ type: "booking", id: "booking-a" }),
    payload: Object.freeze({}),
    jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
    attemptLimit: 3,
    occurredAt: "2026-07-29T00:00:00.000Z",
    availableAt: "2026-07-29T00:00:00.000Z",
    createdAt: "2026-07-29T00:00:00.000Z",
    state: "LEASED" as const,
    attemptCount: 1,
    cycleAttemptCount: 1,
    leaseOwner: "worker",
    leaseToken: "lease-token",
    leaseExpiresAt: "2026-07-29T00:01:00.000Z",
    completedAt: null,
    attemptNumber: 1,
  });
}

describe("booking domain delivery composition", () => {
  test("registers one stable handler and runs configured effects in order", async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    const handler = createBookingDomainDeliveryHandler({
      effects: [
        {
          effectId: "notifications.smtp",
          async deliver(received, context) {
            expect(received).toBe(eventRecord);
            expect(context.signal).toBe(controller.signal);
            calls.push("smtp");
          },
        },
        {
          effectId: "notifications.webhook",
          async deliver() { calls.push("webhook"); },
        },
      ],
    });
    const registry = createJobRegistry([handler]);
    const eventRecord = event();
    const resolved = registry.resolve(BOOKING_DOMAIN_DELIVERY_JOB_ID);

    expect(registry.list()).toHaveLength(1);
    expect(resolved).toBeDefined();
    await expect(resolved!.run(eventRecord, {
      deadlineAt: "2026-07-29T00:00:30.000Z",
      signal: controller.signal,
    })).resolves.toBeUndefined();
    expect(calls).toEqual(["smtp", "webhook"]);
  });

  test("continues sibling effects and avoids repeating successful effects on retry", async () => {
    const later = vi.fn(async () => undefined);
    const completed = new Set<string>();
    const handler = createBookingDomainDeliveryHandler({
      progress: {
        async listCompleted() { return [...completed]; },
        async complete(_event, effectId) { completed.add(effectId); },
      },
      effects: [
        {
          effectId: "notifications.smtp",
          async deliver() { throw new Error("safe simulated failure"); },
        },
        { effectId: "notifications.webhook", deliver: later },
      ],
    });
    await expect(handler.run(event(), {
      deadlineAt: "2026-07-29T00:00:30.000Z",
      signal: new AbortController().signal,
    })).rejects.toThrow("safe simulated failure");
    expect(later).toHaveBeenCalledOnce();
    await expect(handler.run(event(), {
      deadlineAt: "2026-07-29T00:00:30.000Z",
      signal: new AbortController().signal,
    })).rejects.toThrow("safe simulated failure");
    expect(later).toHaveBeenCalledOnce();
  });

  test("adapts the notification handler without resetting the outer signal", async () => {
    const handle = vi.fn(async () => ({ delivered: 1 }));
    const controller = new AbortController();
    const eventRecord = event();
    const composite = createBookingDomainDeliveryHandler({
      effects: [createSmtpNotificationDeliveryEffect({ handle })],
    });
    await composite.run(eventRecord, {
      deadlineAt: "2026-07-29T00:00:30.000Z",
      signal: controller.signal,
    });
    expect(handle).toHaveBeenCalledWith(eventRecord, {
      signal: controller.signal,
      deadlineAt: "2026-07-29T00:00:30.000Z",
    });
  });

  test("supports an unconfigured optional delivery set and rejects duplicate effects", async () => {
    const optional = createBookingDomainDeliveryHandler({ effects: [] });
    await expect(optional.run(event(), {
      deadlineAt: "2026-07-29T00:00:30.000Z",
      signal: new AbortController().signal,
    })).resolves.toBeUndefined();
    expect(() => createBookingDomainDeliveryHandler({
      effects: [
        { effectId: "notifications.smtp", async deliver() {} },
        { effectId: "notifications.smtp", async deliver() {} },
      ],
    })).toThrow(/more than once/iu);
  });
});
