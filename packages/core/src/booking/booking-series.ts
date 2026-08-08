import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import {
  addLocalDays,
  localDateIsoWeekday,
  requireLocalDate,
  requireLocalTime,
  requireTimeZone,
  requireUtcInstant,
  resolveLocalDateTime,
  type LocalDate,
  type LocalTime,
  type TimeZone,
  type UtcInstant,
} from "../scheduling/local-date-time.js";
import { requireIdentifier } from "../tenancy/write-input.js";

export type WeeklyRecurrenceBoundary =
  | Readonly<{ kind: "COUNT"; count: number }>
  | Readonly<{ kind: "UNTIL"; localDate: LocalDate }>;

export interface WeeklyBookingSeriesRule {
  readonly frequency: "WEEKLY";
  readonly intervalWeeks: number;
  readonly byWeekday: readonly number[];
  readonly boundary: WeeklyRecurrenceBoundary;
}

export interface BookingSeriesLimits {
  readonly maxOccurrences: number;
  readonly maxMonths: number;
}

export interface BookingSeriesOccurrence {
  readonly recurrenceId: string;
  readonly recurrencePosition: number;
  readonly localDate: LocalDate;
  readonly localTime: LocalTime;
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly timeZone: TimeZone;
}

export interface BookingSeriesPlan {
  readonly organizationId: string;
  readonly bookingSeriesId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly createdByPrincipalId: string;
  readonly firstLocalDate: LocalDate;
  readonly localStartTime: LocalTime;
  readonly durationMinutes: number;
  readonly timeZone: TimeZone;
  readonly rule: WeeklyBookingSeriesRule;
  readonly limits: BookingSeriesLimits;
  readonly exclusions: readonly string[];
  readonly occurrences: readonly BookingSeriesOccurrence[];
}

export interface CreateWeeklyBookingSeriesPlanInput {
  readonly organizationId: string;
  readonly bookingSeriesId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly createdByPrincipalId: string;
  readonly firstLocalDate: string;
  readonly localStartTime: string;
  readonly durationMinutes: number;
  readonly timeZone: string;
  readonly rule: WeeklyBookingSeriesRule;
  readonly limits?: Partial<BookingSeriesLimits>;
  readonly exclusionRecurrenceIds?: readonly string[];
}

export type BookingSeriesOverride = Readonly<{
  kind: "EXCLUSION" | "REPLACEMENT";
  recurrenceId: string;
  startInstant: UtcInstant | null;
  endInstant: UtcInstant | null;
}>;

export type BookingSeriesEditInput =
  | Readonly<{
      scope: "OCCURRENCE";
      selectedRecurrenceId: string;
      replacement: Readonly<{
        startInstant: string;
        endInstant: string;
      }> | null;
    }>
  | Readonly<{
      scope: "FORWARD";
      selectedRecurrenceId: string;
      newBookingSeriesId: string;
      replacement: null;
    }>
  | Readonly<{
      scope: "SERIES";
      replacement: Readonly<{ durationMinutes: number }>;
    }>;

export interface BookingSeriesEditPlan {
  readonly scope: "OCCURRENCE" | "FORWARD" | "SERIES";
  readonly retainedOccurrences: readonly BookingSeriesOccurrence[];
  readonly overrides: readonly BookingSeriesOverride[];
  readonly forwardSeries: BookingSeriesPlan | null;
  readonly wholeSeries: BookingSeriesPlan | null;
}

export interface WeeklyBookingSeriesForwardSplitMetadata {
  readonly forwardExclusions: readonly string[];
  readonly forwardFirstLocalDate: LocalDate;
  readonly forwardRule: WeeklyBookingSeriesRule;
  readonly originalExclusions: readonly string[];
  readonly originalRule: WeeklyBookingSeriesRule;
}

export interface WeeklyBookingSeriesForwardSplitMetadataInput {
  readonly exclusionRecurrenceIds: readonly string[];
  readonly firstLocalDate: string;
  readonly knownRecurrenceIds: readonly string[];
  readonly rule: WeeklyBookingSeriesRule;
  readonly selectedRecurrenceId: string;
}

