import {
  createNotificationAudiencePlan,
  createNotificationSafeFailureMetadata,
  type NotificationAudienceResolver,
  type NotificationDelivery,
  type NotificationDeliveryIdentity,
  type NotificationDeliveryPlanInput,
  type NotificationDeliveryStore,
  type NotificationSafeFailureMetadata,
  type NotificationTemplateStore,
  type OutboxClaimedRecord,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import {
  createNotificationHandler,
  SmtpTransportError,
  type SmtpMessage,
} from "../src/index.js";

function claimedEvent(eventType = "booking.created"): OutboxClaimedRecord {
  return Object.freeze({
    schemaVersion: 1,
    eventId: "event-handler-1",
    eventType,
    scope: Object.freeze({
      kind: "ORGANIZATION" as const,
      organizationId: "organization-a",
    }),
    aggregate: Object.freeze({ type: "booking", id: "booking-a" }),
    payload: Object.freeze({}),
    jobId: "delivery.booking-domain-event",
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

function audience(): NotificationAudienceResolver {
  return {
    async resolve(event) {
      return createNotificationAudiencePlan({
        eventId: event.eventId,
        organizationId: event.organizationId,
        recipients: ["recipient-1", "recipient-2"].map((stableRecipientId) => ({
          organizationId: event.organizationId,
          stableRecipientId,
          address: `${stableRecipientId}@example.test`,
          userLocale: "en",
          organizationLocale: "ko",
          values: { aggregateId: event.aggregateId },
        })),
      });
    },
  };
}

const noTemplates: NotificationTemplateStore = {
  async findActive() { return null; },
};

function memoryStore(log: string[] = []) {
  const deliveries = new Map<string, NotificationDelivery>();
  let failNextDeliveredWrite = false;
  const row = (
    planned: NotificationDeliveryPlanInput["deliveries"][number],
    existing?: NotificationDelivery,
  ): NotificationDelivery => Object.freeze({
    ...planned,
    state: existing?.state ?? "PENDING",
    attemptCount: existing?.attemptCount ?? 0,
    deliveredAt: existing?.deliveredAt ?? null,
    failureCode: existing?.failureCode ?? (planned.renderFailure ? "SMTP_TEMPLATE_INVALID" : null),
    failureMessage: existing?.failureMessage ?? null,
    createdAt: existing?.createdAt ?? "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
  });
  const identityRow = (identity: NotificationDeliveryIdentity) => {
    const found = deliveries.get(identity.deliveryId);
    if (
      found === undefined
      || found.organizationId !== identity.organizationId
      || found.eventId !== identity.eventId
    ) throw new TypeError("Delivery identity crossed its boundary.");
    return found;
  };
  const store: NotificationDeliveryStore = {
    async findPreparedPlan(input) {
      log.push("find");
      const prepared = [...deliveries.values()].filter((delivery) => (
        delivery.organizationId === input.organizationId
        && delivery.eventId === input.eventId
      ));
      return prepared.length === 0 ? null : prepared;
    },
    async preparePlan(input) {
      log.push(`prepare:${input.deliveries.length}`);
      for (const planned of input.deliveries) {
        deliveries.set(planned.deliveryId, row(planned, deliveries.get(planned.deliveryId)));
      }
      return input.deliveries.map((planned) => deliveries.get(planned.deliveryId)!);
    },
    async beginAttempt(identity) {
      log.push(`begin:${identity.deliveryId}`);
      const current = identityRow(identity);
      const changed = Object.freeze({
        ...current,
        attemptCount: current.attemptCount + 1,
      });
      deliveries.set(identity.deliveryId, changed);
      return changed;
    },
    async markDelivered(identity) {
      log.push(`delivered:${identity.deliveryId}`);
      if (failNextDeliveredWrite) {
        failNextDeliveredWrite = false;
        throw new Error("simulated persistence interruption");
      }
      const current = identityRow(identity);
      const changed = Object.freeze({
        ...current,
        state: "DELIVERED" as const,
        deliveredAt: "2026-07-29T00:00:01.000Z",
      });
      deliveries.set(identity.deliveryId, changed);
      return changed;
    },
    async markFailed(identity, failure) {
      log.push(`failed:${failure.code}`);
      const current = identityRow(identity);
      const changed = Object.freeze({
        ...current,
        failureCode: failure.code,
        failureMessage: failure.message,
      });
      deliveries.set(identity.deliveryId, changed);
      return changed;
    },
  };
  return {
    deliveries,
    store,
    failNextDeliveredWrite() { failNextDeliveredWrite = true; },
  };
}

describe("notification handler contract", () => {
  test("prepares the complete plan before any network call and marks deliveries", async () => {
    const log: string[] = [];
    const persistence = memoryStore(log);
    const sent: SmtpMessage[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    const controller = new AbortController();
    const handler = createNotificationHandler({
      audienceResolver: audience(),
      templateStore: noTemplates,
      deliveryStore: persistence.store,
      transport: {
        async send(message, options) {
          log.push(`send:${message.deliveryId}`);
          sent.push(message);
          signals.push(options?.signal);
          return { accepted: true };
        },
      },
    });

    await expect(handler.handle(claimedEvent(), {
      signal: controller.signal,
    })).resolves.toEqual({
      selected: true,
      planned: 2,
      delivered: 2,
      skipped: 0,
    });
    expect(log.slice(0, 2)).toEqual(["find", "prepare:2"]);
    expect(log.findIndex((entry) => entry.startsWith("send:")))
      .toBeGreaterThan(log.indexOf("prepare:2"));
    expect(sent).toHaveLength(2);
    expect(signals).toEqual([controller.signal, controller.signal]);
    expect(sent[0]?.messageId).toBe(
      `<${sent[0]?.deliveryId}@delivery.reserbase.invalid>`,
    );
  });

  test("skips delivered recipients and reuses the stable Message-ID after a post-send interruption", async () => {
    const persistence = memoryStore();
    persistence.failNextDeliveredWrite();
    const sent: string[] = [];
    const handler = createNotificationHandler({
      audienceResolver: audience(),
      templateStore: noTemplates,
      deliveryStore: persistence.store,
      transport: {
        async send(message) {
          sent.push(message.messageId);
          return { accepted: true };
        },
      },
    });

    await expect(handler.handle(claimedEvent())).rejects.toThrow(
      /persistence interruption/u,
    );
    await expect(handler.handle(claimedEvent())).resolves.toMatchObject({
      delivered: 1,
      skipped: 1,
    });
    await expect(handler.handle(claimedEvent())).resolves.toMatchObject({
      delivered: 0,
      skipped: 2,
    });
    expect(sent[0]).toBe(sent[2]);
    expect(new Set(sent)).toHaveLength(2);
  });

  test("retries a prepared plan from its frozen snapshot after the active template changes", async () => {
    const persistence = memoryStore();
    const resolve = vi.fn(audience().resolve);
    let revision = 1;
    const findActive = vi.fn<NotificationTemplateStore["findActive"]>(async (input) => ({
      organizationId: input.organizationId,
      templateId: "template-booking-created-en",
      eventType: input.eventType,
      locale: input.locale,
      revision,
      lifecycleState: "ACTIVE",
      subject: `Revision ${revision} {{aggregateId}}`,
      text: `Revision ${revision} {{aggregateId}}`,
      html: null,
    }));
    let failNext = true;
    const subjects: string[] = [];
    const handler = createNotificationHandler({
      audienceResolver: { resolve },
      templateStore: { findActive },
      deliveryStore: persistence.store,
      transport: {
        async send(message) {
          subjects.push(message.subject);
          if (failNext) {
            failNext = false;
            throw new SmtpTransportError("SMTP_CONNECTION_FAILED");
          }
          return { accepted: true };
        },
      },
    });

    await expect(handler.handle(claimedEvent())).rejects.toMatchObject({
      failure: { code: "SMTP_CONNECTION_FAILED" },
    });
    revision = 2;
    await expect(handler.handle(claimedEvent())).resolves.toMatchObject({
      delivered: 1,
      skipped: 1,
    });

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(findActive).toHaveBeenCalledTimes(2);
    expect(subjects).toEqual([
      "Revision 1 booking-a",
      "Revision 1 booking-a",
      "Revision 1 booking-a",
    ]);
  });

  test.each(["rendering value", "stored template"] as const)(
    "freezes a safe outcome for one invalid %s and sends the other recipient",
    async (invalid) => {
      const persistence = memoryStore();
      const handler = createNotificationHandler({
        audienceResolver: {
          async resolve(event) {
            const plan = await audience().resolve(event);
            return createNotificationAudiencePlan({
              ...plan,
              recipients: plan.recipients.map((recipient, index) => ({
                ...recipient,
                userLocale: index === 0 ? "en" : "de",
                values: index === 0 ? { heading: "" } : { heading: "Booking update" },
              })),
            });
          },
        },
        templateStore: {
          async findActive(input) {
            return {
              ...input,
              templateId: "custom",
              revision: 1,
              lifecycleState: "ACTIVE",
              subject: invalid === "stored template" && input.locale === "en" ? "" : "{{heading}}",
              text: "Your booking was updated.",
              html: null,
            };
          },
        },
        deliveryStore: persistence.store,
        transport: {
          async send(message) {
            expect(message.to).toBe("recipient-2@example.test");
            return { accepted: true };
          },
        },
      });
      await expect(handler.handle(claimedEvent())).resolves.toMatchObject({
        planned: 2, delivered: 1, skipped: 1,
      });
      expect([...persistence.deliveries.values()]).toEqual([
        expect.objectContaining({ stableRecipientId: "recipient-1", failureCode: "SMTP_TEMPLATE_INVALID", attemptCount: 0 }),
        expect.objectContaining({ stableRecipientId: "recipient-2", state: "DELIVERED" }),
      ]);
    },
  );

  test("delivers to a later SMTP recipient when an earlier recipient fails", async () => {
    const persistence = memoryStore();
    const handler = createNotificationHandler({
      audienceResolver: audience(),
      templateStore: noTemplates,
      deliveryStore: persistence.store,
      transport: {
        async send(message) {
          if (message.to === "recipient-1@example.test") throw new Error("SMTP failure");
          return { accepted: true };
        },
      },
    });
    await expect(handler.handle(claimedEvent())).rejects.toBeInstanceOf(SmtpTransportError);
    await expect(persistence.store.findPreparedPlan({
      organizationId: "organization-a", eventId: "event-handler-1",
    })).resolves.toEqual([
      expect.objectContaining({ stableRecipientId: "recipient-1", failureCode: "SMTP_CONNECTION_FAILED" }),
      expect.objectContaining({ stableRecipientId: "recipient-2", state: "DELIVERED" }),
    ]);
  });

  test("persists only safe failure metadata and throws a credential-free error", async () => {
    const failures: NotificationSafeFailureMetadata[] = [];
    const persistence = memoryStore();
    const store: NotificationDeliveryStore = {
      ...persistence.store,
      async markFailed(identity, failure) {
        failures.push(failure);
        return persistence.store.markFailed(identity, failure);
      },
    };
    const handler = createNotificationHandler({
      audienceResolver: audience(),
      templateStore: noTemplates,
      deliveryStore: store,
      transport: {
        async send() {
          throw new Error("socket failed with credential secret-password");
        },
      },
    });

    let rejected: unknown;
    try {
      await handler.handle(claimedEvent());
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(SmtpTransportError);
    expect(String(rejected)).not.toContain("secret-password");
    expect(failures).toEqual([
      createNotificationSafeFailureMetadata("SMTP_CONNECTION_FAILED"),
      createNotificationSafeFailureMetadata("SMTP_CONNECTION_FAILED"),
    ]);
  });

  test("does nothing for unrelated events", async () => {
    const persistence = memoryStore();
    const resolve = vi.fn(audience().resolve);
    const send = vi.fn(async () => ({ accepted: true as const }));
    const handler = createNotificationHandler({
      audienceResolver: { resolve },
      templateStore: noTemplates,
      deliveryStore: persistence.store,
      transport: { send },
    });
    await expect(handler.handle(claimedEvent("payment.captured"))).resolves.toEqual({
      selected: false,
      planned: 0,
      delivered: 0,
      skipped: 0,
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
