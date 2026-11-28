import {
  requireCreatedBookingCalendarObject,
  type BookingCalendarObject,
  type CalendarDateTime,
} from "./calendar-object.js";
import {
  compactCalendarDateTime,
  serializeRecurrenceRule,
} from "./recurrence.js";
import {
  calendarDateTimeYear,
  compactUtcInstant,
  serializeTimeZone,
} from "./timezone.js";

const defaultProductId = "-//Reserbase//Booking Calendar 1.0//EN";

function text(value: string) {
  return value
    .replaceAll("\\", "\\\\")
    .replace(/\r\n|\r|\n/gu, "\\n")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,");
}

function parameter(value: string) {
  const escaped = value
    .replaceAll("^", "^^")
    .replace(/\r\n|\r|\n/gu, "^n")
    .replaceAll('"', "^'");
  return /[:;,]/u.test(escaped) ? `"${escaped}"` : escaped;
}

function dateTimeLine(
  name: string,
  value: CalendarDateTime,
  includeRange = false,
) {
  const parameters = [
    ...(value.kind === "LOCAL"
      ? [`TZID=${parameter(value.timeZone)}`]
      : []),
    ...(includeRange && value.range === "THIS_AND_FUTURE"
      ? ["RANGE=THISANDFUTURE"]
      : []),
  ];
  return `${name}${parameters.length === 0 ? "" : `;${parameters.join(";")}`}:${
    compactCalendarDateTime(value)
  }`;
}

function eventLines(value: BookingCalendarObject) {
  const object = requireCreatedBookingCalendarObject(value);
  const lines = [
    "BEGIN:VEVENT",
    `UID:${text(object.uid)}`,
    `DTSTAMP:${compactUtcInstant(object.updatedInstant)}`,
    `CREATED:${compactUtcInstant(object.createdInstant)}`,
    `LAST-MODIFIED:${compactUtcInstant(object.updatedInstant)}`,
    `SEQUENCE:${object.sequence}`,
    `STATUS:${object.status}`,
    "TRANSP:OPAQUE",
    dateTimeLine("DTSTART", object.start),
    dateTimeLine("DTEND", object.end),
    `SUMMARY:${text(object.summary)}`,
    "CLASS:PRIVATE",
  ];
  if (object.description !== undefined) {
    lines.push(`DESCRIPTION:${text(object.description)}`);
  }
  if (object.location !== undefined) {
    lines.push(`LOCATION:${text(object.location)}`);
  }
  if (object.recurrence !== undefined) {
    lines.push(`RRULE:${serializeRecurrenceRule(object.recurrence)}`);
    for (const exclusion of object.exclusions) {
      lines.push(dateTimeLine("EXDATE", exclusion));
    }
  }
  if (object.recurrenceId !== undefined) {
    lines.push(dateTimeLine("RECURRENCE-ID", object.recurrenceId, true));
  }
  for (const attendee of [...object.attendees].sort((left, right) => (
    left.uri.localeCompare(right.uri)
  ))) {
    const parameters = [
      ...(attendee.commonName === undefined
        ? []
        : [`CN=${parameter(attendee.commonName)}`]),
      `PARTSTAT=${attendee.participationStatus}`,
      `ROLE=${attendee.role}`,
    ];
    lines.push(`ATTENDEE;${parameters.join(";")}:${attendee.uri}`);
  }
  lines.push("END:VEVENT");
  return lines;
}

function foldLine(value: string) {
  if (/[\r\n]/u.test(value)) {
    throw new TypeError("iCalendar content line contains a newline.");
  }
  const lines: string[] = [];
  const encoder = new TextEncoder();
  let current = "";
  for (const character of value) {
    const candidate = current + character;
    if (encoder.encode(candidate).byteLength <= 75) {
      current = candidate;
      continue;
    }
    lines.push(current);
    current = ` ${character}`;
  }
  lines.push(current);
  return lines.join("\r\n");
}

