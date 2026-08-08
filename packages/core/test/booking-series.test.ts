import { describe, expect, test, vi } from "vitest";

import {
  createBookingSeriesEditPlan,
  createBookingSeriesReplacementInput,
  createInventoryAllocationInputs,
  createWeeklyBookingSeriesPlan,
  type BookingSeriesPlan,
} from "../src/index.js";

function weeklyPlan(
  overrides: Partial<Parameters<typeof createWeeklyBookingSeriesPlan>[0]> = {},
) {
  return createWeeklyBookingSeriesPlan({
    organizationId: "org-academy",
    bookingSeriesId: "series-math-march",
    serviceOfferingId: "offering-math",
    scopeNodeId: "scope-classroom",
    createdByPrincipalId: "principal-customer",
    firstLocalDate: "2026-03-02",
    localStartTime: "18:30",
    durationMinutes: 90,
    timeZone: "Asia/Seoul",
    rule: {
      frequency: "WEEKLY",
      intervalWeeks: 1,
      byWeekday: [1],
      boundary: { kind: "COUNT", count: 4 },
    },
    ...overrides,
  });
}

describe("finite weekly booking series", () => {
  test("snapshots only mutable replacement fields", () => {
    const replacement = createBookingSeriesReplacementInput({
      bookingId: "booking-replacement",
      occurrenceId: "occurrence-replacement",
      startInstant: "2026-03-09T09:30:00.000Z",
      endInstant: "2026-03-09T11:00:00.000Z",
      timeZone: "Asia/Seoul",
      allocations: createInventoryAllocationInputs([{
        bookingAllocationId: "allocation-replacement",
        resourceRequirementId: null,
        targetKind: "RESOURCE",
        targetId: "resource-classroom",
        quantity: 1,
        allocationStartInstant: "2026-03-09T09:30:00.000Z",
        allocationEndInstant: "2026-03-09T11:00:00.000Z",
        timeZone: "Asia/Seoul",
      }]),
      organizationId: "organization-forged",
      participantIds: ["principal-forged"],
    } as never);

    expect(Object.keys(replacement).sort()).toEqual([
      "allocations",
      "bookingId",
      "endInstant",
      "occurrenceId",
      "startInstant",
      "timeZone",
    ]);
    expect(Object.isFrozen(replacement)).toBe(true);
    expect(Object.isFrozen(replacement.allocations)).toBe(true);
  });

  test("rejects proxied replacement input", () => {
    expect(() => createBookingSeriesReplacementInput(new Proxy({
      bookingId: "booking-replacement",
      occurrenceId: null,
      startInstant: "2026-03-09T09:30:00.000Z",
      endInstant: "2026-03-09T11:00:00.000Z",
      timeZone: "Asia/Seoul",
      allocations: [],
    }, {}))).toThrow(/must not be a Proxy/);
  });

  test("expands a COUNT boundary into stable weekly occurrences", () => {
    const plan = weeklyPlan();

    expect(plan.occurrences.map((occurrence) => ({
      localDate: occurrence.localDate,
      startInstant: occurrence.startInstant,
      endInstant: occurrence.endInstant,
      recurrenceId: occurrence.recurrenceId,
    }))).toEqual([
      {
        localDate: "2026-03-02",
        startInstant: "2026-03-02T09:30:00.000Z",
        endInstant: "2026-03-02T11:00:00.000Z",
        recurrenceId: "20260302T183000[Asia/Seoul]/20260302T093000Z",
      },
      {
        localDate: "2026-03-09",
        startInstant: "2026-03-09T09:30:00.000Z",
        endInstant: "2026-03-09T11:00:00.000Z",
        recurrenceId: "20260309T183000[Asia/Seoul]/20260309T093000Z",
      },
      {
        localDate: "2026-03-16",
        startInstant: "2026-03-16T09:30:00.000Z",
        endInstant: "2026-03-16T11:00:00.000Z",
        recurrenceId: "20260316T183000[Asia/Seoul]/20260316T093000Z",
      },
      {
        localDate: "2026-03-23",
        startInstant: "2026-03-23T09:30:00.000Z",
        endInstant: "2026-03-23T11:00:00.000Z",
        recurrenceId: "20260323T183000[Asia/Seoul]/20260323T093000Z",
      },
    ]);
  });

  test("expands an inclusive UNTIL boundary", () => {
    const plan = weeklyPlan({
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1],
        boundary: { kind: "UNTIL", localDate: "2026-03-16" },
      },
    });

    expect(plan.occurrences.map(({ localDate }) => localDate)).toEqual([
      "2026-03-02",
      "2026-03-09",
      "2026-03-16",
    ]);
  });

  test("rejects a rule without COUNT or UNTIL", () => {
    expect(() => weeklyPlan({
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1],
        boundary: undefined as never,
      },
    })).toThrow("COUNT or UNTIL");
  });

  test("rejects more than the default 366 actual occurrences", () => {
    expect(() => weeklyPlan({
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1, 2, 3, 4, 5, 6, 7],
        boundary: { kind: "COUNT", count: 367 },
      },
    })).toThrow("366");
  });

  test("enforces the occurrence limit after exclusions", () => {
    const plan = weeklyPlan({
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1, 2, 3, 4, 5, 6, 7],
        boundary: { kind: "COUNT", count: 367 },
      },
      exclusionRecurrenceIds: [
        "20260302T183000[Asia/Seoul]/20260302T093000Z",
      ],
    });

    expect(plan.occurrences).toHaveLength(366);
    expect(plan.occurrences[0]?.localDate).toBe("2026-03-03");
  });

  test("rejects a weekly COUNT that crosses the default 24 month boundary", () => {
    expect(() => weeklyPlan({
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [1],
        boundary: { kind: "COUNT", count: 106 },
      },
    })).toThrow("24 months");
  });

  test("allows an installation to lower both finite-series limits", () => {
    expect(() => weeklyPlan({
      limits: { maxOccurrences: 2, maxMonths: 1 },
    })).toThrow("2");
  });

  test("counts both repeated daylight-saving instants toward the occurrence limit", () => {
    expect(() => weeklyPlan({
      firstLocalDate: "2026-10-25",
      localStartTime: "01:30",
      timeZone: "America/New_York",
      limits: { maxOccurrences: 2, maxMonths: 24 },
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [7],
        boundary: { kind: "COUNT", count: 2 },
      },
    })).toThrow("2");
  });

  test("measures the month limit from the first reservable occurrence", () => {
    const plan = weeklyPlan({
      firstLocalDate: "2026-03-08",
      localStartTime: "02:30",
      timeZone: "America/New_York",
      limits: { maxOccurrences: 366, maxMonths: 1 },
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [7],
        boundary: { kind: "COUNT", count: 6 },
      },
    });

    expect(plan.occurrences).toHaveLength(5);
    expect(plan.occurrences[0]?.localDate).toBe("2026-03-15");
    expect(plan.occurrences.at(-1)?.localDate).toBe("2026-04-12");
  });

  test("preserves proleptic years 1 through 99 in month-limit arithmetic", () => {
    const utc = vi.spyOn(Date, "UTC").mockImplementation(() => {
      throw new Error("Date.UTC must not remap proleptic years.");
    });
    try {
      const plan = weeklyPlan({
        firstLocalDate: "0001-01-01",
        localStartTime: "10:00",
        timeZone: "UTC",
        limits: { maxOccurrences: 2, maxMonths: 1 },
        rule: {
          frequency: "WEEKLY",
          intervalWeeks: 1,
          byWeekday: [1],
          boundary: { kind: "COUNT", count: 2 },
        },
      });

      expect(plan.occurrences.map(({ localDate }) => localDate)).toEqual([
        "0001-01-01",
        "0001-01-08",
      ]);
    } finally {
      utc.mockRestore();
    }
  });

  test("skips a missing daylight-saving local time without changing later identifiers", () => {
    const plan = weeklyPlan({
      firstLocalDate: "2026-03-01",
      localStartTime: "02:30",
      timeZone: "America/New_York",
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [7],
        boundary: { kind: "COUNT", count: 3 },
      },
    });

    expect(plan.occurrences.map(({ localDate, recurrencePosition }) => ({
      localDate,
      recurrencePosition,
    }))).toEqual([
      { localDate: "2026-03-01", recurrencePosition: 0 },
      { localDate: "2026-03-15", recurrencePosition: 2 },
    ]);
    expect(plan.occurrences[1]?.recurrenceId).toBe(
      "20260315T023000[America/New_York]/20260315T063000Z",
    );
  });

  test("offset-qualifies both instants for a repeated daylight-saving local time", () => {
    const plan = weeklyPlan({
      firstLocalDate: "2026-10-25",
      localStartTime: "01:30",
      timeZone: "America/New_York",
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [7],
        boundary: { kind: "COUNT", count: 2 },
      },
    });

    const repeated = plan.occurrences.filter(
      ({ localDate }) => localDate === "2026-11-01",
    );
    expect(repeated.map(({ startInstant }) => startInstant)).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T06:30:00.000Z",
    ]);
    expect(new Set(repeated.map(({ recurrenceId }) => recurrenceId)).size).toBe(2);
  });

  test("applies exclusions by stable recurrence identifier", () => {
    const original = weeklyPlan();
    const excluded = original.occurrences[1]?.recurrenceId as string;
    const plan = weeklyPlan({ exclusionRecurrenceIds: [excluded] });

    expect(plan.exclusions).toEqual([excluded]);
    expect(plan.occurrences.map(({ recurrenceId }) => recurrenceId))
      .not.toContain(excluded);
  });
});

