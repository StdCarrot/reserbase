import * as core from "../src/index.js";
import { describe, expect, test } from "vitest";

type WaitlistTarget = Readonly<Record<string, unknown>>;
type WaitlistEntry = Readonly<{
  eligibility: Readonly<{ reason?: string; status: string }>;
  offerExpiresAt: string | null;
  promotionClaim: Readonly<{ claimId: string; claimedAt: string }> | null;
  promotionPolicy: string;
  quantity: number;
  state: string;
  target: WaitlistTarget;
}>;

const api = core as unknown as Record<string, unknown>;

function requireFunction<T extends (...arguments_: never[]) => unknown>(
  name: string,
): T {
  const value = api[name];
  if (typeof value !== "function") {
    throw new TypeError(`${name} export is missing.`);
  }
  return value as T;
}

function fixedTarget(overrides: Record<string, unknown> = {}) {
  return requireFunction<(value: Record<string, unknown>) => WaitlistTarget>(
    "createFixedOccurrenceWaitlistTarget",
  )({
    kind: "FIXED_OCCURRENCE",
    serviceOfferingId: "offering-class",
    scopeNodeId: "academy",
    occurrenceId: "occurrence-2026-08-03",
    bookingSeriesId: "series-summer",
    recurrenceId: "20260803T090000Z",
    capacityState: "FINITE",
    ...overrides,
  });
}

function onDemandTarget() {
  return requireFunction<(value: Record<string, unknown>) => WaitlistTarget>(
    "createOnDemandWaitlistTarget",
  )({
    kind: "ON_DEMAND",
    serviceOfferingId: "offering-repair",
    scopeNodeId: "garage",
    startInstant: "2026-08-04T01:00:00.000Z",
    endInstant: "2026-08-04T02:30:00.000Z",
    timeZone: "Asia/Seoul",
    resourcePreferences: [{ targetKind: "RESOURCE", targetId: "bay-2" }],
  });
}

function entry(
  target: WaitlistTarget,
  overrides: Record<string, unknown> = {},
) {
  return requireFunction<(value: Record<string, unknown>) => WaitlistEntry>(
    "createWaitlistEntry",
  )({
    organizationId: "organization-a",
    waitlistEntryId: "waitlist-1",
    createdByPrincipalId: "customer-a",
    target,
    quantity: 2,
    promotionPolicy: "FIFO_HOLD",
    state: "WAITING",
    eligibility: { status: "ELIGIBLE" },
    offerExpiresAt: null,
    promotionClaim: null,
    createdAt: "2026-07-16T10:00:00.000Z",
    updatedAt: "2026-07-16T10:00:00.000Z",
    ...overrides,
  });
}

