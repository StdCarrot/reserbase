import { describe, expect, test } from "vitest";

import {
  addLocalDays,
  calculateScheduleAvailability,
  createSchedule,
  localDateTimeForInstant,
  requireUtcInstant,
  resolveLocalDateTime,
  findScheduleAvailabilitySlot,
  scheduleIntervalsForDate,
  schedulePermitsDuration,
} from "../src/index.js";

const weekdayScheduleInput = {
  timeZone: "UTC",
  rules: [
    {
      weekdays: [1, 2],
      intervals: [{ startTime: "09:10", endTime: "11:10" }],
    },
  ],
  exceptions: [],
  startIncrementMinutes: 30,
  duration: {
    kind: "RANGE",
    minimumMinutes: 30,
    maximumMinutes: 120,
    incrementMinutes: 30,
  },
  setupBufferMinutes: 10,
  cleanupBufferMinutes: 15,
  leadTimeMinutes: 0,
  bookingHorizonMinutes: 2_880,
} as const;

describe("schedule availability", () => {
  test("aligns candidates to the interval start and expands allocation buffers", () => {
    const schedule = createSchedule(weekdayScheduleInput);

    const availabilitySlots = calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 60,
      nowInstant: "2026-07-20T00:00:00.000Z",
    });

    expect(availabilitySlots).toEqual([
      {
        startInstant: "2026-07-20T09:10:00.000Z",
        endInstant: "2026-07-20T10:10:00.000Z",
        allocationStartInstant: "2026-07-20T09:00:00.000Z",
        allocationEndInstant: "2026-07-20T10:25:00.000Z",
        displayTimeZone: "UTC",
      },
      {
        startInstant: "2026-07-20T09:40:00.000Z",
        endInstant: "2026-07-20T10:40:00.000Z",
        allocationStartInstant: "2026-07-20T09:30:00.000Z",
        allocationEndInstant: "2026-07-20T10:55:00.000Z",
        displayTimeZone: "UTC",
      },
      {
        startInstant: "2026-07-20T10:10:00.000Z",
        endInstant: "2026-07-20T11:10:00.000Z",
        allocationStartInstant: "2026-07-20T10:00:00.000Z",
        allocationEndInstant: "2026-07-20T11:25:00.000Z",
        displayTimeZone: "UTC",
      },
    ]);
    expect(Object.isFrozen(availabilitySlots)).toBe(true);
    for (const availabilitySlot of availabilitySlots) {
      expect(Object.isFrozen(availabilitySlot)).toBe(true);
      expect(availabilitySlot.startInstant).toMatch(/Z$/);
      expect(availabilitySlot.endInstant).toMatch(/Z$/);
    }
    expect(Object.isFrozen(schedule)).toBe(true);
    expect(Object.isFrozen(schedule.rules)).toBe(true);
    expect(Object.isFrozen(schedule.rules[0])).toBe(true);
    expect(Object.isFrozen(schedule.rules[0]?.weekdays)).toBe(true);
    expect(Object.isFrozen(schedule.rules[0]?.intervals)).toBe(true);
    expect(Object.isFrozen(schedule.rules[0]?.intervals[0])).toBe(true);
    expect(Object.isFrozen(schedule.duration)).toBe(true);
  });

  test("accepts only configured range and fixed durations", () => {
    const rangeSchedule = createSchedule(weekdayScheduleInput);
    expect(() => calculateScheduleAvailability({
      schedule: rangeSchedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 45,
      nowInstant: "2026-07-20T00:00:00.000Z",
    })).toThrow("Requested duration is not permitted by the schedule.");

    const fixedSchedule = createSchedule({
      ...weekdayScheduleInput,
      duration: { kind: "FIXED", minutes: 45 },
    });
    expect(calculateScheduleAvailability({
      schedule: fixedSchedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 45,
      nowInstant: "2026-07-20T00:00:00.000Z",
    })).toHaveLength(3);
    expect(() => calculateScheduleAvailability({
      schedule: fixedSchedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 30,
      nowInstant: "2026-07-20T00:00:00.000Z",
    })).toThrow("Requested duration is not permitted by the schedule.");
  });

  test("includes candidates on the lead-time and horizon boundaries", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
      leadTimeMinutes: 40,
      bookingHorizonMinutes: 70,
    });

    const availabilitySlots = calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 30,
      nowInstant: "2026-07-20T09:00:00.000Z",
    });

    expect(availabilitySlots.map(({ startInstant }) => startInstant)).toEqual([
      "2026-07-20T09:40:00.000Z",
      "2026-07-20T10:10:00.000Z",
    ]);
  });

  test("replaces recurring intervals with date exceptions and closes dates", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
      exceptions: [
        {
          localDate: "2026-07-20",
          intervals: [{ startTime: "14:00", endTime: "15:30" }],
        },
        { localDate: "2026-07-21", intervals: [] },
      ],
    });

    const availabilitySlots = calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-21",
      durationMinutes: 30,
      nowInstant: "2026-07-20T00:00:00.000Z",
    });

    expect(availabilitySlots.map(({ startInstant }) => startInstant)).toEqual([
      "2026-07-20T14:00:00.000Z",
      "2026-07-20T14:30:00.000Z",
      "2026-07-20T15:00:00.000Z",
    ]);
    expect(Object.isFrozen(schedule.exceptions)).toBe(true);
    expect(Object.isFrozen(schedule.exceptions[0])).toBe(true);
    expect(Object.isFrozen(schedule.exceptions[0]?.intervals)).toBe(true);
  });

  test("skips a spring-forward gap and exposes both fall-back instants", () => {
    const gap = resolveLocalDateTime({
      localDate: "2026-03-08",
      localTime: "02:30",
      timeZone: "America/New_York",
    });
    const duplicate = resolveLocalDateTime({
      localDate: "2026-11-01",
      localTime: "01:30",
      timeZone: "America/New_York",
    });

    expect(gap).toEqual([]);
    expect(duplicate).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T06:30:00.000Z",
    ]);
    expect(Object.isFrozen(gap)).toBe(true);
    expect(Object.isFrozen(duplicate)).toBe(true);

    const schedule = createSchedule({
      ...weekdayScheduleInput,
      timeZone: "America/New_York",
      rules: [
        {
          weekdays: [7],
          intervals: [{ startTime: "01:30", endTime: "02:30" }],
        },
      ],
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
    });
    const availabilitySlots = calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-11-01",
      endLocalDate: "2026-11-01",
      durationMinutes: 30,
      nowInstant: "2026-10-31T00:00:00.000Z",
    });
    expect(availabilitySlots.map(({ startInstant }) => startInstant)).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T06:30:00.000Z",
      "2026-11-01T07:00:00.000Z",
    ]);
  });

  test("rejects submitted UTC instants outside the canonical year range", () => {
    expect(() => requireUtcInstant("0000-01-01T00:00:00.000Z")).toThrow(
      "UTC instant must use canonical ISO 8601 form.",
    );
    expect(() => requireUtcInstant("+010000-01-01T00:00:00.000Z")).toThrow(
      "UTC instant must use canonical ISO 8601 form.",
    );
  });

  test.each([
    ["0001-01-01", "00:00", "Etc/GMT-14"],
    ["9999-12-31", "23:59", "Etc/GMT+12"],
  ])(
    "excludes a resolved UTC instant outside the canonical range for %s %s",
    (localDate, localTime, timeZone) => {
      expect(resolveLocalDateTime({
        localDate,
        localTime,
        timeZone,
      })).toEqual([]);
    },
  );

  test.each([
    ["0001-01-01T00:00:00.000Z", "Etc/GMT+12"],
    ["9999-12-31T23:59:00.000Z", "Etc/GMT-14"],
  ])(
    "rejects an out-of-range local projection for %s in %s",
    (instant, timeZone) => {
      expect(() => localDateTimeForInstant({ instant, timeZone })).toThrow(
        "Local date-time projection exceeds the supported calendar.",
      );
    },
  );

  test("projects the canonical UTC calendar boundaries", () => {
    expect(localDateTimeForInstant({
      instant: "0001-01-01T00:00:00.000Z",
      timeZone: "UTC",
    })).toEqual({
      localDate: "0001-01-01",
      localTime: "00:00",
    });
    expect(localDateTimeForInstant({
      instant: "9999-12-31T23:59:00.000Z",
      timeZone: "UTC",
    })).toEqual({
      localDate: "9999-12-31",
      localTime: "23:59",
    });
  });

  test("rejects a spring-forward candidate whose actual end exceeds the interval", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      timeZone: "America/New_York",
      rules: [
        {
          weekdays: [7],
          intervals: [{ startTime: "01:30", endTime: "03:30" }],
        },
      ],
      duration: { kind: "FIXED", minutes: 120 },
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
    });

    expect(calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-03-08",
      endLocalDate: "2026-03-08",
      durationMinutes: 120,
      nowInstant: "2026-03-07T00:00:00.000Z",
    })).toEqual([]);
  });

  test.each(["02:00", "02:30"])("clips a spring-forward interval closing at %s", (endTime) => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      timeZone: "America/New_York",
      rules: [{ weekdays: [7], intervals: [{ startTime: "00:00", endTime }] }],
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
    });
    expect(calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-03-08",
      endLocalDate: "2026-03-08",
      durationMinutes: 30,
      nowInstant: "2026-03-07T00:00:00.000Z",
    }).map(({ startInstant }) => startInstant)).toEqual([
      "2026-03-08T05:00:00.000Z",
      "2026-03-08T05:30:00.000Z",
      "2026-03-08T06:00:00.000Z",
      "2026-03-08T06:30:00.000Z",
    ]);
  });

  test("keeps fall-back candidates within the resolved absolute interval end", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      timeZone: "America/New_York",
      rules: [
        {
          weekdays: [7],
          intervals: [{ startTime: "01:30", endTime: "02:00" }],
        },
      ],
      duration: { kind: "FIXED", minutes: 30 },
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
    });

    const availabilitySlots = calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-11-01",
      endLocalDate: "2026-11-01",
      durationMinutes: 30,
      nowInstant: "2026-10-31T00:00:00.000Z",
    });

    expect(availabilitySlots.map(({ startInstant }) => startInstant)).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T06:30:00.000Z",
    ]);
  });

  test("includes a fall-back start that fits by elapsed time", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      timeZone: "America/New_York",
      rules: [{ weekdays: [7], intervals: [{ startTime: "01:30", endTime: "02:00" }] }],
      duration: { kind: "FIXED", minutes: 60 },
    });
    expect(calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-11-01",
      endLocalDate: "2026-11-01",
      durationMinutes: 60,
      nowInstant: "2026-10-31T00:00:00.000Z",
    }).map(({ startInstant, endInstant }) => [startInstant, endInstant])).toEqual([
      ["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"],
    ]);
    expect(findScheduleAvailabilitySlot({
      schedule,
      startInstant: "2026-11-01T05:30:00.000Z",
      endInstant: "2026-11-01T06:30:00.000Z",
      nowInstant: "2026-10-31T00:00:00.000Z",
    })).not.toBeNull();
    expect(findScheduleAvailabilitySlot({
      schedule,
      startInstant: "2026-11-01T06:30:00.000Z",
      endInstant: "2026-11-01T07:30:00.000Z",
      nowInstant: "2026-10-31T00:00:00.000Z",
    })).toBeNull();
  });

  test.each([
    ["2026-07-20T09:10:00.000Z", "2026-07-20T09:40:00.000Z", false],
    ["2026-07-20T09:40:00.000Z", "2026-07-20T10:10:00.000Z", true],
    ["2026-07-20T09:41:00.000Z", "2026-07-20T10:11:00.000Z", false],
    ["2026-07-20T09:40:00.001Z", "2026-07-20T10:10:00.001Z", false],
    ["2026-07-20T09:40:00.000Z", "2026-07-20T10:00:00.000Z", false],
    ["2026-07-21T09:40:00.000Z", "2026-07-21T10:10:00.000Z", false],
  ])("checks elapsed schedule eligibility at %s for an end of %s", (startInstant, endInstant, expected) => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      leadTimeMinutes: 30,
      bookingHorizonMinutes: 120,
    });
    expect(findScheduleAvailabilitySlot({
      schedule,
      startInstant,
      endInstant,
      nowInstant: "2026-07-20T09:00:00.000Z",
    }) !== null).toBe(expected);
  });

  test("keeps UTC instants stable when the display timezone changes", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      timeZone: "America/New_York",
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
    });
    const input = {
      schedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 30,
      nowInstant: "2026-07-20T00:00:00.000Z",
    } as const;

    const originalDisplay = calculateScheduleAvailability({
      ...input,
      displayTimeZone: "America/New_York",
    });
    const changedDisplay = calculateScheduleAvailability({
      ...input,
      displayTimeZone: "Europe/Berlin",
    });

    expect(changedDisplay.map(({ displayTimeZone: _display, ...slot }) => slot))
      .toEqual(originalDisplay.map(({ displayTimeZone: _display, ...slot }) => slot));
    expect(originalDisplay.every(({ displayTimeZone }) => (
      displayTimeZone === "America/New_York"
    ))).toBe(true);
    expect(changedDisplay.every(({ displayTimeZone }) => (
      displayTimeZone === "Europe/Berlin"
    ))).toBe(true);
  });

  test("rejects a changing availability accessor without invoking it", () => {
    const schedule = createSchedule(weekdayScheduleInput);
    const input = {
      schedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      nowInstant: "2026-07-20T00:00:00.000Z",
    } as Record<string, unknown>;
    let accessorInvocations = 0;
    Object.defineProperty(input, "durationMinutes", {
      enumerable: true,
      get() {
        accessorInvocations += 1;
        return accessorInvocations === 1 ? 30 : 45;
      },
    });

    let accessorError: unknown;
    try {
      calculateScheduleAvailability(input as never);
    } catch (error) {
      accessorError = error;
    }

    expect(accessorInvocations).toBe(0);
    expect(accessorError).toEqual(expect.objectContaining({
      message: "Schedule availability input must contain data properties only.",
    }));
  });

  test("rejects an availability Proxy without invoking its get trap", () => {
    const schedule = createSchedule(weekdayScheduleInput);
    let getTrapInvocations = 0;
    const input = new Proxy({
      schedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 30,
      nowInstant: "2026-07-20T00:00:00.000Z",
    }, {
      get(target, property, receiver) {
        getTrapInvocations += 1;
        return Reflect.get(target, property, receiver);
      },
    });

    let proxyError: unknown;
    try {
      calculateScheduleAvailability(input);
    } catch (error) {
      proxyError = error;
    }

    expect(getTrapInvocations).toBe(0);
    expect(proxyError).toEqual(expect.objectContaining({
      message: "Schedule availability input must not be a Proxy.",
    }));
  });

  test("rejects root accessors and proxies without invoking them", () => {
    let accessorInvoked = false;
    const accessorInput = { ...weekdayScheduleInput } as Record<string, unknown>;
    Object.defineProperty(accessorInput, "timeZone", {
      enumerable: true,
      get() {
        accessorInvoked = true;
        return "UTC";
      },
    });
    let accessorError: unknown;
    try {
      createSchedule(accessorInput as never);
    } catch (error) {
      accessorError = error;
    }
    expect(accessorInvoked).toBe(false);
    expect(accessorError).toEqual(expect.objectContaining({
      message: "Schedule must contain data properties only.",
    }));

    let proxyInvoked = false;
    const proxyInput = new Proxy(weekdayScheduleInput, {
      get(target, property, receiver) {
        proxyInvoked = true;
        return Reflect.get(target, property, receiver);
      },
    });
    let proxyError: unknown;
    try {
      createSchedule(proxyInput);
    } catch (error) {
      proxyError = error;
    }
    expect(proxyInvoked).toBe(false);
    expect(proxyError).toEqual(expect.objectContaining({
      message: "Schedule must not be a Proxy.",
    }));
  });

  test("rejects nested accessors and proxies without invoking them", () => {
    let accessorInvoked = false;
    const accessorRule = {
      weekdays: [1],
    } as Record<string, unknown>;
    Object.defineProperty(accessorRule, "intervals", {
      enumerable: true,
      get() {
        accessorInvoked = true;
        return [{ startTime: "09:00", endTime: "10:00" }];
      },
    });
    let accessorError: unknown;
    try {
      createSchedule({
        ...weekdayScheduleInput,
        rules: [accessorRule as never],
      });
    } catch (error) {
      accessorError = error;
    }
    expect(accessorInvoked).toBe(false);
    expect(accessorError).toEqual(expect.objectContaining({
      message: "Schedule rule must contain data properties only.",
    }));

    let proxyInvoked = false;
    const proxyInterval = new Proxy(
      { startTime: "09:00", endTime: "10:00" },
      {
        get(target, property, receiver) {
          proxyInvoked = true;
          return Reflect.get(target, property, receiver);
        },
      },
    );
    let proxyError: unknown;
    try {
      createSchedule({
        ...weekdayScheduleInput,
        rules: [{ weekdays: [1], intervals: [proxyInterval] }],
      });
    } catch (error) {
      proxyError = error;
    }
    expect(proxyInvoked).toBe(false);
    expect(proxyError).toEqual(expect.objectContaining({
      message: "Schedule interval must not be a Proxy.",
    }));
  });

  test("rejects mutable and zero-increment forged schedules", () => {
    const schedule = createSchedule(weekdayScheduleInput);
    const mutableSchedule = { ...schedule };
    expect(() => calculateScheduleAvailability({
      schedule: mutableSchedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 30,
      nowInstant: "2026-07-20T00:00:00.000Z",
    })).toThrow("Schedule must be created by createSchedule.");

    const zeroIncrementSchedule = Object.freeze({
      ...schedule,
      startIncrementMinutes: 0,
    });
    expect(() => calculateScheduleAvailability({
      schedule: zeroIncrementSchedule,
      startLocalDate: "2026-07-22",
      endLocalDate: "2026-07-22",
      durationMinutes: 30,
      nowInstant: "2026-07-20T00:00:00.000Z",
    })).toThrow("Schedule must be created by createSchedule.");
  });

  test.each([
    [
      "scheduleIntervalsForDate",
      (schedule: never) => scheduleIntervalsForDate(schedule, "2026-07-20"),
    ],
    [
      "schedulePermitsDuration",
      (schedule: never) => schedulePermitsDuration(schedule, 30),
    ],
  ])("rejects a forged schedule in %s", (_label, operation) => {
    const schedule = createSchedule(weekdayScheduleInput);

    expect(() => operation({ ...schedule } as never)).toThrow(
      "Schedule must be created by createSchedule.",
    );
  });

  test.each([
    [
      "scheduleIntervalsForDate",
      (schedule: never) => scheduleIntervalsForDate(schedule, "2026-07-20"),
    ],
    [
      "schedulePermitsDuration",
      (schedule: never) => schedulePermitsDuration(schedule, 30),
    ],
  ])(
    "rejects a schedule Proxy in %s without invoking its get trap",
    (_label, operation) => {
      const schedule = createSchedule(weekdayScheduleInput);
      let getTrapInvocations = 0;
      const proxySchedule = new Proxy(schedule, {
        get(target, property, receiver) {
          getTrapInvocations += 1;
          return Reflect.get(target, property, receiver);
        },
      });

      let proxyError: unknown;
      try {
        operation(proxySchedule as never);
      } catch (error) {
        proxyError = error;
      }

      expect(getTrapInvocations).toBe(0);
      expect(proxyError).toEqual(expect.objectContaining({
        message: "Schedule must be created by createSchedule.",
      }));
    },
  );

  test("rejects local-date arithmetic beyond the supported calendar", () => {
    expect(() => addLocalDays("9999-12-31", 1)).toThrow(
      "Local date arithmetic exceeds the supported calendar.",
    );
  });

  test("does not increment after a valid single maximum local date", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      rules: [
        {
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          intervals: [{ startTime: "00:00", endTime: "01:00" }],
        },
      ],
      startIncrementMinutes: 30,
      duration: { kind: "FIXED", minutes: 30 },
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
      leadTimeMinutes: 0,
      bookingHorizonMinutes: 60,
    });

    const availabilitySlots = calculateScheduleAvailability({
      schedule,
      startLocalDate: "9999-12-31",
      endLocalDate: "9999-12-31",
      durationMinutes: 30,
      nowInstant: "9999-12-31T00:00:00.000Z",
    });

    expect(availabilitySlots.map(({ startInstant }) => startInstant)).toEqual([
      "9999-12-31T00:00:00.000Z",
      "9999-12-31T00:30:00.000Z",
    ]);
  });

  test("intersects a wide caller range with the effective booking window", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      rules: [],
      exceptions: [
        {
          localDate: "2026-07-20",
          intervals: [{ startTime: "09:10", endTime: "09:40" }],
        },
      ],
      duration: { kind: "FIXED", minutes: 30 },
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
      leadTimeMinutes: 0,
      bookingHorizonMinutes: 0,
    });

    const availabilitySlots = calculateScheduleAvailability({
      schedule,
      startLocalDate: "0001-01-01",
      endLocalDate: "9999-12-31",
      durationMinutes: 30,
      nowInstant: "2026-07-20T09:10:00.000Z",
    });

    expect(availabilitySlots.map(({ startInstant }) => startInstant)).toEqual([
      "2026-07-20T09:10:00.000Z",
    ]);
  }, 1_000);

  test("accepts safe whole-minute values above an arbitrary instant cap", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      startIncrementMinutes: 144_000_001,
      duration: { kind: "FIXED", minutes: 30 },
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
      leadTimeMinutes: 0,
      bookingHorizonMinutes: 144_000_001,
    });

    const availabilitySlots = calculateScheduleAvailability({
      schedule,
      startLocalDate: "2026-07-20",
      endLocalDate: "2026-07-20",
      durationMinutes: 30,
      nowInstant: "2026-07-20T09:10:00.000Z",
    });

    expect(schedule.startIncrementMinutes).toBe(144_000_001);
    expect(schedule.bookingHorizonMinutes).toBe(144_000_001);
    expect(availabilitySlots.map(({ startInstant }) => startInstant)).toEqual([
      "2026-07-20T09:10:00.000Z",
    ]);
  });

  test.each([
    [
      "start increment",
      { startIncrementMinutes: Number.MAX_SAFE_INTEGER + 1 },
      "Start increment must be a positive whole number of minutes.",
    ],
    [
      "fixed duration",
      {
        duration: {
          kind: "FIXED",
          minutes: Number.MAX_SAFE_INTEGER + 1,
        },
      },
      "Fixed duration must be a positive whole number of minutes.",
    ],
    [
      "duration increment",
      {
        duration: {
          kind: "RANGE",
          minimumMinutes: 30,
          maximumMinutes: 30,
          incrementMinutes: Number.MAX_SAFE_INTEGER + 1,
        },
      },
      "Duration increment must be a positive whole number of minutes.",
    ],
    [
      "duration bounds",
      {
        duration: {
          kind: "RANGE",
          minimumMinutes: Number.MAX_SAFE_INTEGER + 1,
          maximumMinutes: Number.MAX_SAFE_INTEGER + 1,
          incrementMinutes: 30,
        },
      },
      "Duration range must have aligned positive whole-minute bounds.",
    ],
    [
      "setup buffer",
      { setupBufferMinutes: Number.MAX_SAFE_INTEGER + 1 },
      "Setup buffer must be a nonnegative whole number of minutes.",
    ],
    [
      "cleanup buffer",
      { cleanupBufferMinutes: Number.MAX_SAFE_INTEGER + 1 },
      "Cleanup buffer must be a nonnegative whole number of minutes.",
    ],
    [
      "lead time",
      {
        leadTimeMinutes: Number.MAX_SAFE_INTEGER + 1,
        bookingHorizonMinutes: Number.MAX_SAFE_INTEGER + 1,
      },
      "Lead time must be a nonnegative whole number of minutes.",
    ],
    [
      "booking horizon",
      { bookingHorizonMinutes: Number.MAX_SAFE_INTEGER + 1 },
      "Booking horizon must be a nonnegative whole number of minutes.",
    ],
  ])("rejects an unsafe %s", (_label, overrides, message) => {
    expect(() => createSchedule({
      ...weekdayScheduleInput,
      ...overrides,
    } as never)).toThrow(message);
  });

  test("rejects a booking window beyond the supported instant calendar", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      rules: [],
      duration: { kind: "FIXED", minutes: 30 },
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
      leadTimeMinutes: 0,
      bookingHorizonMinutes: 1,
    });

    expect(() => calculateScheduleAvailability({
      schedule,
      startLocalDate: "9999-12-31",
      endLocalDate: "9999-12-31",
      durationMinutes: 30,
      nowInstant: "9999-12-31T23:59:00.000Z",
    })).toThrow(
      "Availability time arithmetic exceeds the supported calendar.",
    );
  });

  test("rejects an allocation buffer beyond the supported instant calendar", () => {
    const schedule = createSchedule({
      ...weekdayScheduleInput,
      rules: [
        {
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          intervals: [{ startTime: "00:00", endTime: "00:30" }],
        },
      ],
      duration: { kind: "FIXED", minutes: 30 },
      setupBufferMinutes: 1,
      cleanupBufferMinutes: 0,
      leadTimeMinutes: 0,
      bookingHorizonMinutes: 0,
    });

    expect(() => calculateScheduleAvailability({
      schedule,
      startLocalDate: "0001-01-01",
      endLocalDate: "0001-01-01",
      durationMinutes: 30,
      nowInstant: "0001-01-01T00:00:00.000Z",
    })).toThrow(
      "Availability time arithmetic exceeds the supported calendar.",
    );
  });

  test.each([
    [
      "an invalid calendar date",
      () => resolveLocalDateTime({
        localDate: "2026-02-29",
        localTime: "09:00",
        timeZone: "UTC",
      }),
      "Local date must be a valid YYYY-MM-DD calendar date.",
    ],
    [
      "an invalid local time",
      () => resolveLocalDateTime({
        localDate: "2026-07-20",
        localTime: "24:00",
        timeZone: "UTC",
      }),
      "Local time must use HH:mm from 00:00 through 23:59.",
    ],
    [
      "an unknown timezone",
      () => resolveLocalDateTime({
        localDate: "2026-07-20",
        localTime: "09:00",
        timeZone: "Unknown/Nowhere",
      }),
      "Time zone must be a recognized IANA identifier.",
    ],
    [
      "a zero start increment",
      () => createSchedule({
        ...weekdayScheduleInput,
        startIncrementMinutes: 0,
      }),
      "Start increment must be a positive whole number of minutes.",
    ],
    [
      "a fractional start increment",
      () => createSchedule({
        ...weekdayScheduleInput,
        startIncrementMinutes: 7.5,
      }),
      "Start increment must be a positive whole number of minutes.",
    ],
    [
      "a zero duration increment",
      () => createSchedule({
        ...weekdayScheduleInput,
        duration: {
          kind: "RANGE",
          minimumMinutes: 30,
          maximumMinutes: 120,
          incrementMinutes: 0,
        },
      }),
      "Duration increment must be a positive whole number of minutes.",
    ],
    [
      "a fractional duration increment",
      () => createSchedule({
        ...weekdayScheduleInput,
        duration: {
          kind: "RANGE",
          minimumMinutes: 30,
          maximumMinutes: 120,
          incrementMinutes: 7.5,
        },
      }),
      "Duration increment must be a positive whole number of minutes.",
    ],
    [
      "an inverted duration range",
      () => createSchedule({
        ...weekdayScheduleInput,
        duration: {
          kind: "RANGE",
          minimumMinutes: 120,
          maximumMinutes: 30,
          incrementMinutes: 30,
        },
      }),
      "Duration range must have aligned positive whole-minute bounds.",
    ],
    [
      "a duration range whose maximum is not aligned",
      () => createSchedule({
        ...weekdayScheduleInput,
        duration: {
          kind: "RANGE",
          minimumMinutes: 30,
          maximumMinutes: 100,
          incrementMinutes: 30,
        },
      }),
      "Duration range must have aligned positive whole-minute bounds.",
    ],
    [
      "a negative setup buffer",
      () => createSchedule({
        ...weekdayScheduleInput,
        setupBufferMinutes: -1,
      }),
      "Setup buffer must be a nonnegative whole number of minutes.",
    ],
    [
      "a horizon before lead time",
      () => createSchedule({
        ...weekdayScheduleInput,
        leadTimeMinutes: 61,
        bookingHorizonMinutes: 60,
      }),
      "Booking horizon must not be before lead time.",
    ],
    [
      "an invalid local interval",
      () => createSchedule({
        ...weekdayScheduleInput,
        rules: [
          {
            weekdays: [1],
            intervals: [{ startTime: "10:00", endTime: "09:00" }],
          },
        ],
      }),
      "Schedule interval end must be after its start.",
    ],
  ])("rejects %s", (_label, operation, message) => {
    expect(operation).toThrow(message);
  });
});
