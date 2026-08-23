import { afterEach, describe, expect, test } from "vitest";

import {
  createSalonFixture,
  salonEvidenceDate,
  type SalonFixture,
} from "../src/fixture.js";

const openFixtures = new Set<SalonFixture>();

afterEach(async () => {
  await Promise.all([...openFixtures].map((fixture) => fixture.close()));
  openFixtures.clear();
});

async function fixture() {
  const created = await createSalonFixture();
  openFixtures.add(created);
  return created;
}

describe("salon reservation engine evidence", () => {
  test("SA-01 engine evidence: selected assignment follows that eligible stylist and schedule", async () => {
    const salon = await fixture();

    await expect(salon.availabilityForStylist(
      "stylist-eligible",
      salonEvidenceDate,
    )).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({
        startInstant: `${salonEvidenceDate}T10:00:00.000Z`,
      }),
    ]));
    await expect(salon.reserveSelected("selected-booking"))
      .resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(salon.allocationTargets("selected-booking"))
      .resolves.toEqual(["stylist-eligible"]);
  });

  test("SA-02 engine evidence: automatic assignment uses only explicitly eligible stylists", async () => {
    const salon = await fixture();

    await expect(salon.reserveAutomatic("automatic-booking"))
      .resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(salon.allocationTargets("automatic-booking"))
      .resolves.toEqual(["stylist-eligible"]);
    expect(salon.employeeResources()).toContain("stylist-ineligible");
  });

  test("SA-03 engine evidence: approval-deferred assignment reserves pool capacity then commits one stylist", async () => {
    const salon = await fixture();

    await expect(salon.submitDeferred("deferred-booking")).resolves.toEqual({
      allocationTargets: ["stylist-pool"],
      status: "PENDING",
    });
    await expect(salon.approveDeferred("deferred-booking")).resolves.toEqual({
      allocationTargets: ["stylist-eligible"],
      status: "CONFIRMED",
    });
    await salon.submitDeferred("deferred-conflict");
    await expect(salon.approveDeferred("deferred-conflict"))
      .rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(salon.bookingState("deferred-conflict")).resolves.toEqual({
      allocationTargets: ["stylist-pool"],
      status: "PENDING",
    });
  });

  test("SA-04 engine evidence: manual assignment requires manager authority before confirmation", async () => {
    const salon = await fixture();

    await expect(salon.submitManual("manual-booking")).resolves.toEqual({
      allocationTargets: [],
      status: "PENDING",
    });
    await expect(salon.assignManual("employee", "manual-booking"))
      .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(salon.assignManual("manager", "manual-booking"))
      .resolves.toEqual({
        allocationTargets: ["stylist-eligible"],
        status: "CONFIRMED",
      });
  });

  test("SA-05 engine evidence: specific and automatic contenders cannot exceed the last eligible stylist", async () => {
    const salon = await fixture();
    const results = await salon.competeForLastStylist();

    expect(results.filter(({ status }) => status === "fulfilled"))
      .toHaveLength(1);
    expect(results.filter(({ status }) => status === "rejected"))
      .toHaveLength(1);
    expect(results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )?.reason).toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(salon.committedTargets()).resolves.toEqual([
      "stylist-eligible",
    ]);
    expect(salon.evidenceSurface).toBe("ENGINE_EVIDENCE");
    expect(salon.evidenceLimitations).toContain(
      "Browser presentation and administration remain Stage 3 evidence",
    );
  });
});