function compareObjects(left: BookingCalendarObject, right: BookingCalendarObject) {
  return left.uid.localeCompare(right.uid)
    || (left.recurrenceId === undefined
      ? right.recurrenceId === undefined ? 0 : -1
      : right.recurrenceId === undefined
        ? 1
        : compactCalendarDateTime(left.recurrenceId).localeCompare(
            compactCalendarDateTime(right.recurrenceId),
          ))
    || left.sequence - right.sequence
    || left.bookingId.localeCompare(right.bookingId);
}

export function serializeBookingCalendar(input: Readonly<{
  name: string;
  objects: readonly BookingCalendarObject[];
  productId?: string;
  representation?: "FILE_EXPORT" | "CALDAV_OBJECT";
}>) {
  if (
    typeof input !== "object"
    || input === null
    || typeof input.name !== "string"
    || input.name.length === 0
    || input.name.length > 255
    || /[\r\n\u0000]/u.test(input.name)
    || !Array.isArray(input.objects)
    || input.objects.length > 10_000
  ) {
    throw new TypeError("Booking calendar is invalid.");
  }
  const productId = input.productId ?? defaultProductId;
  if (
    typeof productId !== "string"
    || productId.length === 0
    || productId.length > 255
    || /[\r\n\u0000]/u.test(productId)
  ) {
    throw new TypeError("iCalendar product identifier is invalid.");
  }
  const objects = [...input.objects].map(
    requireCreatedBookingCalendarObject,
  ).sort(compareObjects);
  const objectKeys = objects.map((object) => (
    `${object.uid}\0${
      object.recurrenceId === undefined
        ? ""
        : `${object.recurrenceId.kind}\0${
            compactCalendarDateTime(object.recurrenceId)
          }`
    }`
  ));
  if (new Set(objectKeys).size !== objectKeys.length) {
    throw new TypeError("Booking calendar contains a duplicate object.");
  }
  const timeZones = new Map<string, { firstYear: number; lastYear: number }>();
  const collectTimeZone = (value: CalendarDateTime) => {
    if (value.kind !== "LOCAL") return;
    const year = calendarDateTimeYear(value);
    const existing = timeZones.get(value.timeZone);
    timeZones.set(value.timeZone, {
      firstYear: Math.min(existing?.firstYear ?? year, year),
      lastYear: Math.max(existing?.lastYear ?? year, year),
    });
  };
  for (const object of objects) {
    collectTimeZone(object.start);
    collectTimeZone(object.end);
    if (object.recurrenceId !== undefined) {
      collectTimeZone(object.recurrenceId);
    }
    for (const exclusion of object.exclusions) collectTimeZone(exclusion);
    if (object.recurrence?.boundary.kind === "UNTIL") {
      collectTimeZone(object.recurrence.boundary.until);
    } else if (object.recurrence?.boundary.kind === "COUNT") {
      const spanYears = Math.ceil(
        object.recurrence.boundary.count
          * object.recurrence.interval
          * 7
          / 365,
      );
      if (object.start.kind === "LOCAL") {
        const existing = timeZones.get(object.start.timeZone)!;
        existing.lastYear = Math.min(
          9999,
          Math.max(existing.lastYear, existing.firstYear + spanYears),
        );
      }
    }
  }
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${text(productId)}`,
    "CALSCALE:GREGORIAN",
    ...(input.representation === "CALDAV_OBJECT" ? [] : ["METHOD:PUBLISH"]),
    `X-WR-CALNAME:${text(input.name)}`,
  ];
  for (const [timeZone, range] of [...timeZones].sort(([left], [right]) => (
    left.localeCompare(right)
  ))) {
    lines.push(...serializeTimeZone(
      timeZone,
      range.firstYear,
      range.lastYear,
    ));
  }
  for (const object of objects) lines.push(...eventLines(object));
  lines.push("END:VCALENDAR");
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}