const DEFAULT_MAX_OCCURRENCES = 366;
const DEFAULT_MAX_MONTHS = 24;
const MAXIMUM_RECURRENCE_IDENTIFIER_LENGTH = 255;
const createdBookingSeriesPlans = new WeakSet<object>();

function positiveSafeInteger(value: unknown, label: string) {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value <= 0
  ) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value;
}

function recurrenceIdentifier(value: unknown) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > MAXIMUM_RECURRENCE_IDENTIFIER_LENGTH
  ) {
    throw new TypeError(
      "Recurrence identifier must contain 1 through 255 characters.",
    );
  }
  return value;
}

function distinctRecurrenceIdentifiers(value: unknown, maximumLength: number) {
  const values = snapshotPlainArray(
    value,
    "Booking series exclusions",
    maximumLength,
  ).map(recurrenceIdentifier);
  if (new Set(values).size !== values.length) {
    throw new TypeError("Booking series exclusions must be distinct.");
  }
  return Object.freeze(values);
}

function createLimits(value: unknown): BookingSeriesLimits {
  const snapshot = value === undefined
    ? Object.freeze(Object.create(null) as Record<string, unknown>)
    : snapshotPlainRecord(value, "Booking series limits");
  return Object.freeze({
    maxOccurrences: positiveSafeInteger(
      snapshot.maxOccurrences ?? DEFAULT_MAX_OCCURRENCES,
      "Booking series maximum occurrences",
    ),
    maxMonths: positiveSafeInteger(
      snapshot.maxMonths ?? DEFAULT_MAX_MONTHS,
      "Booking series maximum months",
    ),
  });
}

function createBoundary(value: unknown): WeeklyRecurrenceBoundary {
  if (value === undefined) {
    throw new TypeError("Booking series requires a finite COUNT or UNTIL boundary.");
  }
  const snapshot = snapshotPlainRecord(value, "Weekly recurrence boundary");
  if (snapshot.kind === "COUNT") {
    return Object.freeze({
      kind: "COUNT",
      count: positiveSafeInteger(snapshot.count, "Weekly recurrence count"),
    });
  }
  if (snapshot.kind === "UNTIL") {
    return Object.freeze({
      kind: "UNTIL",
      localDate: requireLocalDate(snapshot.localDate),
    });
  }
  throw new TypeError("Booking series requires a finite COUNT or UNTIL boundary.");
}

function createRule(value: unknown): WeeklyBookingSeriesRule {
  const snapshot = snapshotPlainRecord(value, "Weekly recurrence rule");
  if (snapshot.frequency !== "WEEKLY") {
    throw new TypeError("Booking series recurrence frequency must be WEEKLY.");
  }
  const weekdays = snapshotPlainArray(
    snapshot.byWeekday,
    "Weekly recurrence weekdays",
    7,
  ).map((weekday) => {
    if (
      typeof weekday !== "number"
      || !Number.isSafeInteger(weekday)
      || weekday < 1
      || weekday > 7
    ) {
      throw new TypeError("Weekly recurrence weekday must be from 1 through 7.");
    }
    return weekday;
  });
  if (weekdays.length === 0 || new Set(weekdays).size !== weekdays.length) {
    throw new TypeError("Weekly recurrence weekdays must be nonempty and distinct.");
  }
  return Object.freeze({
    frequency: "WEEKLY",
    intervalWeeks: positiveSafeInteger(
      snapshot.intervalWeeks,
      "Weekly recurrence interval",
    ),
    byWeekday: Object.freeze([...weekdays].sort((left, right) => left - right)),
    boundary: createBoundary(snapshot.boundary),
  });
}

function addCalendarMonths(localDate: LocalDate, months: number): LocalDate {
  const [yearValue, monthValue, dayValue] = localDate.split("-");
  const year = Number(yearValue);
  const month = Number(monthValue);
  const day = Number(dayValue);
  const targetMonthIndex = month - 1 + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDayDate = new Date(0);
  lastDayDate.setUTCHours(0, 0, 0, 0);
  lastDayDate.setUTCFullYear(targetYear, targetMonth + 1, 0);
  const lastDay = lastDayDate.getUTCDate();
  return requireLocalDate(
    `${String(targetYear).padStart(4, "0")}-${String(targetMonth + 1).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`,
  );
}

