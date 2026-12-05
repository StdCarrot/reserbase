import {
  createWebhookFailureMetadata,
  type OutboxClaimedRecord,
  type WebhookDelivery,
  type WebhookDeliveryIdentity,
  type WebhookDeliveryStore,
  type WebhookSecretStore,
  type WebhookSubscription,
  type WebhookSubscriptionStore,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";
import { PassThrough } from "node:stream";

import {
  createWebhookHandler,
  createNodeWebhookHttpTransport,
  createWebhookNetworkPolicy,
  createWebhookSignatureHeader,
  verifyWebhookSignatureHeader,
  WebhookDeliveryError,
  type WebhookHttpRequest,
} from "../src/index.js";

function event(overrides: Partial<OutboxClaimedRecord> = {}): OutboxClaimedRecord {
  return Object.freeze({
    schemaVersion: 1,
    eventId: "event-webhook-1",
    eventType: "booking.created",
    scope: Object.freeze({
      kind: "ORGANIZATION" as const,
      organizationId: "organization-a",
    }),
    aggregate: Object.freeze({ type: "booking", id: "booking-a" }),
    payload: Object.freeze({ bookingId: "booking-a" }),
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
    ...overrides,
  });
}

function subscription(overrides: Partial<WebhookSubscription> = {}): WebhookSubscription {
  return Object.freeze({
    organizationId: "organization-a",
    subscriptionId: "subscription-a",
    endpointUrl: "https://hooks.example.test/reserbase",
    eventTypes: Object.freeze(["booking.created"]),
    state: "ACTIVE" as const,
    currentSecret: Object.freeze({
      reference: "secret-current-ref",
      keyId: "key-current",
      version: 2,
    }),
    previousSecret: Object.freeze({
      reference: "secret-previous-ref",
      keyId: "key-previous",
      version: 1,
    }),
    previousSecretValidUntil: "2026-07-29T01:00:00.000Z",
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
    disabledAt: null,
    ...overrides,
  });
}

function memoryPersistence(selectedSubscription = subscription()) {
  const deliveries = new Map<string, WebhookDelivery>();
  const subscriptions: WebhookSubscriptionStore = {
    async findActiveForEvent(input) {
      return input.organizationId === "organization-a"
        && (
          input.eventType === "booking.created"
          || (
            input.eventType === "webhook.test"
            && input.subscriptionId === selectedSubscription.subscriptionId
          )
        )
        ? [selectedSubscription]
        : [];
    },
  } as WebhookSubscriptionStore;
  const identityRow = (input: WebhookDeliveryIdentity) => {
    const found = deliveries.get(input.deliveryId);
    if (
      found === undefined
      || found.organizationId !== input.organizationId
      || found.eventId !== input.eventId
      || found.subscriptionId !== input.subscriptionId
    ) throw new TypeError("delivery scope mismatch");
    return found;
  };
  const deliveryStore: WebhookDeliveryStore = {
    async find(input) {
      return [...deliveries.values()].find((entry) => (
        entry.organizationId === input.organizationId
        && entry.eventId === input.eventId
        && entry.subscriptionId === input.subscriptionId
      )) ?? null;
    },
    async prepare(input) {
      const existing = deliveries.get(input.deliveryId);
      if (existing !== undefined) return existing;
      const created = Object.freeze({
        ...input,
        state: "PENDING" as const,
        attemptCount: 0,
        responseStatus: null,
        responseContentType: null,
        responseBytes: null,
        durationMilliseconds: null,
        failureCode: null,
        failureMessage: null,
        createdAt: "2026-07-29T00:00:00.000Z",
        updatedAt: "2026-07-29T00:00:00.000Z",
        deliveredAt: null,
      });
      deliveries.set(input.deliveryId, created);
      return created;
    },
    async beginAttempt(input) {
      const current = identityRow(input);
      const changed = Object.freeze({
        ...current,
        attemptCount: current.attemptCount + 1,
      });
      deliveries.set(input.deliveryId, changed);
      return changed;
    },
    async markDelivered(input, response) {
      const current = identityRow(input);
      const changed = Object.freeze({
        ...current,
        state: "DELIVERED" as const,
        ...response,
        failureCode: null,
        failureMessage: null,
        deliveredAt: "2026-07-29T00:00:01.000Z",
      });
      deliveries.set(input.deliveryId, changed);
      return changed;
    },
    async markFailed(input, failure) {
      const current = identityRow(input);
      const changed = Object.freeze({
        ...current,
        failureCode: failure.code,
        failureMessage: failure.message,
      });
      deliveries.set(input.deliveryId, changed);
      return changed;
    },
  };
  return { deliveries, subscriptions, deliveryStore };
}

const secrets: WebhookSecretStore = {
  async store() { throw new Error("not used"); },
  async resolve(input) {
    if (input.reference === "secret-current-ref") return "current-secret-value";
    if (input.reference === "secret-previous-ref") return "previous-secret-value";
    throw new Error("missing secret");
  },
  async remove() {},
};

describe("signed webhook delivery", () => {
  test("pins the validated address in the Node transport and returns redirects without following them", async () => {
    let options: Record<string, unknown> | undefined;
    const request = vi.fn((supplied: Record<string, unknown>, callback: (response: PassThrough) => void) => {
      options = supplied;
      const outgoing = new PassThrough();
      queueMicrotask(() => {
        const incoming = new PassThrough() as PassThrough & {
          statusCode: number;
          headers: Record<string, string>;
        };
        incoming.statusCode = 302;
        incoming.headers = {
          location: "https://restricted.example.test/next",
          "content-type": "Text/Plain; Charset=UTF-8",
        };
        callback(incoming);
        incoming.end("redirect body");
      });
      return outgoing;
    });
    const transport = createNodeWebhookHttpTransport({ request: request as never });
    await expect(transport.post({
      url: "https://hooks.example.test/reserbase?source=test",
      hostname: "hooks.example.test",
      address: "93.184.216.34",
      family: 4,
      port: 443,
      method: "POST",
      followRedirects: false,
      headers: { "content-type": "application/json" },
      body: Buffer.from("{}"),
    })).resolves.toMatchObject({ status: 302, bodyBytes: 13, contentType: "text/plain" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(options).toMatchObject({
      hostname: "hooks.example.test",
      path: "/reserbase?source=test",
      servername: "hooks.example.test",
      agent: false,
    });
    const lookup = options?.lookup as (
      hostname: string,
      options: unknown,
      callback: (error: null, address: string, family: number) => void,
    ) => void;
    const resolved = await new Promise<{ address: string; family: number }>((resolve) => {
      lookup("hooks.example.test", {}, (_error, address, family) => {
        resolve({ address, family });
      });
    });
    expect(resolved).toEqual({ address: "93.184.216.34", family: 4 });
    const resolvedAll = await new Promise<unknown>((resolve) => {
      lookup("hooks.example.test", { all: true }, (_error, entries) => {
        resolve(entries);
      });
    });
    expect(resolvedAll).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  test("continues to a responsive destination when another adapter never settles", async () => {
    const slow = subscription();
    const healthy = subscription({
      subscriptionId: "subscription-b",
      endpointUrl: "https://hooks.example.test/healthy",
    });
    const { deliveryStore, deliveries } = memoryPersistence(slow);
    const calls: string[] = [];
    const handler = createWebhookHandler({
      subscriptions: { async findActiveForEvent() { return [slow, healthy]; } },
      deliveries: deliveryStore,
      secrets,
      networkPolicy: createWebhookNetworkPolicy({
        async resolve() { return [{ address: "93.184.216.34", family: 4 }]; },
      }),
      http: {
        async post(request) {
          calls.push(request.url);
          if (request.url === slow.endpointUrl) return new Promise(() => undefined);
          return { status: 204, contentType: null, bodyBytes: 0, durationMilliseconds: 1 };
        },
      },
    });
    const deadlineAt = new Date(Date.now() + 100).toISOString();
    const outcome = handler.handle(event(), { deadlineAt });
    const timer = AbortSignal.timeout(250);
    const timeout = new Promise((resolve) => timer.addEventListener("abort", () => resolve("hung")));
    await expect(Promise.race([outcome, timeout])).rejects.toMatchObject({ failure: { code: "WEBHOOK_TIMEOUT" } });
    expect(calls).toContain(healthy.endpointUrl);
    expect([...deliveries.values()]).toEqual(expect.arrayContaining([
      expect.objectContaining({ subscriptionId: healthy.subscriptionId, state: "DELIVERED" }),
    ]));
  });

  test("signs the timestamp and exact body bytes with overlap secrets", () => {
    const body = Buffer.from('{"value":"한글","attempt":1}', "utf8");
    const changed = Buffer.from('{"value":"한글", "attempt":1}', "utf8");
    const signature = createWebhookSignatureHeader({
      timestamp: "1785283200",
      body,
      secrets: ["current-secret-value", "previous-secret-value"],
    });

    expect(signature.split(",")).toHaveLength(2);
    expect(verifyWebhookSignatureHeader({
      timestamp: "1785283200",
      body,
      secret: "current-secret-value",
      signature,
    })).toBe(true);
    expect(verifyWebhookSignatureHeader({
      timestamp: "1785283200",
      body,
      secret: "previous-secret-value",
      signature,
    })).toBe(true);
    expect(verifyWebhookSignatureHeader({
      timestamp: "1785283200",
      body: changed,
      secret: "current-secret-value",
      signature,
    })).toBe(false);
  });

  test("revalidates DNS on every attempt, denies restricted targets, and allows explicit host authorization", async () => {
    const resolve = vi.fn()
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "10.0.0.8", family: 4 }]);
    const policy = createWebhookNetworkPolicy({ resolve });
    await expect(policy.resolve("https://hooks.example.test/path"))
      .resolves.toMatchObject({ address: "93.184.216.34", family: 4 });
    await expect(policy.resolve("https://hooks.example.test/path"))
      .rejects.toMatchObject({ failure: { code: "WEBHOOK_TARGET_RESTRICTED" } });
    expect(resolve).toHaveBeenCalledTimes(2);

    const authorized = createWebhookNetworkPolicy({
      resolve: async () => [
        { address: "169.254.10.20", family: 4 as const },
      ],
      authorizeRestrictedAddress: async (input) => (
        input.hostname === "internal-hooks.example.test"
        && input.address === "169.254.10.20"
        && input.category === "LINK_LOCAL"
      ),
    });
    await expect(authorized.resolve("https://internal-hooks.example.test/hook"))
      .resolves.toMatchObject({ address: "169.254.10.20" });

    const literalResolver = vi.fn();
    const literals = createWebhookNetworkPolicy({ resolve: literalResolver });
    for (const url of [
      "https://[::1]/hook",
      "https://[fe80::1]/hook",
      "https://192.0.2.10/hook",
      "https://[2001:db8::1]/hook",
    ]) {
      await expect(literals.resolve(url)).rejects.toMatchObject({
        failure: { code: "WEBHOOK_TARGET_RESTRICTED" },
      });
    }
    expect(literalResolver).not.toHaveBeenCalled();

    await expect(createWebhookNetworkPolicy({
      resolve: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    }).resolve("https://mixed.example.test/hook")).rejects.toMatchObject({
      failure: { code: "WEBHOOK_TARGET_RESTRICTED" },
    });

    const controller = new AbortController();
    const pending = createWebhookNetworkPolicy({
      resolve: async () => new Promise(() => {}),
    }).resolve("https://pending.example.test/hook", {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      failure: { code: "WEBHOOK_ABORTED" },
    });
  });

  test("drops the previous signing secret after overlap expiry", async () => {
    const persistence = memoryPersistence(subscription({
      previousSecretValidUntil: "2026-07-28T23:59:59.000Z",
    }));
    const resolve = vi.fn(secrets.resolve);
    const requests: WebhookHttpRequest[] = [];
    const handler = createWebhookHandler({
      subscriptions: persistence.subscriptions,
      deliveries: persistence.deliveryStore,
      secrets: { ...secrets, resolve },
      networkPolicy: createWebhookNetworkPolicy({
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
      clock: () => new Date("2026-07-29T00:00:00.000Z"),
      http: {
        async post(request) {
          requests.push(request);
          return {
            status: 204,
            contentType: null,
            bodyBytes: 0,
            durationMilliseconds: 1,
          };
        },
      },
    });

    await expect(handler.handle(event())).resolves.toMatchObject({ delivered: 1 });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      reference: "secret-current-ref",
    }), expect.any(Object));
    expect(requests[0]!.headers["reserbase-webhook-signature"]?.split(","))
      .toHaveLength(1);
  });

  test("targets a test event to one subscription through the ordinary controls", async () => {
    const persistence = memoryPersistence();
    const selected = vi.spyOn(persistence.subscriptions, "findActiveForEvent");
    const requests: WebhookHttpRequest[] = [];
    const handler = createWebhookHandler({
      subscriptions: persistence.subscriptions,
      deliveries: persistence.deliveryStore,
      secrets,
      networkPolicy: createWebhookNetworkPolicy({
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
      clock: () => new Date("2026-07-29T00:00:00.000Z"),
      http: {
        async post(request) {
          requests.push(request);
          return {
            status: 204,
            contentType: null,
            bodyBytes: 0,
            durationMilliseconds: 1,
          };
        },
      },
    });
    const testEvent = event({
      eventId: "event-webhook-test",
      eventType: "webhook.test",
      aggregate: Object.freeze({
        type: "webhook-subscription",
        id: "subscription-a",
      }),
      payload: Object.freeze({ subscriptionId: "subscription-a" }),
    });

    await expect(handler.handle(testEvent)).resolves.toMatchObject({
      planned: 1,
      delivered: 1,
    });
    expect(selected).toHaveBeenCalledWith({
      organizationId: "organization-a",
      eventType: "webhook.test",
      subscriptionId: "subscription-a",
    });
    expect(requests[0]).toMatchObject({
      followRedirects: false,
      headers: {
        "reserbase-webhook-id": "event-webhook-test",
        "reserbase-webhook-type": "webhook.test",
      },
    });
  });

  test("delivers selected public events with deduplication fields and never follows redirects", async () => {
    const persistence = memoryPersistence();
    const requests: WebhookHttpRequest[] = [];
    const handler = createWebhookHandler({
      subscriptions: persistence.subscriptions,
      deliveries: persistence.deliveryStore,
      secrets,
      networkPolicy: createWebhookNetworkPolicy({
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
      clock: () => new Date("2026-07-29T00:00:00.000Z"),
      http: {
        async post(request) {
          requests.push(request);
          return Object.freeze({
            status: 204,
            contentType: null,
            bodyBytes: 0,
            durationMilliseconds: 7,
          });
        },
      },
    });

    await expect(handler.handle(event())).resolves.toEqual({
      selected: true,
      planned: 1,
      delivered: 1,
      skipped: 0,
    });
    await expect(handler.handle(event())).resolves.toMatchObject({
      delivered: 0,
      skipped: 1,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      address: "93.184.216.34",
      family: 4,
      followRedirects: false,
      headers: {
        "content-type": "application/json",
        "reserbase-webhook-id": "event-webhook-1",
        "reserbase-webhook-attempt": "1",
      },
    });
    const payload = JSON.parse(Buffer.from(requests[0]!.body).toString("utf8"));
    expect(payload).toEqual({
      id: "event-webhook-1",
      type: "booking.created",
      createdAt: "2026-07-29T00:00:00.000Z",
      attempt: 1,
      data: {
        aggregate: { type: "booking", id: "booking-a" },
        payload: { bookingId: "booking-a" },
      },
    });
    expect(requests[0]!.headers["reserbase-webhook-signature"]?.split(","))
      .toHaveLength(2);
  });

  test("delivers to later webhook subscriptions after a permanent rejection", async () => {
    const persistence = memoryPersistence();
    const requests: string[] = [];
    const handler = createWebhookHandler({
      subscriptions: {
        ...persistence.subscriptions,
        async findActiveForEvent() {
          return [
            subscription(),
            subscription({ subscriptionId: "subscription-b", endpointUrl: "https://hooks.example.test/later" }),
          ];
        },
      },
      deliveries: persistence.deliveryStore,
      secrets,
      networkPolicy: createWebhookNetworkPolicy({
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
      clock: () => new Date("2026-07-29T00:00:00.000Z"),
      http: {
        async post(request) {
          requests.push(new URL(request.url).pathname);
          return {
            status: requests.at(-1) === "/later" ? 204 : 400,
            contentType: null,
            bodyBytes: 0,
            durationMilliseconds: 1,
          };
        },
      },
    });
    await expect(handler.handle(event())).rejects.toMatchObject({
      failure: { code: "WEBHOOK_RESPONSE_REJECTED" },
    });
    expect(requests).toEqual(["/reserbase", "/later"]);
    await expect(persistence.deliveryStore.find({
      organizationId: "organization-a", eventId: "event-webhook-1", subscriptionId: "subscription-b",
    })).resolves.toMatchObject({ state: "DELIVERED", attemptCount: 1 });
  });

  test("retries a transient webhook independently of permanent and delivered destinations", async () => {
    const persistence = memoryPersistence();
    const requests: string[] = [];
    const handler = createWebhookHandler({
      subscriptions: {
        ...persistence.subscriptions,
        async findActiveForEvent() {
          return ["/permanent", "/transient", "/healthy"].map((path, index) => subscription({
            subscriptionId: `subscription-${index}`,
            endpointUrl: `https://hooks.example.test${path}`,
          }));
        },
      },
      deliveries: persistence.deliveryStore,
      secrets,
      networkPolicy: createWebhookNetworkPolicy({
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
      clock: () => new Date("2026-07-29T00:00:00.000Z"),
      http: {
        async post(request) {
          const path = new URL(request.url).pathname;
          const repeat = requests.includes(path);
          requests.push(path);
          const status = path === "/permanent" ? 410 : path === "/transient" && !repeat ? 503 : 204;
          return { status, contentType: null, bodyBytes: 0, durationMilliseconds: 1 };
        },
      },
    });
    await expect(handler.handle(event())).rejects.toMatchObject({
      failure: { classification: "TRANSIENT", code: "WEBHOOK_RESPONSE_RETRYABLE" },
    });
    await expect(handler.handle(event({ attemptNumber: 2, cycleAttemptCount: 2 }))).rejects.toMatchObject({
      failure: { classification: "PERMANENT", code: "WEBHOOK_RESPONSE_REJECTED" },
    });
    expect(requests).toEqual(["/permanent", "/transient", "/healthy", "/transient"]);
    expect([...persistence.deliveries.values()]).toMatchObject([
      { failureCode: "WEBHOOK_RESPONSE_REJECTED", attemptCount: 1 },
      { state: "DELIVERED", attemptCount: 2 },
      { state: "DELIVERED", attemptCount: 1 },
    ]);
    await expect(handler.handle(event({ attemptNumber: 3, cycleAttemptCount: 1 }))).rejects.toMatchObject({
      failure: { classification: "PERMANENT" },
    });
    expect(requests).toEqual(["/permanent", "/transient", "/healthy", "/transient", "/permanent"]);
  });

  test("classifies redirects permanently and timeouts transiently without persisting raw responses", async () => {
    const cases = [
      {
        response: { status: 302, contentType: "text/plain", bodyBytes: 200, durationMilliseconds: 2 },
        code: "WEBHOOK_REDIRECT_REJECTED",
        classification: "PERMANENT",
      },
      {
        error: new WebhookDeliveryError(createWebhookFailureMetadata("WEBHOOK_TIMEOUT")),
        code: "WEBHOOK_TIMEOUT",
        classification: "TRANSIENT",
      },
    ] as const;
    for (const fixture of cases) {
      const persistence = memoryPersistence();
      const handler = createWebhookHandler({
        subscriptions: persistence.subscriptions,
        deliveries: persistence.deliveryStore,
        secrets,
        networkPolicy: createWebhookNetworkPolicy({
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
        }),
        clock: () => new Date("2026-07-29T00:00:00.000Z"),
        http: {
          async post() {
            if ("error" in fixture) throw fixture.error;
            return fixture.response;
          },
        },
      });
      await expect(handler.handle(event())).rejects.toMatchObject({
        failure: {
          code: fixture.code,
          classification: fixture.classification,
        },
      });
      expect([...persistence.deliveries.values()][0]).toMatchObject({
        state: "PENDING",
        failureCode: fixture.code,
      });
      expect(JSON.stringify([...persistence.deliveries.values()]))
        .not.toContain("response body");
    }
  });
});
