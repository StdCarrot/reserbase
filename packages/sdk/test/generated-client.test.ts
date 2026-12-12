import { readFileSync } from "node:fs";

import { describe, expect, expectTypeOf, test, vi } from "vitest";

import {
  CORE_OPERATIONS,
  ReserbaseApiError,
  createReserbaseClient,
  type ApiCredentialResource,
  type ApplicationPasswordResource,
  type AvailabilityReadInput,
  type OAuthClientResource,
  type OneTimeSecretIssuance,
  type WebhookSubscriptionResource,
} from "../src/generated/v1.js";

describe("generated v1 client", () => {
  test("sets an explicit credential policy and rejects redirect handling on requests", async () => {
    const requests: Request[] = [];
    const fetch = vi.fn(async (request: Request) => {
      requests.push(request);
      return Response.json({ components: [] });
    });
    const baseUrl = "https://example.test/v1";
    await createReserbaseClient({ baseUrl, credentials: "omit", fetch }).bookingList();
    await createReserbaseClient({ baseUrl, fetch }).diagnosticsReadiness();
    expect(requests.map(({ credentials, redirect }) => ({ credentials, redirect }))).toEqual([
      { credentials: "omit", redirect: "error" },
      { credentials: "same-origin", redirect: "error" },
    ]);
  });

  test("rejects unsupported query fields and unrepresentable path identifiers before sending a request", async () => {
    const fetch = vi.fn(async () => Response.json({ bookingId: "booking-one" }));
    const client = createReserbaseClient({ baseUrl: "https://example.test/v1", fetch });
    await expect(client.bookingCreate({ query: { cursor: "next-page" } })).rejects.toThrow(TypeError);
    await expect(client.bookingRead({ path: { bookingId: "." } })).rejects.toThrow(TypeError);
    await expect(client.bookingRead({ path: { bookingId: "booking/one" } })).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("requires availability inputs on the typed and generic client paths", async () => {
    const requests: Request[] = [];
    const fetch = vi.fn(async (request: Request) => {
      requests.push(request);
      return Response.json([]);
    });
    const client = createReserbaseClient({ baseUrl: "https://example.test/v1", fetch });
    expectTypeOf(client.availabilityRead).parameters.toEqualTypeOf<[AvailabilityReadInput]>();
    expectTypeOf<AvailabilityReadInput["query"]>().toEqualTypeOf<{
      readonly serviceOfferingId: string;
      readonly startLocalDate: string;
      readonly endLocalDate: string;
      readonly durationMinutes: number;
      readonly displayTimeZone?: string;
    }>();
    await expect(client.invoke("availability.read")).rejects.toThrow("Query field serviceOfferingId is required.");
    await expect(client.invoke("availability.read", { query: { serviceOfferingId: "offering" } }))
      .rejects.toThrow("Query field startLocalDate is required.");
    expect(fetch).not.toHaveBeenCalled();
    await expect(client.availabilityRead({ query: {
      serviceOfferingId: "offering", startLocalDate: "2030-08-01", endLocalDate: "2030-08-02", durationMinutes: 60,
    } })).resolves.toEqual([]);
    expect(new URL(requests[0]!.url).searchParams.get("durationMinutes")).toBe("60");
  });

  test("requires valid JSON with the declared media type in application successes", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response("Service temporarily unavailable"))
      .mockResolvedValueOnce(new Response("{}"))
      .mockResolvedValueOnce(new Response("", { headers: { "content-type": "application/json" } }));
    const client = createReserbaseClient({ baseUrl: "https://example.test/v1", fetch });
    for (let index = 0; index < 3; index += 1) {
      await expect(client.bookingList()).rejects.toMatchObject({ code: "INVALID_API_RESPONSE" });
    }
  });

  test("accepts an empty success for an operation declared to return no payload", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ accepted: true }));
    const client = createReserbaseClient({ baseUrl: "https://example.test/v1", fetch });
    const input = { path: { subscriptionId: "subscription-one" }, idempotencyKey: "disable-one" };
    await expect(client.webhookSubscriptionDisable(input)).resolves.toBeUndefined();
    await expect(client.webhookSubscriptionDisable(input)).rejects.toMatchObject({ code: "INVALID_API_RESPONSE" });
  });

  test("overrides default headers regardless of casing for operations and probes", async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get("authorization")).toBe("Bearer replacement");
      return Response.json({ components: [] });
    });
    const client = createReserbaseClient({
      baseUrl: "https://example.test/v1",
      headers: { Authorization: "Bearer default" },
      fetch,
    });
    const input = { headers: { authorization: "Bearer replacement" } };
    await client.bookingList(input);
    await client.diagnosticsReadiness(input);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("returns a typed empty response for unavailable probe access", async () => {
    const client = createReserbaseClient({
      baseUrl: "https://example.test/v1",
      fetch: vi.fn(async () => new Response(null, { status: 404 })),
    });
    for (const result of [await client.diagnosticsReadiness(), await client.diagnosticsMigrations()]) {
      if (result.status === 404) expectTypeOf(result.body).toEqualTypeOf<undefined>();
      expect(result).toEqual({ status: 404, body: undefined });
    }
  });

  test("reads mounted operational responses, including a typed unavailable result", async () => {
    const probe = {
      components: [{ name: "database", status: "unavailable" }],
    };
    const migrations = {
      status: "pending",
      dialect: "sqlite",
      applied: 4,
      pending: 1,
      warnings: ["SQLITE_SINGLE_NODE_ONLY"],
    };
    const urls: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      urls.push(request.url);
      expect(request.method).toBe("GET");
      switch (new URL(request.url).pathname) {
        case "/custom/v1/liveness":
          return Response.json({ components: [{ name: "process", status: "available" }] });
        case "/custom/v1/readiness":
          return Response.json(probe, { status: 503 });
        case "/custom/v1/migrations":
          return Response.json(migrations, { status: 503 });
        default:
          return new Response(null, { status: 404 });
      }
    });
    const client = createReserbaseClient({ baseUrl: "https://example.test/custom/v1/", fetch });
    await expect(client.diagnosticsLiveness()).resolves.toMatchObject({ status: 200 });
    await expect(client.diagnosticsReadiness()).resolves.toEqual({ status: 503, body: probe });
    const result = await client.diagnosticsMigrations();
    expect(result).toEqual({ status: 503, body: migrations });
    if (result.status === 503 && result.body.status === "pending") {
      expectTypeOf(result.body.pending).toEqualTypeOf<number>();
    }
    expect(urls).toEqual([
      "https://example.test/custom/v1/liveness",
      "https://example.test/custom/v1/readiness",
      "https://example.test/custom/v1/migrations",
    ]);
  });

  test("rejects malformed or unexpected diagnostic service failures", async () => {
    const client = createReserbaseClient({
      baseUrl: "https://example.test/custom/v1",
      fetch: vi.fn(async () => Response.json({ components: [] }, { status: 503 })),
    });
    await expect(client.diagnosticsLiveness()).rejects.toMatchObject({
      status: 503, code: "INVALID_API_ERROR",
    });
    await expect(client.diagnosticsMigrations()).rejects.toMatchObject({
      status: 503, code: "INVALID_API_ERROR",
    });
    await expect(client.bookingList()).rejects.toMatchObject({
      status: 503, code: "INVALID_API_ERROR",
    });
  });
  test("contains every core operation without a server runtime dependency", () => {
    const source = readFileSync(
      new URL("../src/generated/v1.ts", import.meta.url),
      "utf8",
    );
    expect(CORE_OPERATIONS).toHaveLength(117);
    expect(new Set(CORE_OPERATIONS.map(({ operationId }) => operationId)).size)
      .toBe(117);
    expect(CORE_OPERATIONS.filter(({ resultPolicy }) => (
      resultPolicy === "ONE_TIME_SECRET"
    )).map(({ operationId }) => operationId)).toEqual([
      "apiCredential.create",
      "applicationPassword.create",
      "oauthClient.create",
      "webhookSubscription.create",
      "webhookSubscription.rotate",
    ]);
    expect(CORE_OPERATIONS.filter(({ resultPolicy }) => (
      resultPolicy === "APPLICATION"
    ))).toHaveLength(112);
    expect(source).not.toContain("@reserbase/server");
    expect(source).not.toContain(process.cwd());
    expect(source).toContain(
      "OneTimeSecretIssuance<ApiCredentialResource, string>",
    );
    expect(source).toContain(
      "OneTimeSecretIssuance<ApplicationPasswordResource, string>",
    );
    expect(source).toContain(
      "OneTimeSecretIssuance<OAuthClientResource, string | null>",
    );
    expect(source).toContain(
      "OneTimeSecretIssuance<WebhookSubscriptionResource, string>",
    );
  });

  test("sends declared query, organization, idempotency, and JSON body fields", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      if (request.method === "GET") {
        expect(request.url).toBe(
          "https://api.example.test/api/reserbase/v1/bookings?cursor=next%2Fpage&limit=25",
        );
        return Response.json({ items: [] });
      }
      expect(request.url).toBe("https://api.example.test/api/reserbase/v1/bookings");
      expect(request.method).toBe("POST");
      expect(request.headers.get("x-organization-id")).toBe("organization-one");
      expect(request.headers.get("idempotency-key")).toBe("booking-key");
      await expect(request.json()).resolves.toEqual({
        serviceOfferingId: "offering-one",
        partySize: 1,
      });
      return new Response(JSON.stringify({ bookingId: "booking-one" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    });
    const client = createReserbaseClient({
      baseUrl: "https://api.example.test/api/reserbase/v1/",
      fetch,
    });

    await expect(client.bookingList({ query: { cursor: "next/page", limit: 25 } })).resolves.toEqual({ items: [] });
    await expect(client.bookingCreate({
      organizationId: "organization-one",
      idempotencyKey: "booking-key",
      body: { serviceOfferingId: "offering-one", partySize: 1 },
    })).resolves.toEqual({ bookingId: "booking-one" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("interpolates path fields and exposes stable API errors", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      expect(request.url).toBe(
        "https://api.example.test/api/reserbase/v1/bookings/booking%2Bone",
      );
      return new Response(JSON.stringify({
        code: "AUTHORIZATION_DENIED",
        message: "Not found",
        requestId: "request-one",
      }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    });
    const client = createReserbaseClient({
      baseUrl: "https://api.example.test/api/reserbase/v1",
      fetch,
    });

    const promise = client.bookingRead({
      path: { bookingId: "booking+one" },
      organizationId: "organization-one",
    });
    await expect(promise).rejects.toMatchObject({
      name: "ReserbaseApiError",
      code: "AUTHORIZATION_DENIED",
      requestId: "request-one",
      status: 404,
    });
    await expect(promise).rejects.toBeInstanceOf(ReserbaseApiError);
  });

  test("confirms a booking hold with its reservation ID and original intent key", async () => {
    const requests: Request[] = [];
    const summary = {
      allocationIds: ["allocated-one"],
      bookingId: "held-booking",
      endInstant: "2030-06-01T11:00:00.000Z",
      partySize: 1,
      startInstant: "2030-06-01T10:00:00.000Z",
      status: "CONFIRMED",
    };
    const client = createReserbaseClient({
      baseUrl: "https://api.example.test/reservations/v1",
      async fetch(input, init) {
        requests.push(new Request(input, init));
        return Response.json(summary);
      },
    });
    const intent = { path: { bookingId: "held-booking" }, idempotencyKey: "confirm-intent" };
    await expect(client.bookingConfirmHold(intent)).resolves.toEqual(summary);
    await expect(client.bookingConfirmHold(intent)).resolves.toEqual(summary);
    expect(requests.map((request) => ({
      url: request.url, method: request.method, key: request.headers.get("idempotency-key"), body: request.body,
    }))).toEqual(Array.from({ length: 2 }, () => ({
      url: "https://api.example.test/reservations/v1/bookings/held-booking/confirm-hold",
      method: "POST", key: "confirm-intent", body: null,
    })));
  });

  test("types and decodes each one-time issuance method", async () => {
    const responses = [
      {
        resource: {
          credentialId: "credential-one",
          organizationId: "organization-one",
          principalId: "principal-one",
          subjectKind: "USER",
          label: "Automation",
          scopes: ["booking:read"],
          createdAt: "2026-08-01T00:00:00.000Z",
          expiresAt: null,
          lastUsedAt: null,
          revokedAt: null,
        },
        secret: "raw-api-secret-marker",
      },
      {
        resource: {
          applicationPasswordId: "password-one",
          organizationId: "organization-one",
          principalId: "principal-one",
          label: "Calendar",
          scopes: ["caldav"],
          createdAt: "2026-08-01T00:00:00.000Z",
          expiresAt: null,
          lastUsedAt: null,
          revokedAt: null,
        },
        secret: "raw-application-password-marker",
      },
      {
        resource: {
          clientId: "service-client",
          clientType: "CONFIDENTIAL",
          redirectUris: [],
          grantTypes: ["client_credentials"],
          scopes: ["api:read"],
        },
        secret: "raw-oauth-secret-marker",
      },
      {
        resource: {
          organizationId: "organization-one",
          subscriptionId: "subscription-one",
          endpointUrl: "https://hooks.example.test/reserbase",
          eventTypes: ["booking.created"],
          state: "ACTIVE",
          signingVersion: 1,
          previousSigningValidUntil: null,
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
          disabledAt: null,
        },
        secret: "raw-webhook-secret-marker-v1",
      },
      {
        resource: {
          organizationId: "organization-one",
          subscriptionId: "subscription-one",
          endpointUrl: "https://hooks.example.test/reserbase",
          eventTypes: ["booking.created"],
          state: "ACTIVE",
          signingVersion: 2,
          previousSigningValidUntil: "2026-08-01T00:05:00.000Z",
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:01:00.000Z",
          disabledAt: null,
        },
        secret: "raw-webhook-secret-marker-v2",
      },
    ] as const;
    const requests: Request[] = [];
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      requests.push(request);
      return Response.json(responses[requests.length - 1], { status: 201 });
    });
    const client = createReserbaseClient({
      baseUrl: "https://api.example.test/api/reserbase/v1",
      fetch,
    });

    const apiCredential = client.apiCredentialCreate({
      organizationId: "organization-one",
      body: {
        label: "Automation",
        scopes: ["booking:read"],
        subjectKind: "USER",
        expiresAt: "2027-08-01T00:00:00.000Z",
      },
    });
    const applicationPassword = client.applicationPasswordCreate({
      organizationId: "organization-one",
      body: {
        label: "Calendar",
        expiresAt: "2027-08-01T00:00:00.000Z",
      },
    });
    const oauthClient = client.oauthClientCreate({
      body: {
        clientId: "service-client",
        clientType: "CONFIDENTIAL",
        redirectUris: [],
        grantTypes: ["client_credentials"],
        scopes: ["api:read"],
      },
    });
    const webhookCreate = client.webhookSubscriptionCreate({
      organizationId: "organization-one",
      body: {
        subscriptionId: "subscription-one",
        endpointUrl: "https://hooks.example.test/reserbase",
        eventTypes: ["booking.created"],
      },
    });
    const webhookRotate = client.webhookSubscriptionRotate({
      organizationId: "organization-one",
      path: { subscriptionId: "subscription-one" },
      body: { overlapSeconds: 300 },
    });

    expectTypeOf(apiCredential).toEqualTypeOf<Promise<
      OneTimeSecretIssuance<ApiCredentialResource, string>
    >>();
    expectTypeOf<Awaited<typeof apiCredential>["secret"]>()
      .toEqualTypeOf<string>();
    expectTypeOf<OneTimeSecretIssuance<ApiCredentialResource>["secret"]>()
      .toEqualTypeOf<string>();
    expectTypeOf(applicationPassword).toEqualTypeOf<Promise<
      OneTimeSecretIssuance<ApplicationPasswordResource, string>
    >>();
    expectTypeOf<Awaited<typeof applicationPassword>["secret"]>()
      .toEqualTypeOf<string>();
    expectTypeOf<OneTimeSecretIssuance<ApplicationPasswordResource>["secret"]>()
      .toEqualTypeOf<string>();
    expectTypeOf(oauthClient).toEqualTypeOf<Promise<
      OneTimeSecretIssuance<OAuthClientResource, string | null>
    >>();
    expectTypeOf<Awaited<typeof oauthClient>["secret"]>()
      .toEqualTypeOf<string | null>();
    expectTypeOf<OneTimeSecretIssuance<OAuthClientResource>["secret"]>()
      .toEqualTypeOf<string | null>();
    expectTypeOf(webhookCreate).toEqualTypeOf<Promise<
      OneTimeSecretIssuance<WebhookSubscriptionResource, string>
    >>();
    expectTypeOf(webhookRotate).toEqualTypeOf<Promise<
      OneTimeSecretIssuance<WebhookSubscriptionResource, string>
    >>();
    await expect(apiCredential).resolves.toEqual(responses[0]);
    await expect(applicationPassword).resolves.toEqual(responses[1]);
    await expect(oauthClient).resolves.toEqual(responses[2]);
    await expect(webhookCreate).resolves.toEqual(responses[3]);
    await expect(webhookRotate).resolves.toEqual(responses[4]);
    expect(requests).toHaveLength(5);
    expect(requests.every((request) => (
      request.headers.get("idempotency-key") === null
    ))).toBe(true);
  });
});
