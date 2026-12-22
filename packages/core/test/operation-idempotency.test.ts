import { describe, expect, expectTypeOf, test } from "vitest";

import {
  StableError,
  createApplicationResult,
  createIdempotencyClaimInput,
  createStoredIdempotencyFailure,
  createStoredIdempotencyOutcome,
  restoreStoredIdempotencyFailure,
  type ApplicationResult,
  type ApplicationResultCategory,
  type IdempotencyClaimInput,
  type IdempotencyRecord,
  type IdempotencyStore,
  type IdempotencyStoreClaimInput,
  type OperationScope,
  type StoredIdempotencyOutcome,
  type StoredIdempotencyRecordOutcome,
} from "../src/index.js";

function compileTimeStoreContract(
  store: IdempotencyStore,
  scope: OperationScope,
  input: IdempotencyStoreClaimInput,
): void {
  void store.claim(scope, input);
  void store.complete(scope, {
    claimId: "claim-one",
    outcome: createApplicationResult({
      category: "CREATED",
      payload: { bookingId: "booking-one" },
    }),
  });
  void store.fail(scope, {
    claimId: "claim-one",
    failure: createStoredIdempotencyFailure({
      code: "RECORD_NOT_FOUND",
      message: "The record was not found.",
    }),
  });
}

void compileTimeStoreContract;

describe("operation idempotency contracts", () => {
  test("uses stable operation identifiers and operation scopes without HTTP fields", () => {
    expectTypeOf<ApplicationResultCategory>().toEqualTypeOf<
      "VALUE" | "CREATED" | "ACCEPTED" | "EMPTY"
    >();
    expectTypeOf<StoredIdempotencyOutcome>()
      .toEqualTypeOf<ApplicationResult>();
    expectTypeOf<IdempotencyClaimInput>().toEqualTypeOf<{
      readonly operationId: string;
      readonly key: string;
      readonly requestValue: unknown;
    }>();
    expectTypeOf<IdempotencyStoreClaimInput>().toEqualTypeOf<{
      readonly claimId: string;
      readonly operationId: string;
      readonly keyDigest: string;
      readonly requestFingerprint: string;
      readonly legacyRequestFingerprints?: readonly string[];
      readonly retentionSeconds: number;
    }>();
    expectTypeOf<Extract<keyof IdempotencyClaimInput,
      "route" | "path" | "status" | "headers"
    >>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof ApplicationResult,
      "route" | "path" | "status" | "headers" | "body"
    >>().toEqualTypeOf<never>();
    expectTypeOf<IdempotencyRecord["operationScope"]>()
      .toEqualTypeOf<"SYSTEM" | "ORGANIZATION">();
  });

  test("creates an immutable route-independent claim input", () => {
    const requestValue = { booking: { quantity: 2 } };
    const input = createIdempotencyClaimInput({
      operationId: "booking.create",
      key: "request-key",
      requestValue,
    });
    requestValue.booking.quantity = 9;

    expect(input).toEqual({
      operationId: "booking.create",
      key: "request-key",
      requestValue: { booking: { quantity: 2 } },
    });
    expect(Object.isFrozen(input)).toBe(true);
    expect(Object.isFrozen(input.requestValue)).toBe(true);
    expect(() => createIdempotencyClaimInput({
      operationId: "booking.create",
      key: "request-key",
      requestValue: {},
      route: "/bookings",
    } as never)).toThrow("Idempotency claim input has invalid fields.");
  });

  test("creates and restores bounded stable failure outcomes", () => {
    const failure = createStoredIdempotencyFailure({
      code: "SYSTEM_RECORD_NOT_FOUND",
      message: "The system record was not found.",
      details: { recordKind: "oauth-client" },
    });
    const restored = restoreStoredIdempotencyFailure(failure);

    expectTypeOf<StoredIdempotencyRecordOutcome>().toEqualTypeOf<
      StoredIdempotencyOutcome | typeof failure
    >();
    expect(failure).toEqual({
      category: "STABLE_ERROR",
      code: "SYSTEM_RECORD_NOT_FOUND",
      message: "The system record was not found.",
      details: { recordKind: "oauth-client" },
    });
    expect(Object.isFrozen(failure)).toBe(true);
    expect(Object.isFrozen(failure.details)).toBe(true);
    expect(restored).toBeInstanceOf(StableError);
    expect(restored).toMatchObject({
      code: failure.code,
      message: failure.message,
      details: failure.details,
    });
    expect(() => createStoredIdempotencyFailure({
      code: "SYSTEM_RECORD_NOT_FOUND",
      message: "x".repeat(4_097),
    })).toThrow(/4096/);
    expect(() => createStoredIdempotencyFailure({
      code: "SYSTEM_RECORD_NOT_FOUND",
      message: "The system record was not found.",
      details: { accessToken: "unsafe" },
    })).toThrow(/unsafe key/i);
  });

  test.each(["VALUE", "CREATED", "ACCEPTED"] as const)(
    "creates a bounded immutable %s application result",
    (category) => {
      const payload = { target: { id: "record-one" } };
      const result = createApplicationResult({ category, payload });
      payload.target.id = "changed";

      expect(result).toEqual({
        category,
        payload: { target: { id: "record-one" } },
      });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.payload)).toBe(true);
      expect(createStoredIdempotencyOutcome(result)).toEqual(result);
    },
  );

  test("requires EMPTY results to carry only the explicit null payload", () => {
    expect(createApplicationResult({ category: "EMPTY", payload: null }))
      .toEqual({ category: "EMPTY", payload: null });
    expect(() => createApplicationResult({
      category: "EMPTY",
      payload: { id: "not-empty" },
    } as never)).toThrow("EMPTY application results require a null payload.");
  });

  test("supports the configured booking-series maximum within a bounded result", () => {
    const bookingIds = Array.from(
      { length: 366 },
      (_, index) => `booking-${index + 1}`,
    );
    const recurrenceIds = Array.from(
      { length: 366 },
      (_, index) => `recurrence-${index + 1}`,
    );

    const result = createApplicationResult({
      category: "CREATED",
      payload: { bookingIds, recurrenceIds },
    });

    expect(result.payload).toEqual({ bookingIds, recurrenceIds });
    expect(Object.isFrozen(result.payload)).toBe(true);
    expect(() => createApplicationResult({
      category: "VALUE",
      payload: Array.from({ length: 367 }, () => null),
    })).toThrow(TypeError);
  });

  test.each([
    { category: "HTTP_201", payload: null },
    { category: "CREATED", payload: undefined },
    { category: "CREATED", payload: "x".repeat(4_097) },
    { category: "CREATED", payload: { accessToken: "raw-secret" } },
    {
      category: "CREATED",
      payload: { id: "record-one" },
      status: 201,
    },
  ])("rejects an invalid or HTTP-shaped application result %#", (input) => {
    expect(() => createApplicationResult(input as never)).toThrow(TypeError);
  });
});