describe("booking-series edit plans", () => {
  function requirePlan(): BookingSeriesPlan {
    return weeklyPlan();
  }

  test("records one occurrence replacement without rewriting neighbors", () => {
    const plan = requirePlan();
    const selected = plan.occurrences[1] as BookingSeriesPlan["occurrences"][number];
    const edit = createBookingSeriesEditPlan(plan, {
      scope: "OCCURRENCE",
      selectedRecurrenceId: selected.recurrenceId,
      replacement: {
        startInstant: "2026-03-09T10:30:00.000Z",
        endInstant: "2026-03-09T12:00:00.000Z",
      },
    });

    expect(edit.overrides).toEqual([{
      kind: "REPLACEMENT",
      recurrenceId: selected.recurrenceId,
      startInstant: "2026-03-09T10:30:00.000Z",
      endInstant: "2026-03-09T12:00:00.000Z",
    }]);
    expect(edit.retainedOccurrences).toEqual(plan.occurrences);
  });

  test("records one occurrence exclusion", () => {
    const plan = requirePlan();
    const selected = plan.occurrences[2]?.recurrenceId as string;
    const edit = createBookingSeriesEditPlan(plan, {
      scope: "OCCURRENCE",
      selectedRecurrenceId: selected,
      replacement: null,
    });

    expect(edit.overrides).toEqual([{
      kind: "EXCLUSION",
      recurrenceId: selected,
      startInstant: null,
      endInstant: null,
    }]);
  });

  test("splits this and following occurrences without changing recurrence identifiers", () => {
    const plan = requirePlan();
    const selected = plan.occurrences[2]?.recurrenceId as string;
    const edit = createBookingSeriesEditPlan(plan, {
      scope: "FORWARD",
      selectedRecurrenceId: selected,
      newBookingSeriesId: "series-math-forward",
      replacement: null,
    });

    expect(edit.retainedOccurrences.map(({ recurrenceId }) => recurrenceId))
      .toEqual(plan.occurrences.slice(0, 2).map(({ recurrenceId }) => recurrenceId));
    expect(edit.forwardSeries?.bookingSeriesId).toBe("series-math-forward");
    expect(edit.forwardSeries?.occurrences.map(({ recurrenceId }) => recurrenceId))
      .toEqual(plan.occurrences.slice(2).map(({ recurrenceId }) => recurrenceId));
  });

  test("round-trips a mid-block forward split for multi-week multi-day rules", () => {
    const plan = weeklyPlan({
      firstLocalDate: "2026-07-06",
      localStartTime: "10:00",
      timeZone: "UTC",
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 2,
        byWeekday: [1, 3],
        boundary: { kind: "COUNT", count: 6 },
      },
    });
    const selectedIndex = 3;
    const edit = createBookingSeriesEditPlan(plan, {
      scope: "FORWARD",
      selectedRecurrenceId: plan.occurrences[selectedIndex]!.recurrenceId,
      newBookingSeriesId: "series-math-forward-multi-week",
      replacement: null,
    });
    const forward = edit.forwardSeries as BookingSeriesPlan;
    const roundTrip = createWeeklyBookingSeriesPlan({
      ...forward,
      exclusionRecurrenceIds: forward.exclusions,
    });

    expect(forward.firstLocalDate).toBe("2026-07-20");
    expect(forward.rule).toMatchObject({
      intervalWeeks: 2,
      byWeekday: [1, 3],
      boundary: { kind: "COUNT", count: 4 },
    });
    expect(forward.exclusions).toContain(plan.occurrences[2]!.recurrenceId);
    expect(roundTrip.occurrences.map(({ recurrenceId }) => recurrenceId))
      .toEqual(plan.occurrences.slice(selectedIndex).map(
        ({ recurrenceId }) => recurrenceId,
      ));
  });

  test("partitions either absolute occurrence in a DST fold", () => {
    const plan = weeklyPlan({
      firstLocalDate: "2026-10-18",
      localStartTime: "01:30",
      timeZone: "Europe/London",
      rule: {
        frequency: "WEEKLY",
        intervalWeeks: 1,
        byWeekday: [7],
        boundary: { kind: "COUNT", count: 3 },
      },
    });
    const foldIndexes = plan.occurrences.flatMap((entry, index) => (
      entry.localDate === "2026-10-25" ? [index] : []
    ));
    expect(foldIndexes).toEqual([1, 2]);

    for (const selectedIndex of foldIndexes) {
      const edit = createBookingSeriesEditPlan(plan, {
        scope: "FORWARD",
        selectedRecurrenceId: plan.occurrences[selectedIndex]!.recurrenceId,
        newBookingSeriesId: `series-math-forward-fold-${selectedIndex}`,
        replacement: null,
      });
      const forward = edit.forwardSeries as BookingSeriesPlan;
      const roundTrip = createWeeklyBookingSeriesPlan({
        ...forward,
        exclusionRecurrenceIds: forward.exclusions,
      });

      expect(edit.retainedOccurrences.map(({ recurrenceId }) => recurrenceId))
        .toEqual(plan.occurrences.slice(0, selectedIndex).map(
          ({ recurrenceId }) => recurrenceId,
        ));
      expect(roundTrip.occurrences.map(({ recurrenceId }) => recurrenceId))
        .toEqual(plan.occurrences.slice(selectedIndex).map(
          ({ recurrenceId }) => recurrenceId,
        ));
    }
  });

  test("plans a whole-series edit while preserving stable recurrence identifiers", () => {
    const plan = requirePlan();
    const edit = createBookingSeriesEditPlan(plan, {
      scope: "SERIES",
      replacement: {
        durationMinutes: 60,
      },
    });

    expect(edit.wholeSeries?.durationMinutes).toBe(60);
    expect(edit.wholeSeries?.occurrences.map(({ recurrenceId }) => recurrenceId))
      .toEqual(plan.occurrences.map(({ recurrenceId }) => recurrenceId));
  });
});
