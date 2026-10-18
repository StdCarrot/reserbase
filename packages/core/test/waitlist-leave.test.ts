import { describe, expect, expectTypeOf, test } from "vitest";

import {
  createFixedOccurrenceWaitlistTarget,
  createWaitlistEntry,
  createWaitlistLeaveCompareAndSetInput,
  leaveWaitlistEntry,
  requireCreatedWaitlistLeaveCompareAndSetInput,
  type WaitlistEntry,
  type WaitlistLeaveCompareAndSetInput,
  type WaitlistRepository,
} from "../src/index.js";

function entry(
  state: WaitlistEntry["state"],
  overrides: Partial<WaitlistEntry> = {},
) {
  return createWaitlistEntry({
    organizationId: "organization-a",
    waitlistEntryId: "waitlist-one",
    createdByPrincipalId: "customer-a",
    target: createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: "offering-a",
      scopeNodeId: "scope-a",
      occurrenceId: "occurrence-a",
      bookingSeriesId: null,
      recurrenceId: null,
      capacityState: "FINITE",
    }),
    quantity: 2,
    promotionPolicy: "FIFO_HOLD",
    state,
    eligibility: { status: "ELIGIBLE" },
    offerExpiresAt: state === "OFFERED"
      ? "2026-07-21T00:15:00.000Z"
      : null,
    promotionClaim: state === "OFFERED"
      ? { claimId: "claim-one", claimedAt: "2026-07-21T00:01:00.000Z" }
      : null,
    createdAt: "2026-07-21T00:00:00.000Z",
    updatedAt: "2026-07-21T00:01:00.000Z",
    ...overrides,
  });
}

describe("waitlist leave", () => {
  test.each(["WAITING", "OFFERED"] as const)(
    "moves %s to REMOVED without producing inventory work",
    (state) => {
      const current = entry(state);
      const removed = leaveWaitlistEntry(current, {
        removedAt: "2026-07-21T00:02:00.000Z",
      });

      expect(removed).toEqual({
        ...current,
        state: "REMOVED",
        offerExpiresAt: null,
        updatedAt: "2026-07-21T00:02:00.000Z",
      });
      expect(removed).not.toHaveProperty("reservationRequest");
      expect(removed).not.toHaveProperty("inventory");
      expect(Object.isFrozen(removed)).toBe(true);
    },
  );

  test.each(["PROMOTED", "REMOVED", "EXPIRED"] as const)(
    "rejects leaving a %s entry without creating a new state",
    (state) => {
      const current = entry(state);
      expect(() => leaveWaitlistEntry(current, {
        removedAt: "2026-07-21T00:02:00.000Z",
      })).toThrow("Only waiting or offered waitlist entries can be removed.");
      expect(current.state).toBe(state);
    },
  );

  test("rejects a stale removal timestamp", () => {
    expect(() => leaveWaitlistEntry(entry("WAITING"), {
      removedAt: "2026-07-21T00:00:59.999Z",
    })).toThrow("Waitlist removal predates the entry.");
  });

  test("defines an authenticated compare-and-set repository input", () => {
    expectTypeOf<keyof WaitlistRepository>().toEqualTypeOf<
      | "insert"
      | "findById"
      | "claimNext"
      | "claimById"
      | "compareAndSetRemoved"
      | "completePromotion"
      | "expirePromotion"
    >();
    expectTypeOf<WaitlistLeaveCompareAndSetInput>().toEqualTypeOf<{
      readonly expectedState: "WAITING" | "OFFERED";
      readonly expectedUpdatedAt: string;
      readonly removedEntry: WaitlistEntry;
    }>();

    const current = entry("OFFERED");
    const removed = leaveWaitlistEntry(current, {
      removedAt: "2026-07-21T00:02:00.000Z",
    });
    const input = createWaitlistLeaveCompareAndSetInput({
      expectedState: "OFFERED",
      expectedUpdatedAt: current.updatedAt,
      removedEntry: removed,
    });

    expect(input).toEqual({
      expectedState: "OFFERED",
      expectedUpdatedAt: "2026-07-21T00:01:00.000Z",
      removedEntry: removed,
    });
    expect(Object.isFrozen(input)).toBe(true);
    expect(requireCreatedWaitlistLeaveCompareAndSetInput(input)).toBe(input);
    expect(() => requireCreatedWaitlistLeaveCompareAndSetInput({ ...input }))
      .toThrow(
        "Waitlist leave compare-and-set input must be created by its factory.",
      );
  });

  test("rejects a compare-and-set input that does not describe one transition", () => {
    const current = entry("WAITING");
    const removed = leaveWaitlistEntry(current, {
      removedAt: "2026-07-21T00:02:00.000Z",
    });
    expect(() => createWaitlistLeaveCompareAndSetInput({
      expectedState: "PROMOTED",
      expectedUpdatedAt: current.updatedAt,
      removedEntry: removed,
    } as never)).toThrow("Waitlist leave compare-and-set state is invalid.");
    expect(() => createWaitlistLeaveCompareAndSetInput({
      expectedState: "WAITING",
      expectedUpdatedAt: "2026-07-21T00:03:00.000Z",
      removedEntry: removed,
    })).toThrow("Waitlist leave compare-and-set timestamps are invalid.");
  });
});
