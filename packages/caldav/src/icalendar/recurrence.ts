import type {
  CalendarDateTime,
  CalendarRecurrence,
} from "./calendar-object.js";
import {
  compactUtcInstant,
  compactZonedInstant,
} from "./timezone.js";

const weekday = Object.freeze([
  "",
  "MO",
  "TU",
  "WE",
  "TH",
  "FR",
  "SA",
  "SU",
]);

export function compactCalendarDateTime(value: CalendarDateTime) {
  return value.kind === "UTC"
    ? compactUtcInstant(value.instant)
    : compactZonedInstant(value.instant, value.timeZone);
}

export function serializeRecurrenceRule(value: CalendarRecurrence) {
  const fields = [
    "FREQ=WEEKLY",
    ...(value.interval === 1 ? [] : [`INTERVAL=${value.interval}`]),
    value.boundary.kind === "COUNT"
      ? `COUNT=${value.boundary.count}`
      : `UNTIL=${compactCalendarDateTime(value.boundary.until)}`,
    `BYDAY=${value.byWeekday.map((day) => weekday[day]).join(",")}`,
  ];
  return fields.join(";");
}
