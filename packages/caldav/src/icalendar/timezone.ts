import {
  requireCalendarTimeZone,
  type CalendarDateTime,
} from "./calendar-object.js";

type DateTimePart = "year" | "month" | "day" | "hour" | "minute" | "second";

function partsAt(instant: Date, timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    calendar: "gregory",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    second: "2-digit",
    timeZone,
    year: "numeric",
  });
  const parts = formatter.formatToParts(instant);
  const value = (type: DateTimePart) => {
    const candidate = parts.find((part) => part.type === type)?.value;
    if (candidate === undefined) {
      throw new TypeError("Calendar time-zone part is unavailable.");
    }
    return Number(candidate);
  };
  return {
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
    month: value("month"),
    second: value("second"),
    year: value("year"),
  };
}

function offsetAt(instant: Date, timeZone: string) {
  const parts = partsAt(instant, timeZone);
  const represented = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return Math.round((represented - instant.getTime()) / 60_000);
}

function pad(value: number, size = 2) {
  return String(value).padStart(size, "0");
}

function localAt(instant: Date, timeZone: string) {
  const parts = partsAt(instant, timeZone);
  return `${pad(parts.year, 4)}${pad(parts.month)}${pad(parts.day)}T${
    pad(parts.hour)
  }${pad(parts.minute)}${pad(parts.second)}`;
}

function offsetValue(minutes: number) {
  const sign = minutes < 0 ? "-" : "+";
  const absolute = Math.abs(minutes);
  return `${sign}${pad(Math.floor(absolute / 60))}${pad(absolute % 60)}`;
}

function transitionInstant(
  leftValue: number,
  rightValue: number,
  previousOffset: number,
  timeZone: string,
) {
  let left = leftValue;
  let right = rightValue;
  while (right - left > 60_000) {
    const middle = Math.floor((left + right) / 120_000) * 60_000;
    if (offsetAt(new Date(middle), timeZone) === previousOffset) {
      left = middle;
    } else {
      right = middle;
    }
  }
  return new Date(right);
}

function transitions(timeZone: string, firstYear: number, lastYear: number) {
  const first = Date.UTC(firstYear - 1, 0, 1);
  const last = Date.UTC(lastYear + 2, 0, 1);
  const day = 24 * 60 * 60 * 1_000;
  const values: Array<Readonly<{
    instant: Date;
    offsetFrom: number;
    offsetTo: number;
  }>> = [];
  let previousInstant = first;
  let previousOffset = offsetAt(new Date(first), timeZone);
  for (let candidate = first + day; candidate <= last; candidate += day) {
    const nextOffset = offsetAt(new Date(candidate), timeZone);
    if (nextOffset !== previousOffset) {
      const instant = transitionInstant(
        previousInstant,
        candidate,
        previousOffset,
        timeZone,
      );
      values.push(Object.freeze({
        instant,
        offsetFrom: previousOffset,
        offsetTo: nextOffset,
      }));
      previousOffset = nextOffset;
    }
    previousInstant = candidate;
  }
  return values;
}

export function compactUtcInstant(value: string) {
  return value
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(/\.\d{3}Z$/u, "Z");
}

export function compactZonedInstant(value: string, timeZone: string) {
  return localAt(new Date(value), requireCalendarTimeZone(timeZone));
}

export function calendarDateTimeYear(value: CalendarDateTime) {
  return value.kind === "UTC"
    ? Number(value.instant.slice(0, 4))
    : partsAt(new Date(value.instant), value.timeZone).year;
}

export function serializeTimeZone(
  timeZoneValue: string,
  firstYear: number,
  lastYear: number,
) {
  const timeZone = requireCalendarTimeZone(timeZoneValue);
  const changes = transitions(timeZone, firstYear, lastYear);
  const lines = ["BEGIN:VTIMEZONE", `TZID:${timeZone}`];
  if (changes.length === 0) {
    const instant = new Date(Date.UTC(firstYear - 1, 0, 1));
    const offset = offsetAt(instant, timeZone);
    lines.push(
      "BEGIN:STANDARD",
      `DTSTART:${localAt(instant, timeZone)}`,
      `TZOFFSETFROM:${offsetValue(offset)}`,
      `TZOFFSETTO:${offsetValue(offset)}`,
      "END:STANDARD",
    );
  } else {
    for (const change of changes) {
      const kind = change.offsetTo > change.offsetFrom
        ? "DAYLIGHT"
        : "STANDARD";
      lines.push(
        `BEGIN:${kind}`,
        `DTSTART:${localAt(change.instant, timeZone)}`,
        `TZOFFSETFROM:${offsetValue(change.offsetFrom)}`,
        `TZOFFSETTO:${offsetValue(change.offsetTo)}`,
        `END:${kind}`,
      );
    }
  }
  lines.push("END:VTIMEZONE");
  return lines;
}
