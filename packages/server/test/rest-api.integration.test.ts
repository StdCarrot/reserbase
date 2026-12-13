import {
  createApplicationResult,
  createReserbase,
  StableError,
  type ApplicationResult,
  type ProbeResult,
  type ReserbaseConfig,
} from "@reserbase/core";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import { createDatabaseFixture } from "@reserbase/testing";
import type { DataSource } from "typeorm";
import { describe, expect, test, vi } from "vitest";

import {
  CORE_OPERATION_CATALOG,
  CORE_OPERATION_IDS,
  CORE_ROUTES,
  createMemoryRateLimitStore,
  createOneTimeSecretIssuance,
  createPublicMountPaths,
  createReserbaseServer,
  type AuthorizedCoreOperationServices,
  type AuthorizedPublicOperationInvocation,
  type PublicOperationResult,
} from "../src/index.js";

function core() {
  const available: ProbeResult = {
    components: [{ name: "database", status: "available" }],
  };
  const config: ReserbaseConfig = {
    authAdapter: {
      managementCapabilities: [],
      async resolve(request) {
        const principalId = request.headers.get("x-principal-id");
        return {
          principal: principalId === null
            ? { kind: "anonymous" }
            : { kind: "principal", principalId },
          ...(request.headers.has("x-organization-id")
            ? { organizationId: request.headers.get("x-organization-id")! }
            : {}),
          permissions: [],
        };
      },
      async revokeSession() {},
    },
    requestEnvironment: {
      async resolve(request) {
        return {
          locale: "en",
          timeZone: "UTC",
          requestId: request.headers.get("x-request-id") ?? "request-rest",
        };
      },
    },
    healthProbe: { async check() { return available; } },
    readinessProbe: { async check() { return available; } },
  };
  return createReserbase(config);
}

function operationRegistry(
  implementation: (
    operationId: string,
    invocation: AuthorizedPublicOperationInvocation,
  ) => Promise<PublicOperationResult> = async (operationId) => (
    createApplicationResult({ category: "VALUE", payload: { operationId } })
  ),
) {
  return Object.freeze(Object.fromEntries(CORE_OPERATION_IDS.map((operationId) => [
    operationId,
    vi.fn((invocation: AuthorizedPublicOperationInvocation) => (
      implementation(operationId, invocation)
    )),
  ]))) as unknown as AuthorizedCoreOperationServices;
}

function server(input: Readonly<{
  operations?: AuthorizedCoreOperationServices;
  publicMountPaths?: ReturnType<typeof createPublicMountPaths>;
  limit?: number;
  corsAllowedOrigins?: readonly string[];
}> = {}) {
  return createReserbaseServer({
    core: core(),
    dataSource: { isInitialized: true },
    operations: input.operations ?? operationRegistry(),
    ...(input.publicMountPaths === undefined
      ? {}
      : { publicMountPaths: input.publicMountPaths }),
    cors: { allowedOrigins: input.corsAllowedOrigins ?? [] },
    rateLimit: {
      limit: input.limit ?? 100,
      windowSeconds: 60,
      store: createMemoryRateLimitStore(),
    },
  });
}

