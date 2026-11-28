import { snapshotPlainRecord } from "../internal/plain-data.js";

export type LocalDate = string;
export type LocalTime = string;
export type TimeZone = string;
export type UtcInstant = string;

export interface ResolveLocalDateTimeInput {
  readonly localDate: string;
  readonly localTime: string;
  readonly timeZone: string;
}

export interface LocalDateTimeForInstantInput {
  readonly instant: string;
  readonly timeZone: string;
}

export interface ResolvedLocalDateTime {
  readonly localDate: LocalDate;
  readonly localTime: LocalTime;
}

type LocalDateParts = Readonly<{
  year: number;
  month: number;
  day: number;
}>;

type LocalDateTimeParts = LocalDateParts & Readonly<{
  hour: number;
  minute: number;
  second: number;
}>;

const MINUTE_MILLISECONDS = 60_000;
const HOUR_MILLISECONDS = 60 * MINUTE_MILLISECONDS;
const DAY_MILLISECONDS = 24 * HOUR_MILLISECONDS;

function utcMilliseconds(parts: LocalDateTimeParts): number {
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  date.setUTCHours(parts.hour, parts.minute, parts.second, 0);
  return date.getTime();
}

function parseLocalDate(value: unknown): LocalDateParts | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1) {
    return null;
  }
  const instant = utcMilliseconds({ year, month, day, hour: 0, minute: 0, second: 0 });
  const date = new Date(instant);
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() + 1 !== month
    || date.getUTCDate() !== day
  ) {
    return null;
  }
  return Object.freeze({ day, month, year });
}

function parseLocalTime(value: unknown): Readonly<{
  hour: number;
  minute: number;
}> | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (match === null) {
    return null;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    return null;
  }
  return Object.freeze({ hour, minute });
}

export function requireLocalDate(value: unknown): LocalDate {
  if (parseLocalDate(value) === null) {
    throw new TypeError(
      "Local date must be a valid YYYY-MM-DD calendar date.",
    );
  }
  return value as string;
}

export function requireLocalTime(value: unknown): LocalTime {
  if (parseLocalTime(value) === null) {
    throw new TypeError(
      "Local time must use HH:mm from 00:00 through 23:59.",
    );
  }
  return value as string;
}

export function requireTimeZone(value: unknown): TimeZone {
  if (
    typeof value !== "string"
    || !/^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/.test(value)
  ) {
    throw new TypeError("Time zone must be a recognized IANA identifier.");
  }
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value })
      .resolvedOptions().timeZone;
  } catch {
    throw new TypeError("Time zone must be a recognized IANA identifier.");
  }
}

export function requireUtcInstant(value: unknown): UtcInstant {
  if (
    typeof value !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  ) {
    throw new TypeError("UTC instant must use canonical ISO 8601 form.");
  }
  const date = new Date(value);
  if (
    !Number.isFinite(date.getTime())
    || date.getUTCFullYear() < 1
    || date.getUTCFullYear() > 9_999
    || date.toISOString() !== value
  ) {
    throw new TypeError("UTC instant must use canonical ISO 8601 form.");
  }
  return value;
}

function formatterFor(timeZone: TimeZone): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    calendar: "iso8601",
    numberingSystem: "latn",
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function assertSupportedLocalProjection(
  instant: number,
  timeZone: TimeZone,
): void {
  const formatter = new Intl.DateTimeFormat("en-US", {
    calendar: "gregory",
    numberingSystem: "latn",
    timeZone,
    era: "short",
    year: "numeric",
  });
  let era: string | undefined;
  let year: number | undefined;
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (part.type === "era") {
      era = part.value;
    } else if (part.type === "year") {
      year = Number(part.value);
    }
  }
  if (
    era !== "AD"
    || year === undefined
    || !Number.isSafeInteger(year)
    || year < 1
    || year > 9_999
  ) {
    throw new TypeError(
      "Local date-time projection exceeds the supported calendar.",
    );
  }
}

function formattedParts(
  formatter: Intl.DateTimeFormat,
  instant: number,
): LocalDateTimeParts {
  const values = new Map<string, number>();
  for (const part of formatter.formatToParts(new Date(instant))) {
    if (
      part.type === "year"
      || part.type === "month"
      || part.type === "day"
      || part.type === "hour"
      || part.type === "minute"
      || part.type === "second"
    ) {
      values.set(part.type, Number(part.value));
    }
  }
  return {
    year: values.get("year") as number,
    month: values.get("month") as number,
    day: values.get("day") as number,
    hour: values.get("hour") as number,
    minute: values.get("minute") as number,
    second: values.get("second") as number,
  };
}

function sameParts(
  left: LocalDateTimeParts,
  right: LocalDateTimeParts,
): boolean {
  return left.year === right.year
    && left.month === right.month
    && left.day === right.day
    && left.hour === right.hour
    && left.minute === right.minute
    && left.second === right.second;
}

