import { afterEach, describe, expect, test } from "vitest";

import {
  createMuseumFixture,
  type MuseumFixture,
} from "../src/fixture.js";

const openFixtures = new Set<MuseumFixture>();

afterEach(async () => {
  await Promise.all([...openFixtures].map((fixture) => fixture.close()));
  openFixtures.clear();
});

async function fixture() {
  const created = await createMuseumFixture();
  openFixtures.add(created);
  return created;
}

describe("museum reservation engine evidence", () => {
  test("MU-01 engine evidence: finite fixed admission commits only party sizes that fit", async () => {
    const museum = await fixture();

    const attempts = await museum.competeFixedFinite([
      { bookingId: "finite-party-three", quantity: 3 },
      { bookingId: "finite-party-two", quantity: 2 },
    ]);
    expect(attempts.filter(({ status }) => status === "fulfilled"))
      .toHaveLength(1);
    expect(attempts.filter(({ status }) => status === "rejected"))
      .toHaveLength(1);
    expect(attempts.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )?.reason).toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    const occurrence = await museum.occurrenceState("fixed-finite");
    expect(occurrence).toMatchObject({
      capacity: 4,
      capacityState: "FINITE",
    });
    expect([2, 3]).toContain(occurrence.reservedQuantity);
    expect(museum.publishedRemaining("fixed-finite")).toBe(4);
  });

  test("MU-02 engine evidence: unlimited fixed admission has no finite counter or capacity waitlist", async () => {
    const museum = await fixture();

    await expect(museum.reserveFixed("unlimited", "unlimited-one", 20))
      .resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(museum.reserveFixed("unlimited", "unlimited-two", 40))
      .resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(museum.occurrenceState("fixed-unlimited"))
      .resolves.toEqual({
        capacity: null,
        capacityState: "UNLIMITED",
        reservedQuantity: null,
      });
    expect(() => museum.unlimitedWaitlistTarget()).toThrow(
      "Unlimited occurrences cannot use a capacity waitlist",
    );
  });

  test("MU-03 engine evidence: finite flexible admission enforces overlapping quantity and reuses non-overlapping capacity", async () => {
    const museum = await fixture();

    await museum.reserveFlexible("finite", "flexible-first", 2, "10:00");
    await expect(museum.reserveFlexible(
      "finite",
      "flexible-overflow",
      2,
      "10:00",
    )).rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(museum.reserveFlexible(
      "finite",
      "flexible-later",
      3,
      "11:00",
    )).resolves.toMatchObject({ status: "CONFIRMED" });
  });

  test("MU-04 engine evidence: unlimited flexible admission keeps schedule validation without capacity rejection", async () => {
    const museum = await fixture();

    await expect(museum.reserveFlexible(
      "unlimited",
      "unlimited-flex-one",
      50,
      "10:00",
    )).resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(museum.reserveFlexible(
      "unlimited",
      "unlimited-flex-two",
      75,
      "10:00",
    )).resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(museum.reserveFlexible(
      "unlimited",
      "outside-window",
      1,
      "08:00",
    )).rejects.toMatchObject({ code: "SCHEDULE_NOT_AVAILABLE" });
  });

  test("MU-05 engine evidence: a full finite occurrence persists FIFO waitlist state without executing promotion", async () => {
    const museum = await fixture();
    await museum.reserveFixed("finite", "full-occurrence", 4);

    await expect(museum.joinFixedWaitlist("museum-waitlist", 2))
      .resolves.toMatchObject({
        promotionClaim: null,
        promotionPolicy: "FIFO_HOLD",
        quantity: 2,
        state: "WAITING",
        target: { kind: "FIXED_OCCURRENCE", occurrenceId: "fixed-finite" },
      });
    expect(museum.evidenceLimitations).toContain(
      "Waitlist promotion remains Stage 5 evidence",
    );
  });

  test("MU-06 engine evidence: a failed party-size increase preserves the stored booking and counter", async () => {
    const museum = await fixture();
    await museum.reserveFixed("finite", "party-size-booking", 2);
    await museum.reserveFixed("finite", "party-size-competitor", 2);
    const before = await museum.transitionSnapshot("party-size-booking");

    await expect(museum.changeFixedPartySize("party-size-booking", 3))
      .rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(museum.transitionSnapshot("party-size-booking"))
      .resolves.toEqual(before);
    await expect(museum.bookingState("party-size-booking")).resolves.toEqual({
      partySize: 2,
      status: "CONFIRMED",
    });
    await expect(museum.occurrenceState("fixed-finite"))
      .resolves.toMatchObject({ reservedQuantity: 4 });
    expect(museum.evidenceSurface).toBe("ENGINE_EVIDENCE");
  });
});
