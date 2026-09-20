export type CalendarObjectStatus =
  | "TENTATIVE"
  | "CONFIRMED"
  | "CANCELLED";

export type CalendarDateTime =
  | Readonly<{
      kind: "UTC";
      instant: string;
      range?: "THIS_AND_FUTURE";
    }>
  | Readonly<{
      kind: "LOCAL";
      instant: string;
      timeZone: string;
      range?: "THIS_AND_FUTURE";
    }>;

export type CalendarAttendee = Readonly<{
  commonName?: string;
  participationStatus:
    | "NEEDS-ACTION"
    | "ACCEPTED"
    | "DECLINED"
    | "TENTATIVE";
  role: "REQ-PARTICIPANT" | "OPT-PARTICIPANT" | "NON-PARTICIPANT";
  uri: string;
}>;

export type CalendarRecurrenceBoundary =
  | Readonly<{ kind: "COUNT"; count: number }>
  | Readonly<{ kind: "UNTIL"; until: CalendarDateTime }>;

export type CalendarRecurrence = Readonly<{
  boundary: CalendarRecurrenceBoundary;
  byWeekday: readonly number[];
  frequency: "WEEKLY";
  interval: number;
}>;

export type BookingCalendarSourceStatus =
  | "HOLD"
  | "PENDING"
  | "CONFIRMED"
  | "CANCELLED"
  | "COMPLETED"
  | "NO_SHOW";

export interface BookingCalendarObject {
  readonly attendees: readonly CalendarAttendee[];
  readonly bookingId: string;
  readonly bookingSeriesId?: string;
  readonly createdInstant: string;
  readonly description?: string;
  readonly end: CalendarDateTime;
  readonly exclusions: readonly CalendarDateTime[];
  readonly location?: string;
  readonly organizationId: string;
  readonly recurrence?: CalendarRecurrence;
  readonly recurrenceId?: CalendarDateTime;
  readonly sequence: number;
  readonly start: CalendarDateTime;
  readonly status: CalendarObjectStatus;
  readonly summary: string;
  readonly uid: string;
  readonly updatedInstant: string;
}

