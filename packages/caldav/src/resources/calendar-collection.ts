import ICAL from "ical.js";

export interface DavCalendarMutation {
  readonly endInstant: string;
  readonly occurrenceId?: string;
  readonly partySize: number;
  readonly participantIds: readonly string[];
  readonly resourceSelections: readonly Readonly<{
    requirementId: string;
    targetId: string;
    targetKind: "RESOURCE" | "RESOURCE_POOL";
  }>[];
  readonly sequence: number;
  readonly serviceOfferingId: string;
  readonly startInstant: string;
  readonly summary: string;
  readonly timeZone: string;
  readonly uid: string;
}

function text(value: unknown, label: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > maximum
    || /[\r\n\u0000]/u.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function calendarInstant(value: ICAL.Time, label: string) {
  if (value.isDate || value.zone.tzid === "floating") {
    throw new TypeError(`${label} must identify an absolute instant.`);
  }
  const date = value.toJSDate();
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`${label} is invalid.`);
  }
  return date.toISOString();
}

function propertyText(component: ICAL.Component, name: string) {
  const value = component.getFirstPropertyValue(name);
  return value === null ? undefined : String(value);
}

function participantIds(component: ICAL.Component) {
  const values = component.getAllProperties("attendee").flatMap((property) => {
    const value = String(property.getFirstValue());
    const match = /^urn:reserbase:principal:([A-Za-z0-9][A-Za-z0-9._~-]{0,63})$/u
      .exec(value);
    return match?.[1] === undefined ? [] : [match[1]];
  });
  if (values.length > 256 || new Set(values).size !== values.length) {
    throw new TypeError("CalDAV participants are invalid.");
  }
  return Object.freeze(values);
}

function resourceSelections(component: ICAL.Component) {
  const raw = propertyText(component, "x-reserbase-resource-selections");
  if (raw === undefined) return Object.freeze([]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TypeError("CalDAV resource selections are invalid.");
  }
  if (
    !Array.isArray(parsed)
    || parsed.length > 64
    || parsed.some((entry) => (
      typeof entry !== "object"
      || entry === null
      || !["RESOURCE", "RESOURCE_POOL"].includes(
        String((entry as { targetKind?: unknown }).targetKind),
      )
    ))
  ) {
    throw new TypeError("CalDAV resource selections are invalid.");
  }
  return Object.freeze(parsed.map((entry) => {
    const value = entry as Readonly<Record<string, unknown>>;
    return Object.freeze({
      requirementId: text(
        value.requirementId,
        "CalDAV requirement identifier",
        64,
      ),
      targetId: text(value.targetId, "CalDAV target identifier", 64),
      targetKind: value.targetKind as "RESOURCE" | "RESOURCE_POOL",
    });
  }));
}

export const maximumCalendarObjectBytes = 1_048_576;

export function parseDavCalendarMutation(
  source: string,
): DavCalendarMutation {
  if (
    typeof source !== "string"
    || source.length === 0
    || new TextEncoder().encode(source).byteLength > maximumCalendarObjectBytes
  ) {
    throw new TypeError("CalDAV calendar object is invalid.");
  }
  let calendar: ICAL.Component;
  try {
    calendar = new ICAL.Component(ICAL.parse(source));
  } catch {
    throw new TypeError("CalDAV calendar object is invalid.");
  }
  if (calendar.name !== "vcalendar" || calendar.hasProperty("method")) {
    throw new TypeError("CalDAV calendar object is invalid.");
  }
  const events = calendar.getAllSubcomponents("vevent");
  if (events.length !== 1 || events[0] === undefined) {
    throw new TypeError("CalDAV writes require exactly one event.");
  }
  const component = events[0];
  const event = new ICAL.Event(component);
  if (event.isRecurring()) {
    throw new TypeError(
      "Recurring CalDAV writes must target projected occurrences.",
    );
  }
  const startInstant = calendarInstant(event.startDate, "CalDAV start");
  const endInstant = calendarInstant(event.endDate, "CalDAV end");
  if (startInstant >= endInstant) {
    throw new TypeError("CalDAV end must follow its start.");
  }
  const sequence = event.sequence;
  if (
    !Number.isSafeInteger(sequence)
    || sequence < 0
    || sequence > 2_147_483_647
  ) {
    throw new TypeError("CalDAV sequence is invalid.");
  }
  const occurrenceProperties = component.getAllProperties("x-reserbase-occurrence-id");
  if (occurrenceProperties.length > 1) {
    throw new TypeError("CalDAV occurrence identifier is ambiguous.");
  }
  const occurrenceId = occurrenceProperties.length === 0
    ? undefined
    : text(occurrenceProperties[0]?.getFirstValue(), "CalDAV occurrence identifier", 64);
  const partySize = Number(
    propertyText(component, "x-reserbase-party-size") ?? "1",
  );
  if (!Number.isSafeInteger(partySize) || partySize < 1) {
    throw new TypeError("CalDAV party size is invalid.");
  }
  return Object.freeze({
    endInstant,
    ...(occurrenceId === undefined ? {} : { occurrenceId }),
    partySize,
    participantIds: participantIds(component),
    resourceSelections: resourceSelections(component),
    sequence,
    serviceOfferingId: text(
      propertyText(component, "x-reserbase-service-offering-id"),
      "CalDAV service offering identifier",
      64,
    ),
    startInstant,
    summary: text(event.summary, "CalDAV summary", 512),
    timeZone: event.startDate.zone.tzid === "UTC"
      ? "UTC"
      : text(event.startDate.zone.tzid, "CalDAV time zone", 255),
    uid: text(event.uid, "CalDAV UID", 255),
  });
}

export function calendarOverlapsRange(
  content: string,
  range: Readonly<{ start: number; end: number }>,
) {
  const calendar = new ICAL.Component(ICAL.parse(content));
  const events = calendar.getAllSubcomponents("vevent").map((event) => new ICAL.Event(event));
  const overlaps = (start: number, end: number) => start === end
    ? start >= range.start && start < range.end
    : start < range.end && end > range.start;
  const overrides = new Map<string, Set<number>>();
  for (const event of events) {
    if (!event.isRecurrenceException()) continue;
    if (overlaps(event.startDate.toJSDate().getTime(), event.endDate.toJSDate().getTime())) return true;
    const exceptions = overrides.get(event.uid) ?? new Set<number>();
    exceptions.add(event.recurrenceId.toJSDate().getTime());
    overrides.set(event.uid, exceptions);
  }
  for (const event of events) {
    if (event.isRecurrenceException()) continue;
    const duration = event.endDate.toJSDate().getTime() - event.startDate.toJSDate().getTime();
    if (!event.isRecurring()) {
      const start = event.startDate.toJSDate().getTime();
      if (overlaps(start, start + duration)) return true;
      continue;
    }
    const occurrences = event.iterator();
    for (let count = 0; ; count += 1) {
      if (count === 10_000) throw new RangeError("CalDAV recurrence query limit exceeded.");
      const next = occurrences.next();
      if (next === undefined) break;
      const start = next.toJSDate().getTime();
      if (start >= range.end) break;
      if (!overrides.get(event.uid)?.has(start) && overlaps(start, start + duration)) return true;
    }
  }
  return false;
}
