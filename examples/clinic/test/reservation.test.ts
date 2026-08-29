import { afterEach, describe, expect, test } from "vitest";

import {
  clinicEvidenceInstants,
  createClinicFixture,
  type ClinicFixture,
} from "../src/fixture.js";

const openFixtures = new Set<ClinicFixture>();

afterEach(async () => {
  await Promise.all([...openFixtures].map((fixture) => fixture.close()));
  openFixtures.clear();
});

async function fixture() {
  const created = await createClinicFixture();
  openFixtures.add(created);
  return created;
}

describe("clinic reservation engine evidence", () => {
  test("CL-01 engine evidence: a specified specialty and eligible practitioner in scope are booked together", async () => {
    const clinic = await fixture();

    await expect(clinic.reserve({
      bookingId: "specified-pair",
      practitionerId: "practitioner-cardiology",
      specialtyId: "cardiology",
    })).resolves.toMatchObject({
      outcome: { category: "CREATED", payload: { status: "CONFIRMED" } },
      practitionerId: "practitioner-cardiology",
      specialtyId: "cardiology",
    });
    await expect(clinic.allocations("specified-pair")).resolves.toEqual([
      expect.objectContaining({ targetId: "practitioner-cardiology" }),
    ]);
  });

  test("CL-02 engine evidence: a specialty-only request selects an explicitly eligible practitioner", async () => {
    const clinic = await fixture();

    await expect(clinic.reserve({
      bookingId: "specialty-only",
      specialtyId: "cardiology",
    })).resolves.toMatchObject({
      practitionerId: "practitioner-cardiology",
      specialtyId: "cardiology",
    });
  });

  test("CL-03 engine evidence: a practitioner-only request derives an accepted specialty", async () => {
    const clinic = await fixture();

    await expect(clinic.reserve({
      bookingId: "practitioner-only",
      practitionerId: "practitioner-general",
    })).resolves.toMatchObject({
      practitionerId: "practitioner-general",
      specialtyId: "general",
    });
  });

  test("CL-04 engine evidence: an unspecified request stays inside the configured general pool", async () => {
    const clinic = await fixture();

    const result = await clinic.reserve({ bookingId: "general-pool" });

    expect(result).toMatchObject({
      practitionerId: "practitioner-general",
      specialtyId: "general",
    });
    expect(clinic.generalPool()).toEqual(["practitioner-general"]);
    expect(clinic.organizationPractitioners()).toContain("practitioner-unlisted");
    expect(clinic.generalPool()).not.toContain("practitioner-unlisted");
  });

  test("CL-05 engine evidence: an incompatible pairing fails before inventory is reserved", async () => {
    const clinic = await fixture();
    const before = await clinic.counts();

    await expect(clinic.reserve({
      bookingId: "incompatible-pair",
      practitionerId: "practitioner-general",
      specialtyId: "cardiology",
    })).rejects.toMatchObject({ code: "PRACTITIONER_ELIGIBILITY_REJECTED" });
    await expect(clinic.reserve({
      bookingId: "outside-scope",
      practitionerId: "practitioner-outside-scope",
      specialtyId: "cardiology",
    })).rejects.toMatchObject({ code: "PRACTITIONER_ELIGIBILITY_REJECTED" });
    await expect(clinic.counts()).resolves.toEqual(before);
  });

  test("CL-06 engine evidence: persisted scheduling metadata excludes clinical records and invented fields", async () => {
    const clinic = await fixture();
    const result = await clinic.reserve({
      bookingId: "minimal-scheduling-data",
      practitionerId: "practitioner-general",
      specialtyId: "general",
      schedulingFields: { visitType: "INITIAL" },
    });

    await expect(clinic.bookingSnapshot("minimal-scheduling-data"))
      .resolves.toEqual({
        createdByPrincipalId: "customer",
        endInstant: clinicEvidenceInstants.end,
        externalIdentifiers: { clinicIntakeId: "intake-minimal-scheduling-data" },
        metadata: {
          practitionerId: "practitioner-general",
          schedulingFields: { visitType: "INITIAL" },
          specialtyId: "general",
        },
        startInstant: clinicEvidenceInstants.start,
        timeZone: "UTC",
      });
    const serializedEvidence = JSON.stringify({
      audit: await clinic.auditSummary("minimal-scheduling-data"),
      booking: await clinic.bookingSnapshot("minimal-scheduling-data"),
      outcome: result.outcome,
    });
    expect(serializedEvidence)
      .not.toMatch(/diagnosis|prescription|clinicalNotes|medicalRecord/i);
  });

  test("CL-07 engine evidence: last eligible capacity cannot fall back to another specialty or scope", async () => {
    const clinic = await fixture();

    const attempts = await clinic.competeReservations(Array.from(
      { length: 4 },
      (_, index) => ({
        bookingId: `cardiology-contender-${index}`,
        specialtyId: "cardiology",
      }),
    ));

    expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const losers = attempts.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(losers).toHaveLength(3);
    expect(losers.every(({ reason }) => (
      typeof reason === "object"
      && reason !== null
      && "code" in reason
      && reason.code === "INVENTORY_CAPACITY_CONFLICT"
    ))).toBe(true);
    await expect(clinic.committedAllocationTargets()).resolves.toEqual([
      "practitioner-cardiology",
    ]);
    await expect(clinic.availableIneligiblePractitioners()).resolves.toEqual([
      "practitioner-dermatology",
      "practitioner-general",
      "practitioner-outside-scope",
    ]);
    expect(clinic.evidenceSurface).toBe("ENGINE_EVIDENCE");
    expect(clinic.evidenceLimitations).toContain(
      "REST and public extension contracts remain Stage 3 evidence",
    );
  });
});
