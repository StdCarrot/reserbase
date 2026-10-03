import { describe, expect, expectTypeOf, test } from "vitest";

import {
  createAuditAppendInput,
  createIdempotencyClaimInput,
  createStoredIdempotencyOutcome,
  type AuditAppendInput,
  type AuditEntry,
  type AuditStore,
  type IdempotencyClaim,
  type IdempotencyClaimInput,
  type IdempotencyCompletionInput,
  type IdempotencyRecord,
  type IdempotencyStore,
  type IdempotencyStoreClaimInput,
  type OperationScope,
  type StoredIdempotencyOutcome,
  type StoredIdempotencyRecordOutcome,
  type TrustedOrganizationContext,
} from "../src/index.js";

function compileTimePortContracts(
  auditStore: AuditStore,
  idempotencyStore: IdempotencyStore,
  operationScope: OperationScope,
  context: TrustedOrganizationContext,
  auditInput: AuditAppendInput,
  storeClaimInput: IdempotencyStoreClaimInput,
  completionInput: IdempotencyCompletionInput,
): void {
  void auditStore.append(context, auditInput);
  void auditStore.list(context);
  void idempotencyStore.claim(operationScope, storeClaimInput);
  void idempotencyStore.complete(operationScope, completionInput);

  // @ts-expect-error Audit entries are append-only.
  void auditStore.update(context, "audit-one", auditInput);
  // @ts-expect-error Audit entries cannot be deleted.
  void auditStore.delete(context, "audit-one");
  void idempotencyStore.claim(operationScope, {
    operationId: "booking.create",
    // @ts-expect-error Persistence receives digests, not a raw idempotency key.
    key: "raw-key",
    requestValue: {},
  });
}

void compileTimePortContracts;

describe("audit foundation contracts", () => {
  test("defines caller input separately from derived stored fields", () => {
    expectTypeOf<AuditAppendInput>().toEqualTypeOf<{
      readonly auditEntryId: string;
      readonly action: string;
      readonly target: Readonly<{ type: string; id: string }>;
      readonly changeSummary: Readonly<Record<string, unknown>>;
    }>();
    expectTypeOf<AuditEntry>().toMatchTypeOf<{
      readonly auditEntryId: string;
      readonly organizationId: string;
      readonly actorPrincipalId: string;
      readonly requestId: string;
      readonly action: string;
      readonly target: Readonly<{ type: string; id: string }>;
      readonly changeSummary: Readonly<Record<string, unknown>>;
      readonly timestamp: string;
    }>();
    expectTypeOf<keyof AuditStore>().toEqualTypeOf<"append" | "list">();
    expectTypeOf<Extract<keyof AuditAppendInput,
      "organizationId" | "actorPrincipalId" | "requestId" | "timestamp"
    >>().toEqualTypeOf<never>();
  });

  test("creates a bounded immutable append input", () => {
    const supplied = {
      auditEntryId: "audit-one",
      action: "membership.roles.changed",
      target: { type: "membership", id: "membership-one" },
      changeSummary: {
        roles: ["MANAGER"],
        nested: { active: true },
      },
    };

    const input = createAuditAppendInput(supplied);
    supplied.target.id = "changed";
    supplied.changeSummary.roles[0] = "CUSTOMER";
    supplied.changeSummary.nested.active = false;

    expect(input).toEqual({
      auditEntryId: "audit-one",
      action: "membership.roles.changed",
      target: { type: "membership", id: "membership-one" },
      changeSummary: {
        roles: ["MANAGER"],
        nested: { active: true },
      },
    });
    expect(Object.isFrozen(input)).toBe(true);
    expect(Object.isFrozen(input.target)).toBe(true);
    expect(Object.isFrozen(input.changeSummary)).toBe(true);
    expect(Object.isFrozen(input.changeSummary.roles)).toBe(true);
  });

  test.each([
    {},
    {
      auditEntryId: "audit-one",
      action: "membership.roles.changed",
      target: { type: "membership", id: "membership-one" },
    },
    {
      auditEntryId: "audit-one",
      action: "",
      target: { type: "membership", id: "membership-one" },
      changeSummary: {},
    },
    {
      auditEntryId: "audit-one",
      action: "membership.roles.changed",
      target: { type: "membership", id: "" },
      changeSummary: {},
    },
    {
      auditEntryId: "audit-one",
      action: "membership.roles.changed",
      target: { type: "membership", id: "membership-one" },
      changeSummary: { values: Array.from({ length: 65 }, () => null) },
    },
  ])("rejects an incomplete or unbounded append input %#", (input) => {
    expect(() => createAuditAppendInput(input as never)).toThrow(TypeError);
  });

  test.each([
    "password",
    "accessToken",
    "credential",
    "session_cookie",
    "providerSecret",
  ])("rejects the sensitive summary key %s", (key) => {
    expect(() => createAuditAppendInput({
      auditEntryId: "audit-one",
      action: "membership.roles.changed",
      target: { type: "membership", id: "membership-one" },
      changeSummary: { [key]: "not-stored" },
    })).toThrow(TypeError);
  });
});

