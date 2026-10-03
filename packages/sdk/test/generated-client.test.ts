import { readFileSync } from "node:fs";

import { describe, expect, expectTypeOf, test, vi } from "vitest";

import {
  CORE_OPERATIONS,
  ReserbaseApiError,
  createReserbaseClient,
  type ApiCredentialResource,
  type ApplicationPasswordResource,
  type OAuthClientResource,
  type OneTimeSecretIssuance,
} from "../src/generated/v1.js";

describe("generated v1 client", () => {
  test("contains every core operation without a server runtime dependency", () => {
    const source = readFileSync(
      new URL("../src/generated/v1.ts", import.meta.url),
      "utf8",
    );
    expect(CORE_OPERATIONS).toHaveLength(93);
    expect(new Set(CORE_OPERATIONS.map(({ operationId }) => operationId)).size)
      .toBe(93);
    expect(CORE_OPERATIONS.filter(({ resultPolicy }) => (
      resultPolicy === "ONE_TIME_SECRET"
    )).map(({ operationId }) => operationId)).toEqual([
      "apiCredential.create",
      "applicationPassword.create",
      "oauthClient.create",
    ]);
    expect(CORE_OPERATIONS.filter(({ resultPolicy }) => (
      resultPolicy === "APPLICATION"
    ))).toHaveLength(90);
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
  });

  test("sends path, query, organization, idempotency, and JSON body fields", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      expect(request.url).toBe(
        "https://api.example.test/api/reserbase/v1/bookings?cursor=next%2Fpage&limit=25",
      );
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

    await expect(client.bookingCreate({
      organizationId: "organization-one",
      idempotencyKey: "booking-key",
      query: { cursor: "next/page", limit: 25 },
      body: { serviceOfferingId: "offering-one", partySize: 1 },
    })).resolves.toEqual({ bookingId: "booking-one" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("interpolates path fields and exposes stable API errors", async () => {
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const request = input instanceof Request ? input : new Request(input);
      expect(request.url).toBe(
        "https://api.example.test/api/reserbase/v1/bookings/booking%2Fone",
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
      path: { bookingId: "booking/one" },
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
    await expect(apiCredential).resolves.toEqual(responses[0]);
    await expect(applicationPassword).resolves.toEqual(responses[1]);
    await expect(oauthClient).resolves.toEqual(responses[2]);
    expect(requests).toHaveLength(3);
    expect(requests.every((request) => (
      request.headers.get("idempotency-key") === null
    ))).toBe(true);
  });
});