export interface CreateBookingCalendarObjectInput {
  readonly attendees?: readonly CalendarAttendee[];
  readonly bookingId: string;
  readonly bookingSeriesId?: string;
  readonly createdInstant: string;
  readonly description?: string;
  readonly end: CalendarDateTime;
  readonly exclusions?: readonly CalendarDateTime[];
  readonly location?: string;
  readonly organizationId: string;
  readonly recurrence?: CalendarRecurrence;
  readonly recurrenceId?: CalendarDateTime;
  readonly sequence: number;
  readonly start: CalendarDateTime;
  readonly status: BookingCalendarSourceStatus;
  readonly summary: string;
  readonly uid: string;
  readonly updatedInstant: string;
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/u;
const utcInstant =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/u;
const uriScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const maximumSequence = 2_147_483_647;
const createdCalendarObjects = new WeakSet<object>();

function requireIdentifier(value: unknown, label: string) {
  if (typeof value !== "string" || !identifier.test(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function requireText(
  value: unknown,
  label: string,
  maximum: number,
  allowNewlines = false,
) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > maximum
    || (!allowNewlines && /[\r\n]/u.test(value))
    || value.includes("\0")
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function optionalText(
  value: unknown,
  label: string,
  maximum: number,
  allowNewlines = false,
) {
  return value === undefined
    ? undefined
    : requireText(value, label, maximum, allowNewlines);
}

function requireCalendarInstant(value: unknown, label: string) {
  if (typeof value !== "string" || !utcInstant.test(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  const date = new Date(value);
  if (
    Number.isNaN(date.getTime())
    || date.toISOString() !== value
    || Number(value.slice(0, 4)) < 1000
    || Number(value.slice(0, 4)) > 9999
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

export function requireCalendarTimeZone(value: unknown) {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > 255
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError("Calendar time zone is invalid.");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
  } catch {
    throw new TypeError("Calendar time zone is invalid.");
  }
  return value;
}

function createDateTime(
  value: CalendarDateTime,
  allowRange: boolean,
): CalendarDateTime {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Calendar date-time is invalid.");
  }
  if (
    value.range !== undefined
    && (!allowRange || value.range !== "THIS_AND_FUTURE")
  ) {
    throw new TypeError("Calendar recurrence range is invalid.");
  }
  if (value.kind === "UTC") {
    return Object.freeze({
      kind: "UTC",
      instant: requireCalendarInstant(
        value.instant,
        "Calendar UTC date-time",
      ),
      ...(value.range === undefined ? {} : { range: value.range }),
    });
  }
  if (value.kind === "LOCAL") {
    return Object.freeze({
      kind: "LOCAL",
      instant: requireCalendarInstant(
        value.instant,
        "Calendar local date-time instant",
      ),
      timeZone: requireCalendarTimeZone(value.timeZone),
      ...(value.range === undefined ? {} : { range: value.range }),
    });
  }
  throw new TypeError("Calendar date-time is invalid.");
}

function comparableDateTime(value: CalendarDateTime) {
  return value.instant;
}

function sameDateTimeKind(
  left: CalendarDateTime,
  right: CalendarDateTime,
) {
  return left.kind === right.kind
    && (
      left.kind === "UTC"
      || (
        right.kind === "LOCAL"
        && left.timeZone === right.timeZone
      )
    );
}

function status(value: unknown): CalendarObjectStatus {
  switch (value) {
    case "HOLD":
    case "PENDING":
      return "TENTATIVE";
    case "CONFIRMED":
    case "COMPLETED":
    case "NO_SHOW":
      return "CONFIRMED";
    case "CANCELLED":
      return "CANCELLED";
    default:
      throw new TypeError("Booking calendar status is invalid.");
  }
}

function sequence(value: unknown) {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < 0
    || value > maximumSequence
  ) {
    throw new TypeError("Calendar sequence is invalid.");
  }
  return value;
}

function attendee(value: CalendarAttendee): CalendarAttendee {
  if (
    typeof value !== "object"
    || value === null
    || ![
      "NEEDS-ACTION",
      "ACCEPTED",
      "DECLINED",
      "TENTATIVE",
    ].includes(value.participationStatus)
    || ![
      "REQ-PARTICIPANT",
      "OPT-PARTICIPANT",
      "NON-PARTICIPANT",
    ].includes(value.role)
    || typeof value.uri !== "string"
    || value.uri.length > 2_048
    || !uriScheme.test(value.uri)
    || /[\r\n\u0000]/u.test(value.uri)
  ) {
    throw new TypeError("Calendar attendee is invalid.");
  }
  return Object.freeze({
    ...(value.commonName === undefined
      ? {}
      : {
          commonName: requireText(
            value.commonName,
            "Calendar attendee name",
            256,
          ),
        }),
    participationStatus: value.participationStatus,
    role: value.role,
    uri: value.uri,
  });
}

function attendees(value: readonly CalendarAttendee[] | undefined) {
  const values = value ?? [];
  if (
    !Array.isArray(values)
    || values.length > 256
    || new Set(values.map((entry) => entry.uri)).size !== values.length
  ) {
    throw new TypeError("Calendar attendees are invalid.");
  }
  return Object.freeze(values.map(attendee));
}

function positiveInteger(value: unknown, label: string, maximum: number) {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value <= 0
    || value > maximum
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function recurrence(value: CalendarRecurrence | undefined) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "object"
    || value === null
    || value.frequency !== "WEEKLY"
    || !Array.isArray(value.byWeekday)
    || value.byWeekday.length === 0
    || value.byWeekday.length > 7
  ) {
    throw new TypeError("Calendar recurrence is invalid.");
  }
  const byWeekday = value.byWeekday.map((day) => (
    positiveInteger(day, "Calendar recurrence weekday", 7)
  ));
  if (new Set(byWeekday).size !== byWeekday.length) {
    throw new TypeError("Calendar recurrence weekdays must be distinct.");
  }
  if (typeof value.boundary !== "object" || value.boundary === null) {
    throw new TypeError("Calendar recurrence requires a finite boundary.");
  }
  const boundary = value.boundary.kind === "COUNT"
    ? Object.freeze({
        count: positiveInteger(
          value.boundary.count,
          "Calendar recurrence count",
          366,
        ),
        kind: "COUNT" as const,
      })
    : value.boundary.kind === "UNTIL"
      ? Object.freeze({
          kind: "UNTIL" as const,
          until: createDateTime(value.boundary.until, false),
        })
      : undefined;
  if (boundary === undefined) {
    throw new TypeError("Calendar recurrence requires a finite boundary.");
  }
  return Object.freeze({
    boundary,
    byWeekday: Object.freeze([...byWeekday].sort(
      (left, right) => left - right,
    )),
    frequency: "WEEKLY" as const,
    interval: positiveInteger(
      value.interval,
      "Calendar recurrence interval",
      52,
    ),
  });
}

function exclusions(
  value: readonly CalendarDateTime[] | undefined,
  start: CalendarDateTime,
) {
  const values = value ?? [];
  if (!Array.isArray(values) || values.length > 366) {
    throw new TypeError("Calendar recurrence exclusions are invalid.");
  }
  const created = values.map((entry) => createDateTime(entry, false));
  if (
    created.some((entry) => !sameDateTimeKind(entry, start))
    || new Set(created.map(comparableDateTime)).size !== created.length
  ) {
    throw new TypeError("Calendar recurrence exclusions are invalid.");
  }
  return Object.freeze(created.sort((left, right) => (
    comparableDateTime(left).localeCompare(comparableDateTime(right))
  )));
}

export function createBookingCalendarObject(
  input: CreateBookingCalendarObjectInput,
): BookingCalendarObject {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("Booking calendar object is invalid.");
  }
  const start = createDateTime(input.start, false);
  const end = createDateTime(input.end, false);
  if (
    !sameDateTimeKind(start, end)
    || comparableDateTime(start) >= comparableDateTime(end)
  ) {
    throw new TypeError("Booking calendar end must follow its start.");
  }
  const createdRecurrence = recurrence(input.recurrence);
  const recurrenceId = input.recurrenceId === undefined
    ? undefined
    : createDateTime(input.recurrenceId, true);
  const createdExclusions = exclusions(input.exclusions, start);
  const bookingSeriesId = input.bookingSeriesId === undefined
    ? undefined
    : requireIdentifier(
        input.bookingSeriesId,
        "Booking series identifier",
      );
  if (
    (createdRecurrence !== undefined || recurrenceId !== undefined)
    && bookingSeriesId === undefined
  ) {
    throw new TypeError(
      "Recurring calendar objects require a booking series identifier.",
    );
  }
  if (
    recurrenceId !== undefined
    && (
      createdRecurrence !== undefined
      || createdExclusions.length > 0
      || !sameDateTimeKind(recurrenceId, start)
    )
  ) {
    throw new TypeError("Calendar recurrence override is invalid.");
  }
  if (createdRecurrence === undefined && createdExclusions.length > 0) {
    throw new TypeError("Calendar exclusions require recurrence.");
  }
  if (
    createdRecurrence?.boundary.kind === "UNTIL"
    && createdRecurrence.boundary.until.kind !== "UTC"
  ) {
    throw new TypeError("Calendar recurrence boundary is invalid.");
  }
  const createdInstant = requireCalendarInstant(
    input.createdInstant,
    "Calendar creation instant",
  );
  const updatedInstant = requireCalendarInstant(
    input.updatedInstant,
    "Calendar update instant",
  );
  if (createdInstant > updatedInstant) {
    throw new TypeError("Calendar update instant precedes creation.");
  }
  const object = Object.freeze({
    attendees: attendees(input.attendees),
    bookingId: requireIdentifier(input.bookingId, "Booking identifier"),
    ...(bookingSeriesId === undefined ? {} : { bookingSeriesId }),
    createdInstant,
    ...(input.description === undefined
      ? {}
      : {
          description: optionalText(
            input.description,
            "Calendar description",
            8_192,
            true,
          ),
        }),
    end,
    exclusions: createdExclusions,
    ...(input.location === undefined
      ? {}
      : {
          location: optionalText(
            input.location,
            "Calendar location",
            512,
          ),
        }),
    organizationId: requireIdentifier(
      input.organizationId,
      "Organization identifier",
    ),
    ...(createdRecurrence === undefined
      ? {}
      : { recurrence: createdRecurrence }),
    ...(recurrenceId === undefined ? {} : { recurrenceId }),
    sequence: sequence(input.sequence),
    start,
    status: status(input.status),
    summary: requireText(input.summary, "Calendar summary", 512),
    uid: requireText(input.uid, "Calendar UID", 255),
    updatedInstant,
  });
  createdCalendarObjects.add(object);
  return object;
}

export function requireCreatedBookingCalendarObject(
  value: BookingCalendarObject,
) {
  if (
    typeof value !== "object"
    || value === null
    || !createdCalendarObjects.has(value)
  ) {
    throw new TypeError(
      "Calendar object must be created from a booking projection.",
    );
  }
  return value;
}

export function reviseBookingCalendarObject(
  currentValue: BookingCalendarObject,
  changes: Readonly<{
    end?: CalendarDateTime;
    start?: CalendarDateTime;
    status?: BookingCalendarSourceStatus;
    summary?: string;
    updatedInstant: string;
  }>,
) {
  const current = requireCreatedBookingCalendarObject(currentValue);
  if (current.sequence >= maximumSequence) {
    throw new TypeError("Calendar sequence cannot be incremented.");
  }
  return createBookingCalendarObject({
    attendees: current.attendees,
    bookingId: current.bookingId,
    ...(current.bookingSeriesId === undefined
      ? {}
      : { bookingSeriesId: current.bookingSeriesId }),
    createdInstant: current.createdInstant,
    ...(current.description === undefined
      ? {}
      : { description: current.description }),
    end: changes.end ?? current.end,
    exclusions: current.exclusions,
    ...(current.location === undefined ? {} : { location: current.location }),
    organizationId: current.organizationId,
    ...(current.recurrence === undefined
      ? {}
      : { recurrence: current.recurrence }),
    ...(current.recurrenceId === undefined
      ? {}
      : { recurrenceId: current.recurrenceId }),
    sequence: current.sequence + 1,
    start: changes.start ?? current.start,
    status: changes.status ?? (
      current.status === "TENTATIVE" ? "PENDING" : current.status
    ),
    summary: changes.summary ?? current.summary,
    uid: current.uid,
    updatedInstant: changes.updatedInstant,
  });
}