function resolveLocalTime(
  input: ResolveLocalDateTimeInput,
  clipGap: boolean,
): readonly UtcInstant[] {
  const snapshot = snapshotPlainRecord(input, "Local date-time input");
  const localDate = requireLocalDate(snapshot.localDate);
  const localTime = requireLocalTime(snapshot.localTime);
  const timeZone = requireTimeZone(snapshot.timeZone);
  const dateParts = parseLocalDate(localDate) as LocalDateParts;
  const timeParts = parseLocalTime(localTime) as Readonly<{
    hour: number;
    minute: number;
  }>;
  const desired = {
    ...dateParts,
    ...timeParts,
    second: 0,
  } satisfies LocalDateTimeParts;
  const localAsUtc = utcMilliseconds(desired);
  const formatter = formatterFor(timeZone);
  const offsets = new Set<number>();
  for (let hours = -36; hours <= 36; hours += 6) {
    const sample = localAsUtc + hours * HOUR_MILLISECONDS;
    offsets.add(utcMilliseconds(formattedParts(formatter, sample)) - sample);
  }
  const candidates = new Set<number>();
  for (const offset of offsets) {
    const candidate = localAsUtc - offset;
    if (sameParts(formattedParts(formatter, candidate), desired)) {
      candidates.add(candidate);
    }
  }
  if (clipGap && candidates.size === 0) {
    const alternatives = [...offsets].map((offset) => localAsUtc - offset)
      .sort((left, right) => left - right);
    for (let index = 1; index < alternatives.length; index += 1) {
      let before = alternatives[index - 1]!;
      let after = alternatives[index]!;
      const localMilliseconds = (instant: number) => utcMilliseconds(
        formattedParts(formatter, instant),
      );
      if (localMilliseconds(before) >= localAsUtc || localMilliseconds(after) < localAsUtc) {
        continue;
      }
      // Find the first representable instant after the skipped local boundary.
      while (after - before > 1_000) {
        const middle = before + Math.floor((after - before) / 2_000) * 1_000;
        if (localMilliseconds(middle) < localAsUtc) before = middle;
        else after = middle;
      }
      candidates.add(after);
      break;
    }
  }
  const resolved: UtcInstant[] = [];
  for (const instant of [...candidates].sort((left, right) => left - right)) {
    const date = new Date(instant);
    if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9_999) {
      continue;
    }
    resolved.push(requireUtcInstant(date.toISOString()));
  }
  return Object.freeze(resolved);
}

export function resolveLocalDateTime(input: ResolveLocalDateTimeInput): readonly UtcInstant[] {
  return resolveLocalTime(input, false);
}

export function resolveLocalIntervalBoundary(input: ResolveLocalDateTimeInput): readonly UtcInstant[] {
  return resolveLocalTime(input, true);
}

export function localDateTimeForInstant(
  input: LocalDateTimeForInstantInput,
): ResolvedLocalDateTime {
  const snapshot = snapshotPlainRecord(input, "Instant local date-time input");
  const instant = requireUtcInstant(snapshot.instant);
  const timeZone = requireTimeZone(snapshot.timeZone);
  const instantMilliseconds = new Date(instant).getTime();
  assertSupportedLocalProjection(instantMilliseconds, timeZone);
  const parts = formattedParts(formatterFor(timeZone), instantMilliseconds);
  return Object.freeze({
    localDate: `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`,
    localTime: `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`,
  });
}

export function addLocalDays(localDate: LocalDate, days: number): LocalDate {
  const date = requireLocalDate(localDate);
  if (!Number.isInteger(days)) {
    throw new TypeError("Local date offset must be a whole number of days.");
  }
  const parts = parseLocalDate(date) as LocalDateParts;
  const next = new Date(utcMilliseconds({
    ...parts,
    hour: 0,
    minute: 0,
    second: 0,
  }) + days * DAY_MILLISECONDS);
  if (
    !Number.isFinite(next.getTime())
    || next.getUTCFullYear() < 1
    || next.getUTCFullYear() > 9_999
  ) {
    throw new TypeError(
      "Local date arithmetic exceeds the supported calendar.",
    );
  }
  return next.toISOString().slice(0, 10);
}

export function localDateIsoWeekday(localDate: LocalDate): number {
  const date = requireLocalDate(localDate);
  const parts = parseLocalDate(date) as LocalDateParts;
  const weekday = new Date(utcMilliseconds({
    ...parts,
    hour: 0,
    minute: 0,
    second: 0,
  })).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

export function localTimeMinutes(localTime: LocalTime): number {
  const parts = parseLocalTime(requireLocalTime(localTime)) as Readonly<{
    hour: number;
    minute: number;
  }>;
  return parts.hour * 60 + parts.minute;
}

export function localTimeFromMinutes(minutes: number): LocalTime {
  if (!Number.isInteger(minutes) || minutes < 0 || minutes >= 24 * 60) {
    throw new TypeError("Local time minute must fall within one local date.");
  }
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
