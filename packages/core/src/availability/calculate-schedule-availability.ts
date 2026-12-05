import { snapshotPlainRecord } from "../internal/plain-data.js";
import {
  addLocalDays,
  localDateTimeForInstant,
  localTimeFromMinutes,
  localTimeMinutes,
  requireLocalDate,
  requireTimeZone,
  requireUtcInstant,
  resolveLocalDateTime,
  resolveLocalIntervalBoundary,
  type TimeZone,
  type UtcInstant,
} from "../scheduling/local-date-time.js";
import {
  requireCreatedSchedule,
  scheduleIntervalsForDate,
  schedulePermitsDuration,
  type Schedule,
} from "../scheduling/schedule.js";

export interface AvailabilitySlot {
  readonly occurrenceId?: string;
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly allocationStartInstant: UtcInstant;
  readonly allocationEndInstant: UtcInstant;
  readonly displayTimeZone: TimeZone;
}

export interface CalculateScheduleAvailabilityInput {
  readonly schedule: Schedule;
  readonly startLocalDate: string;
  readonly endLocalDate: string;
  readonly durationMinutes: number;
  readonly nowInstant: string;
  readonly displayTimeZone?: string;
}

const MINUTE_MILLISECONDS = 60_000;

type ScheduleIntervalInput = Readonly<{
  schedule: Schedule;
  startInstant: string;
  endInstant: string;
  nowInstant: string;
}>;

function fitsElapsedInterval(start: number, end: number, closes: readonly number[]) {
  const close = closes.find((candidate) => candidate > start);
  return close !== undefined && end <= close;
}

export function findScheduleAvailabilitySlot(
  input: ScheduleIntervalInput,
): AvailabilitySlot | null {
  const snapshot = snapshotPlainRecord(input, "Schedule interval input");
  const schedule = requireCreatedSchedule(snapshot.schedule);
  const startInstant = requireUtcInstant(snapshot.startInstant);
  const start = Date.parse(startInstant);
  const end = Date.parse(requireUtcInstant(snapshot.endInstant));
  const now = Date.parse(requireUtcInstant(snapshot.nowInstant));
  if (
    !schedulePermitsDuration(schedule, (end - start) / MINUTE_MILLISECONDS)
    || start < now + schedule.leadTimeMinutes * MINUTE_MILLISECONDS
    || start > now + schedule.bookingHorizonMinutes * MINUTE_MILLISECONDS
  ) {
    return null;
  }
  const { localDate, localTime } = localDateTimeForInstant({
    instant: startInstant,
    timeZone: schedule.timeZone,
  });
  const starts = resolveLocalDateTime({ localDate, localTime, timeZone: schedule.timeZone });
  if (!starts.includes(startInstant)) {
    return null;
  }
  const startMinute = localTimeMinutes(localTime);
  const fits = scheduleIntervalsForDate(schedule, localDate).some((interval) => {
    const offset = startMinute - localTimeMinutes(interval.startTime);
    return offset >= 0
      && offset % schedule.startIncrementMinutes === 0
      && startMinute < localTimeMinutes(interval.endTime)
      && fitsElapsedInterval(start, end, resolveLocalIntervalBoundary({
        localDate,
        localTime: interval.endTime,
        timeZone: schedule.timeZone,
      }).map(Date.parse));
  });
  return fits ? availabilitySlot(schedule, schedule.timeZone, startInstant, start, end) : null;
}

function availabilityInstant(milliseconds: number): UtcInstant {
  if (!Number.isSafeInteger(milliseconds)) {
    throw new TypeError(
      "Availability time arithmetic exceeds the supported calendar.",
    );
  }
  const date = new Date(milliseconds);
  if (
    !Number.isFinite(date.getTime())
    || date.getUTCFullYear() < 1
    || date.getUTCFullYear() > 9_999
  ) {
    throw new TypeError(
      "Availability time arithmetic exceeds the supported calendar.",
    );
  }
  return requireUtcInstant(date.toISOString());
}