describe("waitlist contracts", () => {
  test("creates immutable fixed-occurrence entries per series occurrence", () => {
    const target = fixedTarget();
    const value = entry(target);

    expect(value.target).toEqual(expect.objectContaining({
      kind: "FIXED_OCCURRENCE",
      occurrenceId: "occurrence-2026-08-03",
      bookingSeriesId: "series-summer",
      recurrenceId: "20260803T090000Z",
    }));
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.target)).toBe(true);
    expect(Object.isFrozen(value.eligibility)).toBe(true);
    expect(() => requireFunction<(value: WaitlistEntry) => WaitlistEntry>(
      "requireCreatedWaitlistEntry",
    )({ ...value })).toThrow("Waitlist entry must be created by createWaitlistEntry.");
  });

  test("creates immutable exact on-demand targets and preferences", () => {
    const target = onDemandTarget();
    const value = entry(target);

    expect(value.target).toEqual(expect.objectContaining({
      kind: "ON_DEMAND",
      startInstant: "2026-08-04T01:00:00.000Z",
      endInstant: "2026-08-04T02:30:00.000Z",
      timeZone: "Asia/Seoul",
      resourcePreferences: [{
        targetKind: "RESOURCE",
        targetId: "bay-2",
      }],
    }));
    expect(Object.isFrozen(value.target.resourcePreferences)).toBe(true);
    expect(Object.isFrozen(
      (value.target.resourcePreferences as readonly object[])[0],
    )).toBe(true);
  });

  test.each(["FIFO_HOLD", "AUTO_CONFIRM", "MANUAL"])(
    "accepts the %s promotion policy",
    (promotionPolicy) => {
      expect(entry(fixedTarget(), { promotionPolicy }).promotionPolicy)
        .toBe(promotionPolicy);
    },
  );

  test.each(["WAITING", "OFFERED", "PROMOTED", "REMOVED", "EXPIRED"])(
    "accepts the %s state",
    (state) => {
      const offerExpiresAt = state === "OFFERED"
        ? "2026-07-16T10:15:00.000Z"
        : null;
      expect(entry(fixedTarget(), { state, offerExpiresAt }).state).toBe(state);
    },
  );

  test("records bounded ineligibility reasons without changing quantity", () => {
    const value = entry(fixedTarget(), {
      quantity: 4,
      eligibility: {
        status: "INELIGIBLE",
        reason: "PARTY_SIZE_EXCEEDS_AVAILABLE_CAPACITY",
      },
    });

    expect(value.quantity).toBe(4);
    expect(value.eligibility).toEqual({
      status: "INELIGIBLE",
      reason: "PARTY_SIZE_EXCEEDS_AVAILABLE_CAPACITY",
    });
  });

  test("rejects capacity waitlisting for an unlimited occurrence", () => {
    expect(() => fixedTarget({ capacityState: "UNLIMITED" })).toThrow(
      "Unlimited occurrences cannot use a capacity waitlist.",
    );
  });

  test("requires both identifiers for a per-occurrence series entry", () => {
    expect(() => fixedTarget({ recurrenceId: null })).toThrow(
      "Series waitlist targets require both series and recurrence identifiers.",
    );
    expect(() => fixedTarget({ bookingSeriesId: null })).toThrow(
      "Series waitlist targets require both series and recurrence identifiers.",
    );
  });

  test("claims an eligible waiting entry once and returns only an inventory request", () => {
    const value = entry(onDemandTarget());
    const claim = requireFunction<(
      value: WaitlistEntry,
      input: Record<string, unknown>,
    ) => Readonly<{ entry: WaitlistEntry; reservationRequest: object }>>(
      "claimWaitlistPromotion",
    )(value, {
      claimId: "claim-1",
      claimedAt: "2026-07-16T10:01:00.000Z",
    });

    expect(claim.entry.promotionClaim).toEqual({
      claimId: "claim-1",
      claimedAt: "2026-07-16T10:01:00.000Z",
    });
    expect(claim.reservationRequest).toEqual({
      waitlistEntryId: "waitlist-1",
      serviceOfferingId: "offering-repair",
      scopeNodeId: "garage",
      quantity: 2,
      target: value.target,
    });
    expect(claim.reservationRequest).not.toHaveProperty("payment");
    expect(claim.reservationRequest).not.toHaveProperty("notification");
    expect(Object.isFrozen(claim.reservationRequest)).toBe(true);
    expect(() => requireFunction<(
      value: WaitlistEntry,
      input: Record<string, unknown>,
    ) => unknown>("claimWaitlistPromotion")(claim.entry, {
      claimId: "claim-2",
      claimedAt: "2026-07-16T10:02:00.000Z",
    })).toThrow("Waitlist entry already has a promotion claim.");
  });

  test("creates immutable authenticated repository claim inputs", () => {
    const target = fixedTarget();
    const input = requireFunction<(
      value: Record<string, unknown>,
    ) => Readonly<Record<string, unknown>>>(
      "createWaitlistPromotionClaimInput",
    )({ target, availableQuantity: 2, claimId: "claim-port" });
    const byId = requireFunction<(
      value: Record<string, unknown>,
    ) => Readonly<Record<string, unknown>>>(
      "createWaitlistPromotionClaimByIdInput",
    )({
      target,
      availableQuantity: 2,
      claimId: "claim-port-manual",
      waitlistEntryId: "entry-manual",
    });

    expect(Object.isFrozen(input)).toBe(true);
    expect(Object.isFrozen(byId)).toBe(true);
    expect(() => requireFunction<(value: object) => object>(
      "requireCreatedWaitlistPromotionClaimInput",
    )({ ...input })).toThrow(
      "Waitlist promotion claim input must be created by its factory.",
    );
    expect(() => requireFunction<(value: object) => object>(
      "requireCreatedWaitlistPromotionClaimByIdInput",
    )({ ...byId })).toThrow(
      "Waitlist promotion claim-by-id input must be created by its factory.",
    );
  });

  test("rejects claims for ineligible and non-waiting entries", () => {
    const claim = requireFunction<(
      value: WaitlistEntry,
      input: Record<string, unknown>,
    ) => unknown>("claimWaitlistPromotion");
    expect(() => claim(entry(fixedTarget(), {
      eligibility: { status: "INELIGIBLE", reason: "OUTSIDE_ELIGIBILITY" },
    }), {
      claimId: "claim-ineligible",
      claimedAt: "2026-07-16T10:01:00.000Z",
    })).toThrow("Only eligible waiting entries can be claimed.");
    expect(() => claim(entry(fixedTarget(), {
      state: "REMOVED",
    }), {
      claimId: "claim-removed",
      claimedAt: "2026-07-16T10:01:00.000Z",
    })).toThrow("Only eligible waiting entries can be claimed.");
  });

  test("rejects a promotion claim that predates the latest entry update", () => {
    const claim = requireFunction<(
      value: WaitlistEntry,
      input: Record<string, unknown>,
    ) => unknown>("claimWaitlistPromotion");
    expect(() => claim(entry(fixedTarget(), {
      updatedAt: "2026-07-16T10:05:00.000Z",
    }), {
      claimId: "claim-stale",
      claimedAt: "2026-07-16T10:02:00.000Z",
    })).toThrow("Waitlist promotion claim predates the entry.");
  });

  test("completes hold and automatic promotions and expires an elapsed offer", () => {
    const claim = requireFunction<(
      value: WaitlistEntry,
      input: Record<string, unknown>,
    ) => Readonly<{ entry: WaitlistEntry }>>(
      "claimWaitlistPromotion",
    )(entry(fixedTarget()), {
      claimId: "claim-complete",
      claimedAt: "2026-07-16T10:01:00.000Z",
    });
    const complete = requireFunction<(
      value: WaitlistEntry,
      input: Record<string, unknown>,
    ) => WaitlistEntry>("completeWaitlistPromotion");
    const offered = complete(claim.entry, {
      completedAt: "2026-07-16T10:02:00.000Z",
      offerExpiresAt: "2026-07-16T10:17:00.000Z",
    });
    expect(offered).toMatchObject({
      state: "OFFERED",
      offerExpiresAt: "2026-07-16T10:17:00.000Z",
    });
    expect(requireFunction<(
      value: WaitlistEntry,
      input: Record<string, unknown>,
    ) => WaitlistEntry>("expireWaitlistOffer")(offered, {
      expiredAt: "2026-07-16T10:17:00.000Z",
    })).toMatchObject({ state: "EXPIRED", offerExpiresAt: null });

    const automaticClaim = requireFunction<(
      value: WaitlistEntry,
      input: Record<string, unknown>,
    ) => Readonly<{ entry: WaitlistEntry }>>(
      "claimWaitlistPromotion",
    )(entry(fixedTarget(), { promotionPolicy: "AUTO_CONFIRM" }), {
      claimId: "claim-automatic-complete",
      claimedAt: "2026-07-16T10:01:00.000Z",
    });
    expect(complete(automaticClaim.entry, {
      completedAt: "2026-07-16T10:02:00.000Z",
      offerExpiresAt: null,
    })).toMatchObject({ state: "PROMOTED", offerExpiresAt: null });
    expect(() => requireFunction<(
      value: WaitlistEntry,
      input: Record<string, unknown>,
    ) => WaitlistEntry>("expireWaitlistOffer")(offered, {
      expiredAt: "2026-07-16T10:16:59.999Z",
    })).toThrow("Waitlist offer expiration predates the offer deadline.");
  });
});
