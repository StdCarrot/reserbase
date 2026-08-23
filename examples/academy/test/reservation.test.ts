import { afterEach, describe, expect, test } from "vitest";

import {
  academyEvidenceDates,
  createAcademyFixture,
  type AcademyFixture,
} from "../src/fixture.js";

const openFixtures = new Set<AcademyFixture>();

afterEach(async () => {
  await Promise.all([...openFixtures].map((fixture) => fixture.close()));
  openFixtures.clear();
});

async function fixture() {
  const created = await createAcademyFixture();
  openFixtures.add(created);
  return created;
}

function addMinutes(instant: string, minutes: number) {
  return new Date(new Date(instant).getTime() + minutes * 60_000).toISOString();
}

function recurrenceFragment(instant: string) {
  return `${instant.slice(0, 10).replaceAll("-", "")}T100000[UTC]`;
}

describe("academy reservation engine evidence", () => {
  test("AC-01 engine evidence: enrollment keeps the selected subject, offering, occurrence, and tenant tuple", async () => {
    const academy = await fixture();

    await expect(academy.enrollOne("math", "math-occurrence-1", "math-one"))
      .resolves.toMatchObject({
        occurrenceId: "math-occurrence-1",
        serviceOfferingId: "math-offering",
        status: "CONFIRMED",
      });
    await expect(academy.enrollOne("science", "math-occurrence-2", "wrong-subject"))
      .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(academy.enrollOtherOrganization("other-occurrence"))
      .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
  });

  test("AC-02 engine evidence: a finite weekly series commits all members with stable recurrence identifiers", async () => {
    const academy = await fixture();

    const created = await academy.createWeeklySeries("weekly-series");

    expect(created.bookingCount).toBe(3);
    expect(created.allocationCount).toBe(6);
    expect(created.recurrenceIds).toHaveLength(3);
    expect(new Set(created.recurrenceIds).size).toBe(3);
    expect(created.persistedRecurrenceIds).toEqual(created.recurrenceIds);
    await expect(academy.createConflictingSeries("weekly-series-conflict"))
      .rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(academy.seriesFragments("weekly-series-conflict"))
      .resolves.toEqual({ allocations: 0, bookings: 0, series: 0 });
  });

  test("AC-03 engine evidence: closed and moved schedule exceptions change availability without rewriting an existing occurrence", async () => {
    const academy = await fixture();

    await expect(academy.scheduleExceptionEvidence()).resolves.toEqual({
      existingBookingRecurrenceId: expect.stringContaining(
        recurrenceFragment(academyEvidenceDates.occurrenceStarts[1]!),
      ),
      existingBookingStart: academyEvidenceDates.occurrenceStarts[1],
      closedStarts: [],
      existingOccurrenceStart: academyEvidenceDates.occurrenceStarts[1],
      movedStarts: [
        `${academyEvidenceDates.localDates[1]}T13:00:00.000Z`,
      ],
    });
  });

  test("AC-04 engine evidence: a full class persists one FIFO occurrence waitlist entry without promotion", async () => {
    const academy = await fixture();
    await academy.fillClass("math-occurrence-1");

    await expect(academy.joinClassWaitlist("class-waitlist", 1))
      .resolves.toMatchObject({
        promotionPolicy: "FIFO_HOLD",
        state: "WAITING",
        target: {
          kind: "FIXED_OCCURRENCE",
          occurrenceId: "math-occurrence-1",
        },
      });
    expect(academy.evidenceLimitations).toContain(
      "Waitlist promotion remains Stage 5 evidence",
    );
  });

  test("AC-05 engine evidence: occurrence, forward, and whole-series edits persist their actual series state", async () => {
    const academy = await fixture();

    await expect(academy.editSeriesEvidence()).resolves.toEqual({
      forwardSplit: {
        members: [
          {
            bookingId: "editable-series-occurrence-replacement",
            recurrenceId: expect.stringContaining(recurrenceFragment(
              academyEvidenceDates.occurrenceStarts[1]!,
            )),
          },
          {
            bookingId: "editable-series-booking-3",
            recurrenceId: expect.stringContaining(recurrenceFragment(
              academyEvidenceDates.occurrenceStarts[2]!,
            )),
          },
        ],
        stableRecurrenceIds: true,
      },
      occurrenceReplacement: {
        allocations: [
          {
            allocationEndInstant: addMinutes(
              academyEvidenceDates.occurrenceStarts[3]!,
              60,
            ),
            allocationStartInstant: academyEvidenceDates.occurrenceStarts[3],
            targetId: "classroom",
          },
          {
            allocationEndInstant: addMinutes(
              academyEvidenceDates.occurrenceStarts[3]!,
              60,
            ),
            allocationStartInstant: academyEvidenceDates.occurrenceStarts[3],
            targetId: "instructor",
          },
        ],
        bookingId: "editable-series-occurrence-replacement",
        endInstant: addMinutes(academyEvidenceDates.occurrenceStarts[3]!, 60),
        occurrenceId: "math-occurrence-4",
        overrideKind: "REPLACEMENT",
        startInstant: academyEvidenceDates.occurrenceStarts[3],
      },
      wholeEdit: {
        durationMinutes: 45,
        replacements: [
          {
            allocations: [
              {
                allocationEndInstant: addMinutes(
                  academyEvidenceDates.occurrenceStarts[4]!,
                  45,
                ),
                allocationStartInstant: academyEvidenceDates.occurrenceStarts[4],
                targetId: "classroom",
              },
              {
                allocationEndInstant: addMinutes(
                  academyEvidenceDates.occurrenceStarts[4]!,
                  45,
                ),
                allocationStartInstant: academyEvidenceDates.occurrenceStarts[4],
                targetId: "instructor",
              },
            ],
            bookingId: "editable-series-whole-1",
            endInstant: addMinutes(
              academyEvidenceDates.occurrenceStarts[4]!,
              45,
            ),
            occurrenceId: "math-occurrence-5",
            startInstant: academyEvidenceDates.occurrenceStarts[4],
          },
          {
            allocations: [
              {
                allocationEndInstant: addMinutes(
                  academyEvidenceDates.occurrenceStarts[5]!,
                  45,
                ),
                allocationStartInstant: academyEvidenceDates.occurrenceStarts[5],
                targetId: "classroom",
              },
              {
                allocationEndInstant: addMinutes(
                  academyEvidenceDates.occurrenceStarts[5]!,
                  45,
                ),
                allocationStartInstant: academyEvidenceDates.occurrenceStarts[5],
                targetId: "instructor",
              },
            ],
            bookingId: "editable-series-whole-2",
            endInstant: addMinutes(
              academyEvidenceDates.occurrenceStarts[5]!,
              45,
            ),
            occurrenceId: "math-occurrence-6",
            startInstant: academyEvidenceDates.occurrenceStarts[5],
          },
        ],
      },
    });
    expect(academy.evidenceLimitations).toContain(
      "Calendar protocol behavior remains Stage 4 evidence",
    );
  });

  test("AC-06 engine evidence: competing series commit completely and whole-operation retry leaves no duplicate fragments", async () => {
    const academy = await fixture();

    const contention = await academy.competeSeries();
    expect(contention.results.filter(({ status }) => status === "fulfilled"))
      .toHaveLength(1);
    expect(contention.results.filter(({ status }) => status === "rejected"))
      .toHaveLength(1);
    expect(contention.results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )?.reason).toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    expect(contention.committed).toEqual({
      allocations: 6,
      bookings: 3,
      series: 1,
    });
    expect(contention.canonicalResourceTargets).toEqual([
      "classroom",
      "instructor",
    ]);

    await expect(academy.seriesRetryEvidence()).resolves.toEqual({
      allocations: 6,
      attempts: 3,
      bookings: 3,
      series: 1,
    });
    expect(academy.evidenceSurface).toBe("ENGINE_EVIDENCE");
    expect(academy.evidenceLimitations).toContain(
      "Browser, payment, outbox, and protocol surfaces are not Stage 2 evidence",
    );
  });
});
