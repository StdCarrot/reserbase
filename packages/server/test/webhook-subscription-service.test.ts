import {
  createApplicationResult,
  requireOrganizationContext,
  type AuditAppendInput,
  type WebhookDelivery,
  type WebhookSecretReference,
  type WebhookSubscription,
  type WebhookSubscriptionManagementStore,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import {
  createWebhookSubscriptionOperationServices,
  type OrganizationMutationInput,
} from "../src/index.js";

const context = requireOrganizationContext({
  principal: { kind: "principal", principalId: "principal-a" },
  organizationId: "organization-a",
  locale: "en",
  timeZone: "UTC",
  permissions: [],
  requestId: "request-a",
});

function fixture(options: Readonly<{ failAuditAction?: string }> = {}) {
  const subscriptions = new Map<string, WebhookSubscription>();
  const deliveries: WebhookDelivery[] = [];
  const row = (
    input: Readonly<{
      subscriptionId: string;
      endpointUrl: string;
      eventTypes: readonly string[];
      currentSecret: WebhookSecretReference;
    }>,
    existing?: WebhookSubscription,
  ): WebhookSubscription => Object.freeze({
    organizationId: "organization-a",
    subscriptionId: input.subscriptionId,
    endpointUrl: input.endpointUrl,
    eventTypes: Object.freeze([...input.eventTypes]),
    state: existing?.state ?? "ACTIVE",
    currentSecret: input.currentSecret,
    previousSecret: existing?.previousSecret ?? null,
    previousSecretValidUntil: existing?.previousSecretValidUntil ?? null,
    createdAt: existing?.createdAt ?? "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
    disabledAt: existing?.disabledAt ?? null,
  });
  const repository: WebhookSubscriptionManagementStore = {
    async create(_scope, input) {
      const created = row(input);
      subscriptions.set(input.subscriptionId, created);
      return created;
    },
    async findById(_scope, subscriptionId) {
      return subscriptions.get(subscriptionId) ?? null;
    },
    async update(_scope, input) {
      const existing = subscriptions.get(input.subscriptionId)!;
      const updated = row({ ...input, currentSecret: existing.currentSecret }, existing);
      subscriptions.set(input.subscriptionId, updated);
      return updated;
    },
    async disable(_scope, subscriptionId) {
      const existing = subscriptions.get(subscriptionId)!;
      const disabled = Object.freeze({
        ...existing,
        state: "DISABLED" as const,
        disabledAt: "2026-07-29T00:00:00.000Z",
      });
      subscriptions.set(subscriptionId, disabled);
      return disabled;
    },
    async rotateSecret(_scope, input) {
      const existing = subscriptions.get(input.subscriptionId)!;
      const rotated = Object.freeze({
        ...existing,
        currentSecret: input.secret,
        previousSecret: existing.currentSecret,
        previousSecretValidUntil: input.previousSecretValidUntil,
      });
      subscriptions.set(input.subscriptionId, rotated);
      return rotated;
    },
    async inspect() { return deliveries; },
    async findActiveForEvent() { return [...subscriptions.values()]; },
  };
  const stored: Array<Readonly<{
    organizationId: string;
    subscriptionId: string;
    version: number;
    secret: string;
  }>> = [];
  const removed: string[] = [];
  const secrets = {
    async store(input: typeof stored[number]) {
      stored.push(input);
      return Object.freeze({
        reference: `external-reference-${input.version}`,
        keyId: "envelope-key-a",
        version: input.version,
      });
    },
    async resolve() { throw new Error("not used"); },
    async remove(input: Readonly<{ reference: string }>) {
      removed.push(input.reference);
    },
  };
  const auditEntries: AuditAppendInput[] = [];
  const mutationInputs: OrganizationMutationInput[] = [];
  const enqueued: Array<Readonly<{ eventId: string; subscriptionId: string }>> = [];
  const generatedSecrets = [
    `whsec_${"a".repeat(43)}`,
    `whsec_${"b".repeat(43)}`,
  ];
  const audit: import("@reserbase/core").AuditStore = {
      async append(_context, input) {
        if (input.action === options.failAuditAction) throw new Error("Audit unavailable");
        auditEntries.push(input);
        return {
          ...input,
          organizationId: "organization-a",
          actorPrincipalId: "principal-a",
          requestId: "request-a",
          timestamp: "2026-07-29T00:00:00.000Z",
        };
      },
      async list() { return []; },
  };
  const service = createWebhookSubscriptionOperationServices({
    repository,
    secrets,
    async issuanceTransaction(run) {
      const before = new Map(subscriptions);
      try {
        return await run({ repository, audit });
      } catch (error) {
        subscriptions.clear();
        for (const [id, subscription] of before) subscriptions.set(id, subscription);
        throw error;
      }
    },
    mutations: {
      async execute(_context, input) {
        mutationInputs.push(input);
        const payload = await input.run();
        return createApplicationResult({
          category: input.category,
          payload: input.category === "EMPTY" ? null : payload,
        });
      },
    },
    tests: {
      async enqueue(input) {
        const value = Object.freeze({
          eventId: input.eventId,
          subscriptionId: input.subscriptionId,
        });
        enqueued.push(value);
        return value;
      },
    },
    generateSecret: () => generatedSecrets.shift()!,
    clock: () => new Date("2026-07-29T00:00:00.000Z"),
  });
  return {
    auditEntries,
    enqueued,
    mutationInputs,
    removed,
    repository,
    service: service.webhookSubscription,
    stored,
    subscriptions,
  };
}

describe("webhook subscription operation service", () => {
  test.each(["create", "rotate"] as const)("rolls back webhook %s when its audit append fails", async (kind) => {
    const state = fixture({
      failAuditAction: kind === "create"
        ? "webhook.subscription.created"
        : "webhook.subscription.secret-rotated",
    });
    const input = {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/reserbase",
      eventTypes: ["booking.created"],
    };
    if (kind === "create") {
      await expect(state.service.create(context, input)).rejects.toThrow("Audit unavailable");
      expect(state.subscriptions.size).toBe(0);
      expect(state.removed).toEqual(["external-reference-1"]);
      return;
    }
    await state.service.create(context, input);
    await expect(state.service.rotate(context, {
      subscriptionId: input.subscriptionId,
      overlapSeconds: 60,
    })).rejects.toThrow("Audit unavailable");
    expect(state.subscriptions.get(input.subscriptionId)?.currentSecret.version).toBe(1);
    expect(state.removed).toEqual(["external-reference-2"]);
  });

  test("returns create and rotation secrets once while repositories see only references", async () => {
    const state = fixture();
    const created = await state.service.create(context, {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/reserbase",
      eventTypes: ["booking.created"],
    });
    expect(created).toMatchObject({
      resource: {
        subscriptionId: "subscription-a",
        signingVersion: 1,
      },
      secret: `whsec_${"a".repeat(43)}`,
    });
    expect(JSON.stringify(created.resource)).not.toContain("external-reference");
    expect(state.subscriptions.get("subscription-a")).toMatchObject({
      currentSecret: { reference: "external-reference-1", version: 1 },
    });
    expect(state.stored[0]).toMatchObject({
      secret: `whsec_${"a".repeat(43)}`,
    });

    const rotated = await state.service.rotate(context, {
      subscriptionId: "subscription-a",
      overlapSeconds: 3_600,
    });
    expect(rotated).toMatchObject({
      resource: {
        signingVersion: 2,
        previousSigningValidUntil: "2026-07-29T01:00:00.000Z",
      },
      secret: `whsec_${"b".repeat(43)}`,
    });
    expect(state.subscriptions.get("subscription-a")).toMatchObject({
      currentSecret: { reference: "external-reference-2" },
      previousSecret: { reference: "external-reference-1" },
    });
    expect(state.auditEntries.map(({ action }) => action)).toEqual([
      "webhook.subscription.created",
      "webhook.subscription.secret-rotated",
    ]);
  });

  test("rejects idempotency for one-time issuance and requires it for test delivery", async () => {
    const state = fixture();
    await expect(state.service.create(context, {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/reserbase",
      eventTypes: ["booking.created"],
      idempotencyKey: "must-not-store-secret",
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_NOT_SUPPORTED" });
    await state.service.create(context, {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/reserbase",
      eventTypes: ["booking.created"],
    });
    await expect(state.service.test(context, {
      subscriptionId: "subscription-a",
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REQUIRED" });
    const tested = await state.service.test(context, {
      subscriptionId: "subscription-a",
      idempotencyKey: "webhook-test-key",
    });
    expect(tested).toMatchObject({
      category: "ACCEPTED",
      payload: {
        eventId: expect.stringMatching(/^[a-f0-9]{64}$/u),
        subscriptionId: "subscription-a",
      },
    });
    const eventId = (tested.payload as Readonly<{ eventId: string }>).eventId;
    expect(state.enqueued).toEqual([{
      eventId,
      subscriptionId: "subscription-a",
    }]);
    expect(state.mutationInputs.at(-1)).toMatchObject({
      operationId: "webhookSubscription.test",
      action: "webhook.subscription.test-requested",
      idempotencyKey: "webhook-test-key",
    });
  });

  test("uses HTTP-neutral mutation and inspection results without exposing secret storage", async () => {
    const state = fixture();
    await state.service.create(context, {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/original",
      eventTypes: ["booking.created"],
    });
    await expect(state.service.update(context, {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/changed",
      eventTypes: ["booking.cancelled"],
      idempotencyKey: "update-key",
    })).resolves.toMatchObject({
      category: "VALUE",
      payload: { endpointUrl: "https://hooks.example.test/changed" },
    });
    await expect(state.service.read(context, "subscription-a"))
      .resolves.toMatchObject({ payload: { signingVersion: 1 } });
    await expect(state.service.inspect(context, "subscription-a"))
      .resolves.toEqual({ category: "VALUE", payload: [] });
    await expect(state.service.disable(context, {
      subscriptionId: "subscription-a",
      idempotencyKey: "disable-key",
    })).resolves.toEqual({ category: "EMPTY", payload: null });

    expect(state.mutationInputs.map(({ operationId }) => operationId)).toEqual([
      "webhookSubscription.update",
      "webhookSubscription.disable",
    ]);
    const serialized = JSON.stringify({
      read: await state.service.read(context, "subscription-a"),
      inspect: await state.service.inspect(context, "subscription-a"),
    });
    expect(serialized).not.toContain("external-reference");
    expect(serialized).not.toContain("whsec_");
  });

  test("removes an externally stored secret when the database mutation fails", async () => {
    const state = fixture();
    vi.spyOn(state.repository, "create").mockRejectedValueOnce(
      new Error("simulated persistence failure"),
    );
    await expect(state.service.create(context, {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/reserbase",
      eventTypes: ["booking.created"],
    })).rejects.toThrow("simulated persistence failure");
    expect(state.removed).toEqual(["external-reference-1"]);
  });
});
