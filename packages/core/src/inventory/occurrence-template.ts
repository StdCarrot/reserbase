import { snapshotPlainArray, snapshotPlainRecord } from "../internal/plain-data.js";
import { requireLocalDate, requireLocalTime, requireTimeZone, type LocalDate, type LocalTime, type TimeZone } from "../scheduling/local-date-time.js";
import { requireIdentifier } from "../tenancy/write-input.js";

export type OccurrenceTemplateCapacity =
  | Readonly<{ state: "FINITE"; value: number }>
  | Readonly<{ state: "UNLIMITED" }>;
export type OccurrenceTemplateLifecycleState = "PUBLISHED" | "RETIRED";

export interface OccurrenceTemplateRevision {
  readonly organizationId: string;
  readonly occurrenceTemplateId: string;
  readonly revision: number;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly timeZone: TimeZone;
  readonly firstLocalDate: LocalDate;
  readonly effectiveLocalDate: LocalDate;
  readonly localStartTime: LocalTime;
  readonly durationMinutes: number;
  readonly intervalWeeks: number;
  readonly weekdays: readonly number[];
  readonly capacity: OccurrenceTemplateCapacity;
  readonly lifecycleState: OccurrenceTemplateLifecycleState;
}

function positive(value: unknown, label: string, maximum: number) {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new TypeError(`${label} must be an integer from 1 through ${maximum}.`);
  }
  return value as number;
}

export function createOccurrenceTemplateRevision(input: OccurrenceTemplateRevision): OccurrenceTemplateRevision {
  const value = snapshotPlainRecord(input, "Occurrence template revision");
  const weekdays = snapshotPlainArray(value.weekdays, "Occurrence template weekdays", 7)
    .map((weekday) => positive(weekday, "Occurrence template weekday", 7));
  if (weekdays.length === 0 || new Set(weekdays).size !== weekdays.length) {
    throw new TypeError("Occurrence template weekdays must be distinct and non-empty.");
  }
  const capacity = snapshotPlainRecord(value.capacity, "Occurrence template capacity");
  const storedCapacity = capacity.state === "UNLIMITED"
    ? Object.freeze({ state: "UNLIMITED" as const })
    : capacity.state === "FINITE"
      ? Object.freeze({ state: "FINITE" as const, value: positive(capacity.value, "Occurrence template capacity", Number.MAX_SAFE_INTEGER) })
      : (() => { throw new TypeError("Occurrence template capacity is invalid."); })();
  if (value.lifecycleState !== "PUBLISHED" && value.lifecycleState !== "RETIRED") {
    throw new TypeError("Occurrence template lifecycle state is invalid.");
  }
  const firstLocalDate = requireLocalDate(value.firstLocalDate);
  const effectiveLocalDate = requireLocalDate(value.effectiveLocalDate);
  if (effectiveLocalDate < firstLocalDate) throw new TypeError("Occurrence template effective date precedes its first date.");
  return Object.freeze({
    organizationId: requireIdentifier(value.organizationId),
    occurrenceTemplateId: requireIdentifier(value.occurrenceTemplateId),
    revision: positive(value.revision, "Occurrence template revision", 1_000_000),
    serviceOfferingId: requireIdentifier(value.serviceOfferingId),
    scopeNodeId: requireIdentifier(value.scopeNodeId),
    timeZone: requireTimeZone(value.timeZone),
    firstLocalDate,
    effectiveLocalDate,
    localStartTime: requireLocalTime(value.localStartTime),
    durationMinutes: positive(value.durationMinutes, "Occurrence template duration", 7 * 24 * 60),
    intervalWeeks: positive(value.intervalWeeks, "Occurrence template interval", 52),
    weekdays: Object.freeze([...weekdays].sort((left, right) => left - right)),
    capacity: storedCapacity,
    lifecycleState: value.lifecycleState,
  });
}