function compactInstant(instant: UtcInstant) {
  return instant
    .replaceAll("-", "")
    .replaceAll(":", "")
    .replace(".000", "");
}

function stableRecurrenceId(
  localDate: LocalDate,
  localTime: LocalTime,
  timeZone: TimeZone,
  instant: UtcInstant,
) {
  const local = `${localDate.replaceAll("-", "")}T${localTime.replace(":", "")}00`;
  return recurrenceIdentifier(`${local}[${timeZone}]/${compactInstant(instant)}`);
}

function recurrenceLocalDate(recurrenceIdValue: unknown) {
  const recurrenceId = recurrenceIdentifier(recurrenceIdValue);
  const match = /^(\d{4})(\d{2})(\d{2})T/.exec(recurrenceId);
  if (match === null) {
    throw new TypeError("Recurrence identifier has no local date.");
  }
  return requireLocalDate(`${match[1]}-${match[2]}-${match[3]}`);
}

function compareCodeUnits(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function recurrencePositionThrough(
  firstLocalDate: LocalDate,
  selectedLocalDate: LocalDate,
  rule: WeeklyBookingSeriesRule,
) {
  let positions = 0;
  let selectedOffset = -1;
  for (let offset = 0; ; offset += 1) {
    const date = addLocalDays(firstLocalDate, offset);
    if (date > selectedLocalDate) {
      break;
    }
    const week = Math.floor(offset / 7);
    if (
      week % rule.intervalWeeks === 0
      && rule.byWeekday.includes(localDateIsoWeekday(date))
    ) {
      positions += 1;
      if (date === selectedLocalDate) {
        selectedOffset = offset;
      }
    }
  }
  if (selectedOffset < 0 || positions === 0) {
    throw new TypeError("Selected recurrence does not match the weekly rule.");
  }
  const selectedWeek = Math.floor(selectedOffset / 7);
  const blockStart = addLocalDays(firstLocalDate, selectedWeek * 7);
  let positionsBeforeBlock = 0;
  for (let offset = 0; offset < selectedWeek * 7; offset += 1) {
    const date = addLocalDays(firstLocalDate, offset);
    const week = Math.floor(offset / 7);
    if (
      week % rule.intervalWeeks === 0
      && rule.byWeekday.includes(localDateIsoWeekday(date))
    ) {
      positionsBeforeBlock += 1;
    }
  }
  return Object.freeze({ blockStart, positions, positionsBeforeBlock });
}

export function createWeeklyBookingSeriesForwardSplitMetadata(
  value: WeeklyBookingSeriesForwardSplitMetadataInput,
): WeeklyBookingSeriesForwardSplitMetadata {
  const snapshot = snapshotPlainRecord(
    value,
    "Weekly booking series forward split metadata",
  );
  const firstLocalDate = requireLocalDate(snapshot.firstLocalDate);
  const rule = createRule(snapshot.rule);
  const selectedRecurrenceId = recurrenceIdentifier(
    snapshot.selectedRecurrenceId,
  );
  const selectedLocalDate = recurrenceLocalDate(selectedRecurrenceId);
  const knownRecurrenceIds = distinctRecurrenceIdentifiers(
    snapshot.knownRecurrenceIds,
    Number.MAX_SAFE_INTEGER,
  );
  if (!knownRecurrenceIds.includes(selectedRecurrenceId)) {
    throw new TypeError("Selected recurrence does not belong to the series.");
  }
  const exclusions = distinctRecurrenceIdentifiers(
    snapshot.exclusionRecurrenceIds,
    Number.MAX_SAFE_INTEGER,
  );
  const position = recurrencePositionThrough(
    firstLocalDate,
    selectedLocalDate,
    rule,
  );
  if (
    (rule.boundary.kind === "COUNT"
      && position.positions > rule.boundary.count)
    || (rule.boundary.kind === "UNTIL"
      && selectedLocalDate > rule.boundary.localDate)
  ) {
    throw new TypeError("Selected recurrence exceeds the weekly boundary.");
  }
  const originalBoundary = rule.boundary.kind === "COUNT"
    ? Object.freeze({ kind: "COUNT" as const, count: position.positions })
    : Object.freeze({
        kind: "UNTIL" as const,
        localDate: selectedLocalDate,
      });
  const forwardBoundary = rule.boundary.kind === "COUNT"
    ? Object.freeze({
        kind: "COUNT" as const,
        count: rule.boundary.count - position.positionsBeforeBlock,
      })
    : rule.boundary;
  if (forwardBoundary.kind === "COUNT" && forwardBoundary.count <= 0) {
    throw new TypeError("Selected recurrence exceeds the weekly boundary.");
  }
  const originalExclusions = [...new Set([
    ...exclusions.filter((recurrenceId) => (
      recurrenceLocalDate(recurrenceId) <= selectedLocalDate
    )),
    ...knownRecurrenceIds.filter((recurrenceId) => (
      recurrenceLocalDate(recurrenceId) === selectedLocalDate
      && compareCodeUnits(recurrenceId, selectedRecurrenceId) >= 0
    )),
  ])].sort(compareCodeUnits);
  const forwardExclusions = [...new Set([
    ...exclusions.filter((recurrenceId) => (
      recurrenceLocalDate(recurrenceId) >= position.blockStart
    )),
    ...knownRecurrenceIds.filter((recurrenceId) => {
      const localDate = recurrenceLocalDate(recurrenceId);
      return localDate >= position.blockStart
        && compareCodeUnits(recurrenceId, selectedRecurrenceId) < 0;
    }),
  ])].sort(compareCodeUnits);
  return Object.freeze({
    forwardExclusions: Object.freeze(forwardExclusions),
    forwardFirstLocalDate: position.blockStart,
    forwardRule: Object.freeze({ ...rule, boundary: forwardBoundary }),
    originalExclusions: Object.freeze(originalExclusions),
    originalRule: Object.freeze({ ...rule, boundary: originalBoundary }),
  });
}

function occurrence(
  recurrencePosition: number,
  localDate: LocalDate,
  localTime: LocalTime,
  timeZone: TimeZone,
  startInstant: UtcInstant,
  durationMinutes: number,
): BookingSeriesOccurrence {
  const endInstant = requireUtcInstant(
    new Date(
      new Date(startInstant).getTime() + durationMinutes * 60_000,
    ).toISOString(),
  );
  return Object.freeze({
    recurrenceId: stableRecurrenceId(
      localDate,
      localTime,
      timeZone,
      startInstant,
    ),
    recurrencePosition,
    localDate,
    localTime,
    startInstant,
    endInstant,
    timeZone,
  });
}

function* candidateDates(
  firstLocalDate: LocalDate,
  rule: WeeklyBookingSeriesRule,
): Generator<Readonly<{
  localDate: LocalDate;
  recurrencePosition: number;
}>> {
  const untilDate = rule.boundary.kind === "UNTIL"
    ? rule.boundary.localDate
    : null;
  let recurrencePosition = 0;
  for (let offset = 0; ; offset += 1) {
    const date = addLocalDays(firstLocalDate, offset);
    if (untilDate !== null && date > untilDate) {
      break;
    }
    const week = Math.floor(offset / 7);
    if (
      week % rule.intervalWeeks !== 0
      || !rule.byWeekday.includes(localDateIsoWeekday(date))
    ) {
      continue;
    }
    yield Object.freeze({ localDate: date, recurrencePosition });
    recurrencePosition += 1;
    if (
      rule.boundary.kind === "COUNT"
      && recurrencePosition === rule.boundary.count
    ) {
      break;
    }
  }
}

function registerPlan(value: Omit<BookingSeriesPlan, "occurrences"> & Readonly<{
  occurrences: readonly BookingSeriesOccurrence[];
}>): BookingSeriesPlan {
  const plan = Object.freeze<BookingSeriesPlan>({
    ...value,
    occurrences: Object.freeze([...value.occurrences]),
  });
  createdBookingSeriesPlans.add(plan);
  return plan;
}

export function createWeeklyBookingSeriesPlan(
  value: CreateWeeklyBookingSeriesPlanInput,
): BookingSeriesPlan {
  const snapshot = snapshotPlainRecord(value, "Booking series input");
  const organizationId = requireIdentifier(snapshot.organizationId);
  const bookingSeriesId = requireIdentifier(snapshot.bookingSeriesId);
  const serviceOfferingId = requireIdentifier(snapshot.serviceOfferingId);
  const scopeNodeId = requireIdentifier(snapshot.scopeNodeId);
  const createdByPrincipalId = requireIdentifier(snapshot.createdByPrincipalId);
  const firstLocalDate = requireLocalDate(snapshot.firstLocalDate);
  const localStartTime = requireLocalTime(snapshot.localStartTime);
  const durationMinutes = positiveSafeInteger(
    snapshot.durationMinutes,
    "Booking series duration",
  );
  const timeZone = requireTimeZone(snapshot.timeZone);
  const rule = createRule(snapshot.rule);
  const limits = createLimits(snapshot.limits);
  const exclusions = distinctRecurrenceIdentifiers(
    snapshot.exclusionRecurrenceIds ?? [],
    limits.maxOccurrences,
  );
  const excluded = new Set(exclusions);
  const occurrences: BookingSeriesOccurrence[] = [];
  let candidateCount = 0;
  let maximumDate: LocalDate | null = null;
  for (const candidate of candidateDates(firstLocalDate, rule)) {
    candidateCount += 1;
    const resolved = resolveLocalDateTime({
      localDate: candidate.localDate,
      localTime: localStartTime,
      timeZone,
    });
    for (const startInstant of resolved) {
      const resolvedOccurrence = occurrence(
        candidate.recurrencePosition,
        candidate.localDate,
        localStartTime,
        timeZone,
        startInstant,
        durationMinutes,
      );
      if (excluded.has(resolvedOccurrence.recurrenceId)) {
        continue;
      }
      maximumDate ??= addCalendarMonths(
        resolvedOccurrence.localDate,
        limits.maxMonths,
      );
      if (resolvedOccurrence.localDate > maximumDate) {
        throw new TypeError(
          `Booking series must end within ${limits.maxMonths} months.`,
        );
      }
      occurrences.push(resolvedOccurrence);
      if (occurrences.length > limits.maxOccurrences) {
        throw new TypeError(
          `Booking series cannot exceed ${limits.maxOccurrences} occurrences.`,
        );
      }
    }
  }
  if (candidateCount === 0) {
    throw new TypeError("Booking series must contain at least one recurrence.");
  }
  if (occurrences.length === 0) {
    throw new TypeError(
      "Booking series must contain at least one reservable occurrence.",
    );
  }
  return registerPlan({
    organizationId,
    bookingSeriesId,
    serviceOfferingId,
    scopeNodeId,
    createdByPrincipalId,
    firstLocalDate,
    localStartTime,
    durationMinutes,
    timeZone,
    rule,
    limits,
    exclusions,
    occurrences,
  });
}

export function requireCreatedBookingSeriesPlan(
  value: BookingSeriesPlan,
): BookingSeriesPlan {
  if (
    typeof value !== "object"
    || value === null
    || !createdBookingSeriesPlans.has(value)
  ) {
    throw new TypeError(
      "Booking series plan must be created by createWeeklyBookingSeriesPlan.",
    );
  }
  return value;
}

function replacementOverride(
  recurrenceIdValue: string,
  value: unknown,
): BookingSeriesOverride {
  const recurrenceId = recurrenceIdentifier(recurrenceIdValue);
  if (value === null) {
    return Object.freeze({
      kind: "EXCLUSION",
      recurrenceId,
      startInstant: null,
      endInstant: null,
    });
  }
  const snapshot = snapshotPlainRecord(value, "Booking occurrence replacement");
  const startInstant = requireUtcInstant(snapshot.startInstant);
  const endInstant = requireUtcInstant(snapshot.endInstant);
  if (startInstant >= endInstant) {
    throw new TypeError("Booking occurrence replacement must have a positive range.");
  }
  return Object.freeze({
    kind: "REPLACEMENT",
    recurrenceId,
    startInstant,
    endInstant,
  });
}

function clonePlan(
  plan: BookingSeriesPlan,
  changes: Partial<Pick<
    BookingSeriesPlan,
    "bookingSeriesId" | "durationMinutes" | "exclusions" | "firstLocalDate"
      | "occurrences" | "rule"
  >>,
) {
  return registerPlan({ ...plan, ...changes });
}

export function createBookingSeriesEditPlan(
  suppliedPlan: BookingSeriesPlan,
  value: BookingSeriesEditInput,
): BookingSeriesEditPlan {
  const plan = requireCreatedBookingSeriesPlan(suppliedPlan);
  const snapshot = snapshotPlainRecord(value, "Booking series edit input");
  if (snapshot.scope === "OCCURRENCE") {
    const recurrenceId = recurrenceIdentifier(snapshot.selectedRecurrenceId);
    if (!plan.occurrences.some((entry) => entry.recurrenceId === recurrenceId)) {
      throw new TypeError("Selected recurrence does not belong to the series.");
    }
    return Object.freeze({
      scope: "OCCURRENCE",
      retainedOccurrences: plan.occurrences,
      overrides: Object.freeze([
        replacementOverride(recurrenceId, snapshot.replacement),
      ]),
      forwardSeries: null,
      wholeSeries: null,
    });
  }
  if (snapshot.scope === "FORWARD") {
    const recurrenceId = recurrenceIdentifier(snapshot.selectedRecurrenceId);
    const index = plan.occurrences.findIndex(
      (entry) => entry.recurrenceId === recurrenceId,
    );
    if (index < 0) {
      throw new TypeError("Selected recurrence does not belong to the series.");
    }
    const newBookingSeriesId = requireIdentifier(snapshot.newBookingSeriesId);
    if (newBookingSeriesId === plan.bookingSeriesId) {
      throw new TypeError("Forward series identifier must be new.");
    }
    const metadata = createWeeklyBookingSeriesForwardSplitMetadata({
      exclusionRecurrenceIds: plan.exclusions,
      firstLocalDate: plan.firstLocalDate,
      knownRecurrenceIds: [
        ...plan.occurrences.map(({ recurrenceId: value }) => value),
        ...plan.exclusions,
      ],
      rule: plan.rule,
      selectedRecurrenceId: recurrenceId,
    });
    return Object.freeze({
      scope: "FORWARD",
      retainedOccurrences: Object.freeze(plan.occurrences.slice(0, index)),
      overrides: Object.freeze([]),
      forwardSeries: clonePlan(plan, {
        bookingSeriesId: newBookingSeriesId,
        firstLocalDate: metadata.forwardFirstLocalDate,
        rule: metadata.forwardRule,
        exclusions: metadata.forwardExclusions,
        occurrences: Object.freeze(plan.occurrences.slice(index)),
      }),
      wholeSeries: null,
    });
  }
  if (snapshot.scope === "SERIES") {
    const replacement = snapshotPlainRecord(
      snapshot.replacement,
      "Whole booking series replacement",
    );
    const durationMinutes = positiveSafeInteger(
      replacement.durationMinutes,
      "Booking series duration",
    );
    const occurrences = plan.occurrences.map((entry) => Object.freeze({
      ...entry,
      endInstant: requireUtcInstant(new Date(
        new Date(entry.startInstant).getTime() + durationMinutes * 60_000,
      ).toISOString()),
    }));
    return Object.freeze({
      scope: "SERIES",
      retainedOccurrences: Object.freeze([]),
      overrides: Object.freeze([]),
      forwardSeries: null,
      wholeSeries: clonePlan(plan, { durationMinutes, occurrences }),
    });
  }
  throw new TypeError(
    "Booking series edit scope must be OCCURRENCE, FORWARD, or SERIES.",
  );
}