function availabilitySlot(
  schedule: Schedule,
  displayTimeZone: TimeZone,
  startInstant: UtcInstant,
  start: number,
  end: number,
): AvailabilitySlot {
  return Object.freeze({
    allocationEndInstant: availabilityInstant(end + schedule.cleanupBufferMinutes * MINUTE_MILLISECONDS),
    allocationStartInstant: availabilityInstant(start - schedule.setupBufferMinutes * MINUTE_MILLISECONDS),
    displayTimeZone,
    endInstant: availabilityInstant(end),
    startInstant,
  });
}

export function calculateScheduleAvailability(
  input: CalculateScheduleAvailabilityInput,
): readonly AvailabilitySlot[] {
  const snapshot = snapshotPlainRecord(input, "Schedule availability input");
  const schedule = requireCreatedSchedule(snapshot.schedule);
  const startLocalDate = requireLocalDate(snapshot.startLocalDate);
  const endLocalDate = requireLocalDate(snapshot.endLocalDate);
  if (startLocalDate > endLocalDate) {
    throw new TypeError("Availability local date range must be ordered.");
  }
  const durationMinutes = snapshot.durationMinutes;
  if (
    typeof durationMinutes !== "number"
    || !schedulePermitsDuration(schedule, durationMinutes)
  ) {
    throw new TypeError(
      "Requested duration is not permitted by the schedule.",
    );
  }
  const nowInstant = requireUtcInstant(snapshot.nowInstant);
  const displayTimeZone = requireTimeZone(
    snapshot.displayTimeZone ?? schedule.timeZone,
  );
  const now = new Date(nowInstant).getTime();
  const earliestStart = now
    + schedule.leadTimeMinutes * MINUTE_MILLISECONDS;
  const latestStart = now
    + schedule.bookingHorizonMinutes * MINUTE_MILLISECONDS;
  const earliestStartInstant = availabilityInstant(earliestStart);
  const latestStartInstant = availabilityInstant(latestStart);
  const availabilitySlots: AvailabilitySlot[] = [];
  const earliestLocalDate = localDateTimeForInstant({
    instant: earliestStartInstant,
    timeZone: schedule.timeZone,
  }).localDate;
  const latestLocalDate = localDateTimeForInstant({
    instant: latestStartInstant,
    timeZone: schedule.timeZone,
  }).localDate;
  const effectiveStartLocalDate = startLocalDate < earliestLocalDate
    ? earliestLocalDate
    : startLocalDate;
  const effectiveEndLocalDate = endLocalDate > latestLocalDate
    ? latestLocalDate
    : endLocalDate;
  if (effectiveStartLocalDate > effectiveEndLocalDate) {
    return Object.freeze(availabilitySlots);
  }

  let localDate = effectiveStartLocalDate;
  while (localDate <= effectiveEndLocalDate) {
    for (const interval of scheduleIntervalsForDate(schedule, localDate)) {
      const intervalStart = localTimeMinutes(interval.startTime);
      const intervalEndMinute = localTimeMinutes(interval.endTime);
      const intervalEndCandidates = resolveLocalIntervalBoundary({
        localDate,
        localTime: interval.endTime,
        timeZone: schedule.timeZone,
      }).map((instant) => new Date(instant).getTime());
      for (let startMinutes = intervalStart; startMinutes < intervalEndMinute;) {
        const startCandidates = resolveLocalDateTime({
          localDate,
          localTime: localTimeFromMinutes(startMinutes),
          timeZone: schedule.timeZone,
        });
        for (const startInstant of startCandidates) {
          const start = new Date(startInstant).getTime();
          if (start < earliestStart || start > latestStart) {
            continue;
          }
          const end = start + durationMinutes * MINUTE_MILLISECONDS;
          if (!fitsElapsedInterval(start, end, intervalEndCandidates)) {
            continue;
          }
          availabilitySlots.push(availabilitySlot(schedule, displayTimeZone, startInstant, start, end));
        }
        if (schedule.startIncrementMinutes >= intervalEndMinute - startMinutes) {
          break;
        }
        startMinutes += schedule.startIncrementMinutes;
      }
    }
    if (localDate === effectiveEndLocalDate) {
      break;
    }
    localDate = addLocalDays(localDate, 1);
  }

  availabilitySlots.sort((left, right) => (
    left.startInstant.localeCompare(right.startInstant)
      || left.endInstant.localeCompare(right.endInstant)
  ));
  return Object.freeze(availabilitySlots);
}
