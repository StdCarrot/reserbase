import { readFileSync } from "node:fs";

import { describe, expect, test, vi } from "vitest";

import {
  CORE_OPERATIONS,
  ReserbaseApiError,
  createReserbaseClient,
} from "../src/generated/v1.js";

describe("generated v1 client", () => {
  test("contains every core operation without a server runtime dependency", () => {
    const source = readFileSync(
      new URL("../src/generated/v1.ts", import.meta.url),
      "utf8",
    );
    expect(CORE_OPERATIONS).toHaveLength(87);
    expect(new Set(CORE_OPERATIONS.map(({ operationId }) => operationId)).size)
      .toBe(87);
    expect(source).not.toContain("@reserbase/server");
    expect(source).not.toContain(process.cwd());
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
});