function jsonRequest(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return new Request(`https://example.test${path}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-organization-id": "organization-one",
      "x-principal-id": "principal-one",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("versioned REST API", () => {
  test("enforces the admission quota before resolving authentication", async () => {
    const coreInstance = core();
    const resolveRequestContext = vi.fn(coreInstance.resolveRequestContext);
    const instance = createReserbaseServer({
      core: { ...coreInstance, resolveRequestContext },
      dataSource: { isInitialized: true },
      operations: operationRegistry(),
      rateLimit: {
        store: createMemoryRateLimitStore(),
        admission: { limit: 1 },
      },
    });
    const request = () => new Request("https://example.test/api/reserbase/v1/scopes");
    expect((await instance.handle(request())).status).toBe(200);
    const response = await instance.handle(request());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBeTruthy();
    expect(resolveRequestContext).toHaveBeenCalledTimes(1);
  });

  test("enforces the shared principal quota before reading another request body", async () => {
    const instance = server({ limit: 1 });
    const path = "/api/reserbase/v1/bookings";
    const first = jsonRequest(path, {});
    await instance.handle(first);
    expect(first.bodyUsed).toBe(true);
    const second = jsonRequest(path, {});
    const response = await instance.handle(second);
    expect(response.status).toBe(429);
    expect(second.bodyUsed).toBe(false);
  });

  test("limits context reads without consuming the operations quota", async () => {
    const coreInstance = core();
    const resolveRequestContext = vi.fn(coreInstance.resolveRequestContext);
    const admission = vi.fn(createMemoryRateLimitStore().consume);
    const contextual = vi.fn(createMemoryRateLimitStore().consume);
    const operations = operationRegistry();
    const read = vi.fn(() => ({ generation: "anonymous" }));
    const check = vi.fn();
    const instance = createReserbaseServer({
      core: { ...coreInstance, resolveRequestContext },
      dataSource: { isInitialized: true },
      operations,
      rateLimit: {
        limit: 2,
        store: { consume: contextual },
        admission: { limit: 6, store: { consume: admission } },
      },
      restContextPolicy: { check, read: { path: "/browser-session", result: read } },
    });
    const request = (path: string) => instance.handle(new Request(`https://example.test/api/reserbase/v1${path}`));
    const probe = "/browser-session";
    const scopes = "/scopes";

    const initial = await request(probe);
    expect(initial.status).toBe(200);
    expect(initial.headers.get("cache-control")).toBe("no-store");
    expect(initial.headers.get("x-ratelimit-remaining")).toBe("1");
    expect(await initial.json()).toEqual({ generation: "anonymous" });
    expect((await request(probe)).status).toBe(200);
    const throttledProbe = await request(probe);
    expect(throttledProbe.status).toBe(429);
    expect(throttledProbe.headers.get("retry-after")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);

    expect((await request(scopes)).status).toBe(200);
    expect((await request(scopes)).status).toBe(200);
    expect((await request(scopes)).status).toBe(429);
    expect(check).toHaveBeenCalledTimes(2);

    const admissionRejected = await request(probe);
    expect(admissionRejected.status).toBe(429);
    expect(admissionRejected.headers.get("x-ratelimit-limit")).toBe("6");
    expect(admission).toHaveBeenCalledTimes(7);
    expect(new Set(admission.mock.calls.map(([{ bucketKey }]) => bucketKey)).size).toBe(1);
    expect(resolveRequestContext).toHaveBeenCalledTimes(6);
    expect(contextual).toHaveBeenCalledTimes(6);
  });

  test.each(["/liveness", "/readiness", "/migrations", "/health"])(
    "rejects a context read at the reserved probe path %s",
    (path) => {
      expect(() => createReserbaseServer({
        core: core(),
        dataSource: { isInitialized: true },
        publicMountPaths: createPublicMountPaths({ apiPath: "/api/reserbase" }),
        restContextPolicy: { read: { path, result: () => ({ generation: "anonymous" }) } },
      })).toThrow("The REST context read path collides with an operational probe.");
    },
  );

  test("validates availability query inputs before invoking the operation", async () => {
    const operations = operationRegistry();
    const instance = server({ operations });
    const path = "https://example.test/api/reserbase/v1/availability";
    const validQuery = new URLSearchParams({
      serviceOfferingId: "offering-one",
      startLocalDate: "2030-08-01",
      endLocalDate: "2030-08-02",
      durationMinutes: "60",
    });
    for (const field of validQuery.keys()) {
      const incomplete = new URLSearchParams(validQuery);
      incomplete.delete(field);
      const response = await instance.handle(new Request(`${path}?${incomplete}`));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "REQUEST_VALIDATION_FAILED" });
    }
    for (const [field, value] of [
      ["serviceOfferingId", " "],
      ["startLocalDate", "2030-08-32"],
      ["endLocalDate", "2030-07-31"],
      ["durationMinutes", "45.5"],
      ["displayTimeZone", ""],
      ["displayTimeZone", "Invalid/Timezone"],
    ] as const) {
      const invalid = new URLSearchParams(validQuery);
      invalid.set(field, value);
      const response = await instance.handle(new Request(`${path}?${invalid}`));
      expect(response.status, field).toBe(400);
      expect(await response.json()).toMatchObject({ code: "REQUEST_VALIDATION_FAILED" });
    }
    expect(operations["availability.read"]).not.toHaveBeenCalled();

    expect((await instance.handle(new Request(`${path}?${validQuery}`))).status).toBe(200);
    expect(operations["availability.read"]).toHaveBeenCalledTimes(1);
  });

  test("maps the complete operation catalog to one unique authorized route", () => {
    expect(CORE_ROUTES).toHaveLength(117);
    expect(new Set(CORE_ROUTES.map(({ operationId }) => operationId)))
      .toEqual(new Set(CORE_OPERATION_IDS));
    expect(new Set(CORE_ROUTES.map(({ method, path }) => `${method} ${path}`)).size)
      .toBe(117);
    expect(CORE_ROUTES.map(({ operationId }) => operationId))
      .toEqual(CORE_OPERATION_CATALOG.map(({ operationId }) => operationId));
    expect(CORE_ROUTES).toContainEqual(expect.objectContaining({
      operationId: "waitlist.accept",
      method: "POST",
      path: "/waitlist/:waitlistEntryId/accept",
    }));
    expect(CORE_ROUTES.every(Object.isFrozen)).toBe(true);
    expect(Object.isFrozen(CORE_ROUTES)).toBe(true);
  });

  test("dispatches a cursor query below the configured API prefix", async () => {
    const operations = operationRegistry();
    const publicMountPaths = createPublicMountPaths({
      apiPath: "/booking/v1",
      administrationPath: "/operations",
      caldavPath: "/calendar",
    });
    const instance = server({ operations, publicMountPaths });

    const response = await instance.handle(new Request(
      "https://example.test/booking/v1/scopes?limit=25",
      {
        headers: {
          accept: "application/json",
          "x-organization-id": "organization-one",
          "x-principal-id": "principal-one",
          "x-request-id": "request-list-scopes",
        },
      },
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("request-list-scopes");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      operationId: "scope.list",
    });
    expect(operations["scope.list"]).toHaveBeenCalledWith({
      context: expect.objectContaining({
        organizationId: "organization-one",
        requestId: "request-list-scopes",
      }),
      target: {},
      arguments: [{ cursor: null, limit: 25 }],
    });
  });

  test("dispatches the authenticated booking list without a booking identifier", async () => {
    const operations = operationRegistry();
    const response = await server({ operations }).handle(new Request(
      "https://example.test/api/reserbase/v1/bookings?limit=2",
      { headers: { "x-organization-id": "organization-one", "x-principal-id": "principal-one" } },
    ));
    expect(response.status).toBe(200);
    expect(operations["booking.list"]).toHaveBeenCalledWith(expect.objectContaining({
      target: {},
      arguments: [{ cursor: null, limit: 2 }],
    }));
  });

  test("validates and dispatches an idempotent booking command", async () => {
    const operations = operationRegistry(async () => createApplicationResult({
      category: "CREATED",
      payload: { bookingId: "booking-one" },
    }));
    const instance = server({ operations });
    const response = await instance.handle(jsonRequest(
      "/api/reserbase/v1/bookings",
      {
        serviceOfferingId: "offering-one",
        requestedTime: {
          kind: "ON_DEMAND",
          startInstant: "2026-08-01T09:00:00.000Z",
          endInstant: "2026-08-01T10:00:00.000Z",
          timeZone: "UTC",
        },
        partySize: 1,
        participantIds: [],
        resourceSelections: [{
          requirementId: "room-requirement",
          targetKind: "RESOURCE",
          targetId: "room-one",
        }],
        extensionData: { "visitor-log": { reference: "visit-one" } },
      },
      {
        "idempotency-key": "booking-key",
        "x-request-id": "request-create-booking",
      },
    ));

    expect(response.status).toBe(201);
    expect(response.headers.get("idempotency-key")).toBe("booking-key");
    await expect(response.json()).resolves.toEqual({ bookingId: "booking-one" });
    expect(operations["booking.create"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: {
        resourceIds: ["room-one"],
      },
      arguments: [expect.objectContaining({
        idempotencyKey: "booking-key",
        serviceOfferingId: "offering-one",
        extensionData: { "visitor-log": { reference: "visit-one" } },
      })],
    });
  });

  test("returns one-time issuance without caching or idempotency dispatch", async () => {
    const issuance = createOneTimeSecretIssuance({
      resource: Object.freeze({
        credentialId: "credential-one",
        label: "Automation",
      }),
      secret: "raw-api-secret-marker",
    });
    const operations = operationRegistry(async (operationId) => (
      operationId === "apiCredential.create"
        ? issuance
        : createApplicationResult({
            category: "VALUE",
            payload: { operationId },
          })
    ));
    const instance = server({ operations });

    const response = await instance.handle(jsonRequest(
      "/api/reserbase/v1/credentials/api",
      {
        label: "Automation",
        scopes: ["booking:read"],
        subjectKind: "USER",
        expiresAt: "2027-08-01T00:00:00.000Z",
      },
      { "x-request-id": "request-credential-issuance" },
    ));

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("idempotency-key")).toBeNull();
    await expect(response.json()).resolves.toEqual({
      resource: {
        credentialId: "credential-one",
        label: "Automation",
      },
      secret: "raw-api-secret-marker",
    });
    expect(operations["apiCredential.create"]).toHaveBeenCalledWith({
      context: expect.objectContaining({
        organizationId: "organization-one",
        requestId: "request-credential-issuance",
      }),
      target: {},
      arguments: [{
        label: "Automation",
        scopes: ["booking:read"],
        subjectKind: "USER",
        expiresAt: "2027-08-01T00:00:00.000Z",
      }],
    });

    const rejected = await instance.handle(jsonRequest(
      "/api/reserbase/v1/credentials/api",
      {
        label: "Blocked",
        scopes: ["booking:read"],
        subjectKind: "USER",
        expiresAt: "2027-08-01T00:00:00.000Z",
      },
      { "idempotency-key": "unsupported-key" },
    ));
    expect(rejected.status).toBe(400);
    await expect(rejected.json()).resolves.toMatchObject({
      code: "IDEMPOTENCY_NOT_SUPPORTED",
    });
    expect(operations["apiCredential.create"]).toHaveBeenCalledTimes(1);
  });

  test("dispatches webhook creation, rotation, and test delivery contracts", async () => {
    const issuance = createOneTimeSecretIssuance({
      resource: Object.freeze({
        organizationId: "organization-one",
        subscriptionId: "subscription-one",
        endpointUrl: "https://hooks.example.test/reserbase",
        eventTypes: Object.freeze(["booking.created"]),
        state: "ACTIVE",
        signingVersion: 1,
        previousSigningValidUntil: null,
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
        disabledAt: null,
      }),
      secret: "raw-webhook-secret-marker",
    });
    const operations = operationRegistry(async (operationId) => (
      operationId === "webhookSubscription.create"
        || operationId === "webhookSubscription.rotate"
        ? issuance
        : createApplicationResult({
            category: "ACCEPTED",
            payload: { eventId: "webhook-test-event" },
          })
    ));
    const instance = server({ operations });

    const created = await instance.handle(jsonRequest(
      "/api/reserbase/v1/webhook-subscriptions",
      {
        subscriptionId: "subscription-one",
        endpointUrl: "https://hooks.example.test/reserbase",
        eventTypes: ["booking.created"],
      },
    ));
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    await expect(created.json()).resolves.toEqual(issuance);
    expect(operations["webhookSubscription.create"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: {},
      arguments: [{
        subscriptionId: "subscription-one",
        endpointUrl: "https://hooks.example.test/reserbase",
        eventTypes: ["booking.created"],
      }],
    });

    const rotated = await instance.handle(jsonRequest(
      "/api/reserbase/v1/webhook-subscriptions/subscription-one/rotate",
      { overlapSeconds: 300 },
    ));
    expect(rotated.status).toBe(200);
    await expect(rotated.json()).resolves.toEqual(issuance);
    expect(operations["webhookSubscription.rotate"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: {},
      arguments: [{ subscriptionId: "subscription-one", overlapSeconds: 300 }],
    });

    const missingKey = await instance.handle(jsonRequest(
      "/api/reserbase/v1/webhook-subscriptions/subscription-one/test",
      {},
    ));
    expect(missingKey.status).toBe(400);
    await expect(missingKey.json()).resolves.toMatchObject({
      code: "IDEMPOTENCY_KEY_REQUIRED",
    });
    const tested = await instance.handle(jsonRequest(
      "/api/reserbase/v1/webhook-subscriptions/subscription-one/test",
      {},
      { "idempotency-key": "webhook-test-key" },
    ));
    expect(tested.status).toBe(202);
    await expect(tested.json()).resolves.toEqual({ eventId: "webhook-test-event" });
    expect(operations["webhookSubscription.test"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: {},
      arguments: [{
        subscriptionId: "subscription-one",
        idempotencyKey: "webhook-test-key",
      }],
    });
  });

  test("dispatches every idempotent payment and refund route with bounded input", async () => {
    const operations = operationRegistry(async (operationId) => (
      createApplicationResult({ category: "ACCEPTED", payload: { operationId } })
    ));
    const instance = server({ operations });
    const cases = [
      {
        operationId: "paymentIntent.create" as const,
        path: "/api/reserbase/v1/bookings/booking-one/payment-intents",
        body: {},
        input: { bookingId: "booking-one", idempotencyKey: "payment-create" },
      },
      {
        operationId: "paymentIntent.cancel" as const,
        path: "/api/reserbase/v1/payment-intents/payment-one/cancel",
        body: {},
        input: { paymentIntentId: "payment-one", idempotencyKey: "payment-cancel" },
      },
      {
        operationId: "paymentIntent.reconcile" as const,
        path: "/api/reserbase/v1/payment-intents/payment-one/reconcile",
        body: {},
        input: { paymentIntentId: "payment-one", idempotencyKey: "payment-reconcile" },
      },
      {
        operationId: "refundIntent.createFull" as const,
        path: "/api/reserbase/v1/payment-intents/payment-one/refunds/full",
        body: {},
        input: { paymentIntentId: "payment-one", idempotencyKey: "refund-full" },
      },
      {
        operationId: "refundIntent.createPartial" as const,
        path: "/api/reserbase/v1/payment-intents/payment-one/refunds/partial",
        body: { amountMinor: 2_500 },
        input: {
          paymentIntentId: "payment-one",
          amountMinor: 2_500,
          idempotencyKey: "refund-partial",
        },
      },
      {
        operationId: "refundIntent.reconcile" as const,
        path: "/api/reserbase/v1/refund-intents/refund-one/reconcile",
        body: {},
        input: { refundIntentId: "refund-one", idempotencyKey: "refund-reconcile" },
      },
    ] as const;

    for (const candidate of cases) {
      const response = await instance.handle(jsonRequest(
        candidate.path,
        candidate.body,
        { "idempotency-key": candidate.input.idempotencyKey },
      ));
      expect(response.status, candidate.operationId).toBe(202);
      await expect(response.json()).resolves.toEqual({
        operationId: candidate.operationId,
      });
      expect(operations[candidate.operationId]).toHaveBeenCalledWith({
        context: expect.objectContaining({ organizationId: "organization-one" }),
        target: "paymentIntentId" in candidate.input
          ? { recordScopeTarget: { kind: "PAYMENT_INTENT", id: candidate.input.paymentIntentId } }
          : "refundIntentId" in candidate.input
            ? { recordScopeTarget: { kind: "REFUND_INTENT", id: candidate.input.refundIntentId } }
            : { bookingId: candidate.input.bookingId },
        arguments: [candidate.input],
      });
    }

    const invalidAmount = await instance.handle(jsonRequest(
      "/api/reserbase/v1/payment-intents/payment-one/refunds/partial",
      { amountMinor: 0 },
      { "idempotency-key": "refund-invalid" },
    ));
    expect(invalidAmount.status).toBe(400);
    expect(operations["refundIntent.createPartial"]).toHaveBeenCalledTimes(1);
  });

  test("dispatches waitlist acceptance with the scoped owner target and idempotency key", async () => {
    const operations = operationRegistry(async (operationId) => (
      createApplicationResult({ category: "VALUE", payload: { operationId } })
    ));
    const instance = server({ operations });
    const response = await instance.handle(jsonRequest(
      "/api/reserbase/v1/waitlist/entry-one/accept",
      {},
      { "idempotency-key": "accept-offer" },
    ));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ operationId: "waitlist.accept" });
    expect(operations["waitlist.accept"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: { waitlistEntryId: "entry-one" },
      arguments: [{ waitlistEntryId: "entry-one", idempotencyKey: "accept-offer" }],
    });
  });

  test("dispatches manual waitlist promotion through the registered operation", async () => {
    const operations = operationRegistry(async (operationId) => (
      createApplicationResult({ category: "ACCEPTED", payload: { operationId } })
    ));
    const instance = server({ operations });
    const response = await instance.handle(jsonRequest(
      "/api/reserbase/v1/waitlist/entry-one/promote",
      {},
      { "idempotency-key": "manual-promotion" },
    ));
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      operationId: "waitlist.promote",
    });
    expect(operations["waitlist.promote"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: { waitlistEntryId: "entry-one", recordScopeTarget: { kind: "WAITLIST_ENTRY", id: "entry-one" } },
      arguments: [{
        waitlistEntryId: "entry-one",
        idempotencyKey: "manual-promotion",
      }],
    });
  });

  test("requires an idempotency key to confirm the identified hold", async () => {
    const operations = operationRegistry(async () => createApplicationResult({
      category: "VALUE", payload: { bookingId: "held-booking", status: "CONFIRMED" },
    }));
    const instance = server({ operations });
    const path = "/api/reserbase/v1/bookings/held-booking/confirm-hold";
    expect((await instance.handle(jsonRequest(path, {}))).status).toBe(400);
    expect(operations["booking.confirmHold"]).not.toHaveBeenCalled();

    const response = await instance.handle(jsonRequest(path, {}, { "idempotency-key": "confirm-hold" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("idempotency-key")).toBe("confirm-hold");
    expect(operations["booking.confirmHold"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: { bookingId: "held-booking" },
      arguments: [{ bookingId: "held-booking", idempotencyKey: "confirm-hold" }],
    });
  });

  test("dispatches delivery administration without exposing internal lease fields", async () => {
    const operations = operationRegistry(async (operationId) => (
      createApplicationResult({
        category: operationId === "deadLetter.replay" ? "ACCEPTED" : "VALUE",
        payload: { operationId },
      })
    ));
    const instance = server({ operations });
    const headers = {
      accept: "application/json",
      "x-organization-id": "organization-one",
      "x-principal-id": "principal-one",
    };

    for (const [path, operationId] of [
      ["/api/reserbase/v1/notification-templates?limit=10", "notificationTemplate.list"],
      ["/api/reserbase/v1/provider-state?limit=10", "providerState.list"],
      ["/api/reserbase/v1/dead-letters?limit=10", "deadLetter.list"],
      ["/api/reserbase/v1/dead-letters/event-one", "deadLetter.read"],
    ] as const) {
      const response = await instance.handle(new Request(
        `https://example.test${path}`,
        { headers },
      ));
      expect(response.status, operationId).toBe(200);
      await expect(response.json()).resolves.toEqual({ operationId });
    }
    expect(operations["deadLetter.read"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: {},
      arguments: ["event-one"],
    });

    const put = await instance.handle(new Request(
      "https://example.test/api/reserbase/v1/notification-templates/template-one",
      {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          eventType: "booking.created",
          locale: "en",
          revision: 1,
          lifecycleState: "ACTIVE",
          subject: "Booking created",
          text: "Booking {{bookingId}} was created.",
          html: null,
        }),
      },
    ));
    const putPayload = await put.json();
    expect(put.status, JSON.stringify(putPayload)).toBe(200);
    expect(operations["notificationTemplate.put"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: {},
      arguments: [expect.objectContaining({
        templateId: "template-one",
        revision: 1,
      })],
    });

    const replay = await instance.handle(jsonRequest(
      "/api/reserbase/v1/dead-letters/event-one/replay",
      {},
      { "idempotency-key": "dead-letter-replay" },
    ));
    expect(replay.status).toBe(202);
    expect(operations["deadLetter.replay"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: {},
      arguments: [{
        eventId: "event-one",
        idempotencyKey: "dead-letter-replay",
      }],
    });
  });

  test("derives catalog scope and principal ownership targets from wrapped commands", async () => {
    const operations = operationRegistry();
    const response = await server({ operations }).handle(jsonRequest(
      "/api/reserbase/v1/resources",
      {
        resourceId: "resource-one",
        primaryScopeNodeId: "scope-primary",
        additionalScopeNodeIds: ["scope-secondary"],
        displayName: "Room one",
        capacity: { state: "VALUE", value: 4 },
        ownership: { kind: "PRINCIPAL", principalId: "principal-one" },
        state: "ACTIVE",
      },
      { "idempotency-key": "resource-key" },
    ));

    expect(response.status).toBe(200);
    expect(operations["resource.create"]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organizationId: "organization-one" }),
      target: {
        scopeNodeIds: ["scope-secondary", "scope-primary"],
        catalogTarget: {
          kind: "REQUEST_PRINCIPAL",
          principalId: "principal-one",
        },
      },
      arguments: [{
        value: {
          resourceId: "resource-one",
          primaryScopeNodeId: "scope-primary",
          additionalScopeNodeIds: ["scope-secondary"],
          displayName: "Room one",
          capacity: { state: "VALUE", value: 4 },
          ownership: { kind: "PRINCIPAL", principalId: "principal-one" },
          state: "ACTIVE",
        },
        idempotencyKey: "resource-key",
      }],
    });
  });

  test("requires the policy-owned idempotency header before service dispatch", async () => {
    const operations = operationRegistry();
    const response = await server({ operations }).handle(jsonRequest(
      "/api/reserbase/v1/bookings",
      {
        serviceOfferingId: "offering-one",
        requestedTime: {
          kind: "FIXED_OCCURRENCE",
          occurrenceId: "occurrence-one",
        },
        partySize: 1,
        participantIds: [],
        resourceSelections: [],
      },
    ));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      code: "IDEMPOTENCY_KEY_REQUIRED",
      requestId: "request-rest",
    });
    expect(operations["booking.create"]).not.toHaveBeenCalled();
  });

  test("maps application categories without leaking transport into services", async () => {
    const categories = [
      ["VALUE", 200, { value: true }],
      ["CREATED", 201, { value: true }],
      ["ACCEPTED", 202, { value: true }],
      ["EMPTY", 204, null],
    ] as const;

    for (const [category, status, payload] of categories) {
      const operations = operationRegistry(async () => createApplicationResult({
        category,
        payload,
      }));
      const response = await server({ operations }).handle(new Request(
        "https://example.test/api/reserbase/v1/organization",
        { headers: { accept: "application/json", "x-organization-id": "org" } },
      ));
      expect(response.status).toBe(status);
      expect(await response.text()).toBe(category === "EMPTY"
        ? ""
        : JSON.stringify(payload));
    }
  });

  test("maps stable errors and hides unexpected repository failures", async () => {
    const denied = operationRegistry(async () => {
      throw new StableError(
        "AUTHORIZATION_DENIED",
        "A private record exists in another organization.",
      );
    });
    const deniedResponse = await server({ operations: denied }).handle(
      new Request("https://example.test/api/reserbase/v1/scopes/hidden", {
        headers: {
          accept: "application/json",
          "x-organization-id": "organization-one",
          "x-request-id": "request-hidden",
        },
      }),
    );
    expect(deniedResponse.status).toBe(404);
    await expect(deniedResponse.json()).resolves.toEqual({
      code: "AUTHORIZATION_DENIED",
      message: "The requested record was not found.",
      requestId: "request-hidden",
    });

    const failed = operationRegistry(async () => {
      throw new Error("postgres password and private row details");
    });
    const failedResponse = await server({ operations: failed }).handle(
      new Request("https://example.test/api/reserbase/v1/scopes", {
        headers: { accept: "application/json", "x-organization-id": "org" },
      }),
    );
    expect(failedResponse.status).toBe(500);
    const failedBody = await failedResponse.json();
    expect(JSON.stringify(failedBody)).not.toContain("postgres password");
    expect(failedBody).toMatchObject({ code: "INTERNAL_ERROR" });
  });

  test("rejects unsupported representations, unknown input, and oversized bodies", async () => {
    const operations = operationRegistry();
    const instance = server({ operations });
    const unacceptable = await instance.handle(new Request(
      "https://example.test/api/reserbase/v1/scopes",
      { headers: { accept: "text/html", "x-organization-id": "org" } },
    ));
    expect(unacceptable.status).toBe(406);

    const unknown = await instance.handle(jsonRequest(
      "/api/reserbase/v1/bookings/booking-one/cancel",
      { reason: null, organizationId: "organization-two" },
      { "idempotency-key": "cancel-key" },
    ));
    expect(unknown.status).toBe(400);
    await expect(unknown.json()).resolves.toMatchObject({
      code: "REQUEST_VALIDATION_FAILED",
    });

    const oversized = await instance.handle(new Request(
      "https://example.test/api/reserbase/v1/bookings/booking-one/cancel",
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "content-length": "1048577",
          "idempotency-key": "cancel-key",
          "x-organization-id": "org",
        },
        body: JSON.stringify({ reason: null }),
      },
    ));
    expect(oversized.status).toBe(413);
    expect(operations["booking.cancel"]).not.toHaveBeenCalled();
  });

  test("handles methods and explicit bearer CORS allowlists", async () => {
    const instance = server({
      corsAllowedOrigins: ["https://customer.example"],
    });
    const method = await instance.handle(new Request(
      "https://example.test/api/reserbase/v1/scopes",
      { method: "PUT", headers: { accept: "application/json" } },
    ));
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("GET, POST, HEAD, OPTIONS");

    const preflight = await instance.handle(new Request(
      "https://example.test/api/reserbase/v1/scopes",
      {
        method: "OPTIONS",
        headers: {
          origin: "https://customer.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization, idempotency-key",
        },
      },
    ));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin"))
      .toBe("https://customer.example");
    expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");
    expect(preflight.headers.get("vary")).toContain("Origin");

    const denied = await instance.handle(new Request(
      "https://example.test/api/reserbase/v1/scopes",
      { headers: { accept: "application/json", origin: "https://evil.example" } },
    ));
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({
      code: "CORS_ORIGIN_DENIED",
    });
  });

  test("shares database-backed rate limits across application instances", async () => {
    const fixture = await createDatabaseFixture("sqlite");
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "rest_rate_",
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const first = fixture.createDataSource(configuration);
    const second = fixture.createDataSource(configuration);
    const created: DataSource[] = [];
    try {
      await first.initialize();
      created.push(first);
      await first.runMigrations();
      await second.initialize();
      created.push(second);
      const common = {
        core: core(),
        operations: operationRegistry(),
        rateLimit: { limit: 2, windowSeconds: 60 },
      } as const;
      const firstServer = createReserbaseServer({ ...common, dataSource: first });
      const secondServer = createReserbaseServer({ ...common, dataSource: second });
      const request = () => new Request(
        "https://example.test/api/reserbase/v1/scopes",
        {
          headers: {
            accept: "application/json",
            "x-organization-id": "organization-one",
            "x-principal-id": "principal-one",
          },
        },
      );

      expect((await firstServer.handle(request())).status).toBe(200);
      expect((await secondServer.handle(request())).status).toBe(200);
      const limited = await firstServer.handle(request());
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBeTruthy();
      await expect(limited.json()).resolves.toMatchObject({
        code: "RATE_LIMITED",
      });
    } finally {
      for (const dataSource of created.reverse()) {
        if (dataSource.isInitialized) await dataSource.destroy();
      }
      await fixture.dispose();
    }
  });
});

describe("REST HTTP response contracts", () => {
  const path = "https://example.test/api/reserbase/v1/bookings";

  test("negotiates the application/json representation by media range and quality", async () => {
    const api = server();
    for (const [accept, status] of [
      ["application/*", 200],
      ["application/vnd.example+json", 406],
      ["application/json;q=0, */*;q=1", 406],
    ] as const) {
      const response = await api.handle(new Request(path, { headers: { accept } }));
      expect(response.status).toBe(status);
    }
  });

  test("advertises HEAD and returns an empty HEAD error response", async () => {
    const api = server();
    const options = await api.handle(new Request(path, { method: "OPTIONS" }));
    expect(options.headers.get("allow")?.split(", ")).toContain("HEAD");
    const response = await api.handle(new Request(path, {
      method: "HEAD", headers: { accept: "text/html" },
    }));
    expect(response.status).toBe(406);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.text()).toBe("");
  });
});
