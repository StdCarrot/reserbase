import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import {
  localDateIsoWeekday,
  localTimeMinutes,
  requireLocalDate,
  requireLocalTime,
  requireTimeZone,
  type LocalDate,
  type LocalTime,
  type TimeZone,
} from "./local-date-time.js";

export type IsoWeekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface LocalTimeInterval {
  readonly startTime: LocalTime;
  readonly endTime: LocalTime;
}

export interface ScheduleRule {
  readonly weekdays: readonly IsoWeekday[];
  readonly intervals: readonly LocalTimeInterval[];
}

export interface ScheduleException {
  readonly localDate: LocalDate;
  readonly intervals: readonly LocalTimeInterval[];
}

export type ScheduleDuration =
  | Readonly<{ kind: "FIXED"; minutes: number }>
  | Readonly<{
      kind: "RANGE";
      minimumMinutes: number;
      maximumMinutes: number;
      incrementMinutes: number;
    }>;

export interface Schedule {
  readonly timeZone: TimeZone;
  readonly rules: readonly ScheduleRule[];
  readonly exceptions: readonly ScheduleException[];
  readonly startIncrementMinutes: number;
  readonly duration: ScheduleDuration;
  readonly setupBufferMinutes: number;
  readonly cleanupBufferMinutes: number;
  readonly leadTimeMinutes: number;
  readonly bookingHorizonMinutes: number;
}

export interface CreateScheduleInput {
  readonly timeZone: string;
  readonly rules: readonly ScheduleRule[];
  readonly exceptions: readonly ScheduleException[];
  readonly startIncrementMinutes: number;
  readonly duration: ScheduleDuration;
  readonly setupBufferMinutes: number;
  readonly cleanupBufferMinutes: number;
  readonly leadTimeMinutes: number;
  readonly bookingHorizonMinutes: number;
}

const createdSchedules = new WeakSet<object>();

function requirePositiveWholeMinutes(
  value: unknown,
  message: string,
): number {
  if (
    !Number.isSafeInteger(value)
    || (value as number) <= 0
  ) {
    throw new TypeError(message);
  }
  return value as number;
}

function requireNonnegativeWholeMinutes(
  value: unknown,
  label: string,
): number {
  if (
    !Number.isSafeInteger(value)
    || (value as number) < 0
  ) {
    throw new TypeError(
      `${label} must be a nonnegative whole number of minutes.`,
    );
  }
  return value as number;
}

function createInterval(input: unknown): LocalTimeInterval {
  const snapshot = snapshotPlainRecord(input, "Schedule interval");
  const startTime = requireLocalTime(snapshot.startTime);
  const endTime = requireLocalTime(snapshot.endTime);
  if (localTimeMinutes(endTime) <= localTimeMinutes(startTime)) {
    throw new TypeError("Schedule interval end must be after its start.");
  }
  return Object.freeze({ endTime, startTime });
}

function createIntervals(
  inputs: unknown,
): readonly LocalTimeInterval[] {
  const snapshot = snapshotPlainArray(inputs, "Schedule intervals");
  const intervals = snapshot.map(createInterval).sort((left, right) => (
    localTimeMinutes(left.startTime) - localTimeMinutes(right.startTime)
  ));
  for (let index = 1; index < intervals.length; index += 1) {
    const previous = intervals[index - 1] as LocalTimeInterval;
    const current = intervals[index] as LocalTimeInterval;
    if (localTimeMinutes(previous.endTime) > localTimeMinutes(current.startTime)) {
      throw new TypeError("Schedule intervals must not overlap.");
    }
  }
  return Object.freeze(intervals);
}

function createWeekdays(inputs: unknown): readonly IsoWeekday[] {
  const snapshot = snapshotPlainArray(inputs, "Schedule rule weekdays");
  if (snapshot.length === 0) {
    throw new TypeError("Schedule rule weekdays must not be empty.");
  }
  const weekdays = new Set<IsoWeekday>();
  for (const weekday of snapshot) {
    if (
      !Number.isInteger(weekday)
      || (weekday as number) < 1
      || (weekday as number) > 7
    ) {
      throw new TypeError("Schedule weekday must be an integer from 1 through 7.");
    }
    weekdays.add(weekday as IsoWeekday);
  }
  return Object.freeze([...weekdays].sort((left, right) => left - right));
}

function createDuration(input: unknown): ScheduleDuration {
  const snapshot = snapshotPlainRecord(input, "Schedule duration");
  if (snapshot.kind === "FIXED") {
    return Object.freeze({
      kind: "FIXED",
      minutes: requirePositiveWholeMinutes(
        snapshot.minutes,
        "Fixed duration must be a positive whole number of minutes.",
      ),
    });
  }
  if (snapshot.kind !== "RANGE") {
    throw new TypeError("Schedule duration kind must be FIXED or RANGE.");
  }
  const incrementMinutes = requirePositiveWholeMinutes(
    snapshot.incrementMinutes,
    "Duration increment must be a positive whole number of minutes.",
  );
  const { minimumMinutes, maximumMinutes } = snapshot;
  if (
    typeof minimumMinutes !== "number"
    || !Number.isSafeInteger(minimumMinutes)
    || minimumMinutes <= 0
    || typeof maximumMinutes !== "number"
    || !Number.isSafeInteger(maximumMinutes)
    || maximumMinutes < minimumMinutes
    || (maximumMinutes - minimumMinutes) % incrementMinutes !== 0
  ) {
    throw new TypeError(
      "Duration range must have aligned positive whole-minute bounds.",
    );
  }
  return Object.freeze({
    kind: "RANGE",
    incrementMinutes,
    maximumMinutes,
    minimumMinutes,
  });
}