describe("idempotency foundation contracts", () => {
  test("defines raw claim input separately from persisted digests and times", () => {
    expectTypeOf<IdempotencyClaimInput>().toEqualTypeOf<{
      readonly operationId: string;
      readonly key: string;
      readonly requestValue: unknown;
    }>();
    expectTypeOf<Extract<
      IdempotencyRecord,
      { readonly operationScope: "ORGANIZATION" }
    >>().toMatchTypeOf<{
      readonly claimId: string;
      readonly organizationId: string;
      readonly principalId: string;
      readonly operationScope: "ORGANIZATION";
      readonly operationId: string;
      readonly keyDigest: string;
      readonly requestFingerprint: string;
      readonly status: "PENDING" | "COMPLETED";
      readonly createdAt: string;
      readonly expiresAt: string;
      readonly outcome: StoredIdempotencyRecordOutcome | null;
    }>();
    expectTypeOf<IdempotencyClaim>().toEqualTypeOf<
      | Readonly<{ state: "STARTED"; claimId: string }>
      | Readonly<{ state: "REPLAY"; outcome: StoredIdempotencyOutcome }>
    >();
    expectTypeOf<Extract<keyof IdempotencyRecord, "key" | "requestValue">>()
      .toEqualTypeOf<never>();
  });

  test("creates a frozen bounded claim input without derived fields", () => {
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
  });

  test("creates only bounded transport-neutral application data", () => {
    const outcome = createStoredIdempotencyOutcome({
      category: "CREATED",
      payload: { bookingId: "booking-one" },
    });

    expect(outcome).toEqual({
      category: "CREATED",
      payload: { bookingId: "booking-one" },
    });
    expect(Object.isFrozen(outcome)).toBe(true);
    expect(Object.isFrozen(outcome.payload)).toBe(true);
  });

  test.each([
    { accessToken: "raw-secret" },
    { nested: { password: "pw" } },
    { values: [{ provider_credential: "raw-secret" }] },
    { sessionCookie: "raw-secret" },
  ])("rejects a recursively sensitive stored outcome body %#", (body) => {
    expect(() => createStoredIdempotencyOutcome({
      category: "CREATED",
      payload: body,
    })).toThrow(TypeError);
  });

  test.each([
    { category: "UNKNOWN", payload: null },
    { category: "EMPTY", payload: {} },
    { category: "CREATED", payload: "x".repeat(4_097) },
    { category: "CREATED", payload: undefined },
    { category: "CREATED", payload: null, status: 201 },
  ])("rejects an unsafe stored outcome %#", (input) => {
    expect(() => createStoredIdempotencyOutcome(input as never)).toThrow(
      TypeError,
    );
  });
});

describe("credential-value key classification", () => {
  test.each([
    "accesstoken",
    "providersecret",
    "sessioncookie",
    "passwordhash",
    "to-ken",
    "pass-word",
    "ａｃｃｅｓｓＴｏｋｅｎ",
    "tóken",
    "cookieConsentToken",
    "tokenizationAccessToken",
  ])("rejects the composed sensitive key %s for audit and outcomes", (key) => {
    const bodies = [
      { [key]: "not-stored" },
      { nested: { [key]: "not-stored" } },
      { values: [{ [key]: "not-stored" }] },
    ];

    for (const body of bodies) {
      expect(() => createAuditAppendInput({
        auditEntryId: "audit-one",
        action: "membership.roles.changed",
        target: { type: "membership", id: "membership-one" },
        changeSummary: body,
      })).toThrow(TypeError);
      expect(() => createStoredIdempotencyOutcome({
        category: "VALUE",
        payload: body,
      })).toThrow(TypeError);
    }
  });

  test.each([
    "tokenizationStatus",
    "secretaryId",
    "cookieConsent",
  ])("allows the non-credential domain key %s for audit and outcomes", (key) => {
    const bodies = [
      { [key]: "safe" },
      { nested: { [key]: "safe" } },
      { values: [{ [key]: "safe" }] },
    ];

    for (const body of bodies) {
      expect(createAuditAppendInput({
        auditEntryId: "audit-one",
        action: "membership.roles.changed",
        target: { type: "membership", id: "membership-one" },
        changeSummary: body,
      }).changeSummary).toEqual(body);
      expect(createStoredIdempotencyOutcome({
        category: "VALUE",
        payload: body,
      }).payload).toEqual(body);
    }
  });
});