function assertRecurringIntervalsDoNotOverlap(
  rules: readonly ScheduleRule[],
): void {
  for (let weekday = 1; weekday <= 7; weekday += 1) {
    createIntervals(rules.filter((rule) => rule.weekdays.includes(
      weekday as IsoWeekday,
    )).flatMap((rule) => rule.intervals));
  }
}

export function createSchedule(input: CreateScheduleInput): Schedule {
  const snapshot = snapshotPlainRecord(input, "Schedule");
  const timeZone = requireTimeZone(snapshot.timeZone);
  const ruleInputs = snapshotPlainArray(snapshot.rules, "Schedule rules");
  const rules = Object.freeze(ruleInputs.map((ruleInput) => {
    const rule = snapshotPlainRecord(ruleInput, "Schedule rule");
    return Object.freeze({
      intervals: createIntervals(rule.intervals),
      weekdays: createWeekdays(rule.weekdays),
    });
  }));
  assertRecurringIntervalsDoNotOverlap(rules);
  const exceptionDates = new Set<string>();
  const exceptionInputs = snapshotPlainArray(
    snapshot.exceptions,
    "Schedule exceptions",
  );
  const exceptions = Object.freeze(exceptionInputs.map((exceptionInput) => {
    const exception = snapshotPlainRecord(
      exceptionInput,
      "Schedule exception",
    );
    const localDate = requireLocalDate(exception.localDate);
    if (exceptionDates.has(localDate)) {
      throw new TypeError("Schedule exceptions must use distinct local dates.");
    }
    exceptionDates.add(localDate);
    return Object.freeze({
      intervals: createIntervals(exception.intervals),
      localDate,
    });
  }).sort((left, right) => left.localDate.localeCompare(right.localDate)));
  const startIncrementMinutes = requirePositiveWholeMinutes(
    snapshot.startIncrementMinutes,
    "Start increment must be a positive whole number of minutes.",
  );
  const duration = createDuration(snapshot.duration);
  const setupBufferMinutes = requireNonnegativeWholeMinutes(
    snapshot.setupBufferMinutes,
    "Setup buffer",
  );
  const cleanupBufferMinutes = requireNonnegativeWholeMinutes(
    snapshot.cleanupBufferMinutes,
    "Cleanup buffer",
  );
  const leadTimeMinutes = requireNonnegativeWholeMinutes(
    snapshot.leadTimeMinutes,
    "Lead time",
  );
  const bookingHorizonMinutes = requireNonnegativeWholeMinutes(
    snapshot.bookingHorizonMinutes,
    "Booking horizon",
  );
  if (bookingHorizonMinutes < leadTimeMinutes) {
    throw new TypeError("Booking horizon must not be before lead time.");
  }
  const schedule = Object.freeze({
    bookingHorizonMinutes,
    cleanupBufferMinutes,
    duration,
    exceptions,
    leadTimeMinutes,
    rules,
    setupBufferMinutes,
    startIncrementMinutes,
    timeZone,
  });
  createdSchedules.add(schedule);
  return schedule;
}

export function requireCreatedSchedule(value: unknown): Schedule {
  if (
    typeof value !== "object"
    || value === null
    || !createdSchedules.has(value)
  ) {
    throw new TypeError("Schedule must be created by createSchedule.");
  }
  return value as Schedule;
}

export function scheduleIntervalsForDate(
  schedule: Schedule,
  localDate: LocalDate,
): readonly LocalTimeInterval[] {
  const authenticatedSchedule = requireCreatedSchedule(schedule);
  const date = requireLocalDate(localDate);
  const exception = authenticatedSchedule.exceptions.find(
    (entry) => entry.localDate === date,
  );
  if (exception !== undefined) {
    return exception.intervals;
  }
  const weekday = localDateIsoWeekday(date) as IsoWeekday;
  return Object.freeze(authenticatedSchedule.rules.filter((rule) => (
    rule.weekdays.includes(weekday)
  )).flatMap((rule) => rule.intervals).sort((left, right) => (
    localTimeMinutes(left.startTime) - localTimeMinutes(right.startTime)
  )));
}

export function schedulePermitsDuration(
  schedule: Schedule,
  durationMinutes: number,
): boolean {
  const authenticatedSchedule = requireCreatedSchedule(schedule);
  if (
    !Number.isSafeInteger(durationMinutes)
    || durationMinutes <= 0
  ) {
    return false;
  }
  if (authenticatedSchedule.duration.kind === "FIXED") {
    return durationMinutes === authenticatedSchedule.duration.minutes;
  }
  return durationMinutes >= authenticatedSchedule.duration.minimumMinutes
    && durationMinutes <= authenticatedSchedule.duration.maximumMinutes
    && (durationMinutes - authenticatedSchedule.duration.minimumMinutes)
      % authenticatedSchedule.duration.incrementMinutes === 0;
}
