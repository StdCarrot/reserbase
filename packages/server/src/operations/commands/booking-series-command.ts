import {
  requireIdentifier,
  requireLocalDate,
  requireLocalTime,
  requireTimeZone,
  type LocalDate,
  type LocalTime,
  type TimeZone,
} from "@reserbase/core";

import {
  createBookingExtensionData,
  createPublicRequestedTime,
  createPublicResourceSelections,
  type PublicBookingCreateCommand,
  type PublicRequestedTime,
  type PublicResourceSelection,
} from "./booking-command.js";

import { types as utilTypes } from "node:util";

export type PublicSeriesBoundary =
  | Readonly<{ kind: "COUNT"; count: number }>
  | Readonly<{ kind: "UNTIL"; localDate: LocalDate }>;

export interface PublicSeriesRecurrence {
  readonly frequency: "WEEKLY";
  readonly intervalWeeks: number;
  readonly byWeekday: readonly number[];
  readonly boundary: PublicSeriesBoundary;
}

export interface PublicBookingSeriesCreateCommand {
  readonly extensionData?: PublicBookingCreateCommand["extensionData"];
  readonly serviceOfferingId: string;
  readonly firstLocalDate: LocalDate;
  readonly localStartTime: LocalTime;
  readonly durationMinutes: number;
  readonly timeZone: TimeZone;
  readonly recurrence: PublicSeriesRecurrence;
  readonly exclusionRecurrenceIds: readonly string[];
  readonly occurrenceIds: readonly string[];
  readonly partySize: number;
  readonly participantIds: readonly string[];
  readonly resourceSelections: readonly PublicResourceSelection[];
  readonly idempotencyKey: string;
}

export interface PublicBookingSeriesOccurrenceEditCommand {
  readonly extensionData?: PublicBookingCreateCommand["extensionData"];
  readonly bookingSeriesId: string;
  readonly selectedRecurrenceId: string;
  readonly replacement: PublicRequestedTime | null;
  readonly resourceSelections: readonly PublicResourceSelection[];
  readonly idempotencyKey: string;
}

export interface PublicBookingSeriesForwardSplitCommand {
  readonly bookingSeriesId: string;
  readonly selectedRecurrenceId: string;
  readonly idempotencyKey: string;
}

export interface PublicBookingSeriesWholeEditCommand {
  readonly extensionData?: PublicBookingCreateCommand["extensionData"];
  readonly bookingSeriesId: string;
  readonly durationMinutes: number;
  readonly resourceSelections: readonly PublicResourceSelection[];
  readonly idempotencyKey: string;
}

function invalid(label: string, reason: string): never {
  throw new TypeError(`${label} ${reason}.`);
}

function snapshotRecord(
  value: unknown,
  label: string,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || utilTypes.isProxy(value)
  ) {
    return invalid(label, "must be a plain data record");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return invalid(label, "must be a plain data record");
  }
  const expected = new Set([...requiredKeys, ...optionalKeys]);
  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !expected.has(key)) {
      return invalid(label, "has invalid fields");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      return invalid(label, "must contain data properties only");
    }
    snapshot[key] = descriptor.value;
  }
  if (requiredKeys.some((key) => !Object.hasOwn(snapshot, key))) {
    return invalid(label, "has invalid fields");
  }
  return Object.freeze(snapshot);
}

function snapshotArray(value: unknown, label: string, maximumLength: number) {
  if (
    typeof value !== "object"
    || value === null
    || !Array.isArray(value)
    || utilTypes.isProxy(value)
  ) {
    return invalid(label, "must be a bounded plain data array");
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined
    || !("value" in lengthDescriptor)
    || !Number.isSafeInteger(lengthDescriptor.value)
    || lengthDescriptor.value < 0
    || lengthDescriptor.value > maximumLength
  ) {
    return invalid(label, "must be a bounded plain data array");
  }
  const expected = new Set(["length"]);
  const values: unknown[] = [];
  for (let index = 0; index < lengthDescriptor.value; index += 1) {
    const key = String(index);
    expected.add(key);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      return invalid(label, "must be a dense data array");
    }
    values.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).some((key) => (
    typeof key !== "string" || !expected.has(key)
  ))) {
    return invalid(label, "has invalid fields");
  }
  return Object.freeze(values);
}

function positiveSafeInteger(value: unknown, label: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    return invalid(label, "must be a positive safe integer");
  }
  return value as number;
}

function boundedText(value: unknown, label: string, maximumLength: number) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximumLength
  ) {
    return invalid(label, `must contain 1 through ${maximumLength} characters`);
  }
  return value;
}

function recurrenceIdentifier(value: unknown) {
  return boundedText(value, "Public recurrence identifier", 255);
}

function idempotencyKey(value: unknown) {
  return boundedText(value, "Public booking-series idempotency key", 512);
}

function identifiers(value: unknown, label: string, maximumLength: number) {
  const values = snapshotArray(value, label, maximumLength).map(requireIdentifier);
  if (new Set(values).size !== values.length) {
    return invalid(label, "must not contain duplicates");
  }
  return Object.freeze(values);
}

function recurrence(value: unknown): PublicSeriesRecurrence {
  const snapshot = snapshotRecord(value, "Public series recurrence", [
    "frequency",
    "intervalWeeks",
    "byWeekday",
    "boundary",
  ]);
  if (snapshot.frequency !== "WEEKLY") {
    return invalid("Public series recurrence", "frequency must be WEEKLY");
  }
  const byWeekday = snapshotArray(
    snapshot.byWeekday,
    "Public series weekdays",
    7,
  ).map((weekday) => {
    if (
      !Number.isSafeInteger(weekday)
      || (weekday as number) < 1
      || (weekday as number) > 7
    ) {
      return invalid("Public series weekday", "must be from 1 through 7");
    }
    return weekday as number;
  });
  if (byWeekday.length === 0 || new Set(byWeekday).size !== byWeekday.length) {
    return invalid("Public series weekdays", "must be nonempty and distinct");
  }
  const boundaryRecord = snapshotRecord(
    snapshot.boundary,
    "Public series boundary",
    snapshotRecord(
      snapshot.boundary,
      "Public series boundary",
      ["kind"],
      ["count", "localDate"],
    ).kind
      === "COUNT"
      ? ["kind", "count"]
      : ["kind", "localDate"],
  );
  const boundary = boundaryRecord.kind === "COUNT"
    ? Object.freeze({
        kind: "COUNT" as const,
        count: positiveSafeInteger(boundaryRecord.count, "Public series count"),
      })
    : boundaryRecord.kind === "UNTIL"
      ? Object.freeze({
          kind: "UNTIL" as const,
          localDate: requireLocalDate(boundaryRecord.localDate),
        })
      : invalid("Public series boundary", "kind is invalid");
  return Object.freeze({
    frequency: "WEEKLY",
    intervalWeeks: positiveSafeInteger(
      snapshot.intervalWeeks,
      "Public series interval",
    ),
    byWeekday: Object.freeze([...byWeekday].sort((left, right) => left - right)),
    boundary,
  });
}

export function createPublicBookingSeriesCreateCommand(
  value: unknown,
): PublicBookingSeriesCreateCommand {
  const snapshot = snapshotRecord(value, "Public booking-series create command", [
    "serviceOfferingId",
    "firstLocalDate",
    "localStartTime",
    "durationMinutes",
    "timeZone",
    "recurrence",
    "exclusionRecurrenceIds",
    "occurrenceIds",
    "partySize",
    "participantIds",
    "resourceSelections",
    "idempotencyKey",
  ], ["extensionData"]);
  const exclusionRecurrenceIds = snapshotArray(
    snapshot.exclusionRecurrenceIds,
    "Public series exclusions",
    366,
  ).map(recurrenceIdentifier);
  if (new Set(exclusionRecurrenceIds).size !== exclusionRecurrenceIds.length) {
    return invalid("Public series exclusions", "must not contain duplicates");
  }
  const occurrenceIds = identifiers(
    snapshot.occurrenceIds,
    "Public series occurrence identifiers",
    366,
  );
  return Object.freeze({
    ...(snapshot.extensionData === undefined ? {} : {
      extensionData: createBookingExtensionData(snapshot.extensionData),
    }),
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    firstLocalDate: requireLocalDate(snapshot.firstLocalDate),
    localStartTime: requireLocalTime(snapshot.localStartTime),
    durationMinutes: positiveSafeInteger(
      snapshot.durationMinutes,
      "Public booking-series duration",
    ),
    timeZone: requireTimeZone(snapshot.timeZone),
    recurrence: recurrence(snapshot.recurrence),
    exclusionRecurrenceIds: Object.freeze(exclusionRecurrenceIds),
    occurrenceIds,
    partySize: positiveSafeInteger(snapshot.partySize, "Public series party size"),
    participantIds: identifiers(
      snapshot.participantIds,
      "Public series participant identifiers",
      256,
    ),
    resourceSelections: createPublicResourceSelections(snapshot.resourceSelections),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey),
  });
}

export function createPublicBookingSeriesOccurrenceEditCommand(
  value: unknown,
): PublicBookingSeriesOccurrenceEditCommand {
  const snapshot = snapshotRecord(
    value,
    "Public booking-series occurrence edit command",
    [
      "bookingSeriesId",
      "selectedRecurrenceId",
      "replacement",
      "resourceSelections",
      "idempotencyKey",
    ],
    ["extensionData"],
  );
  if (snapshot.replacement === null && snapshot.extensionData !== undefined) {
    return invalid("Public booking-series occurrence edit command", "cannot include extension data for an exclusion");
  }
  return Object.freeze({
    bookingSeriesId: requireIdentifier(snapshot.bookingSeriesId),
    ...(snapshot.extensionData === undefined ? {} : {
      extensionData: createBookingExtensionData(snapshot.extensionData),
    }),
    selectedRecurrenceId: recurrenceIdentifier(snapshot.selectedRecurrenceId),
    replacement: snapshot.replacement === null
      ? null
      : createPublicRequestedTime(snapshot.replacement),
    resourceSelections: createPublicResourceSelections(snapshot.resourceSelections),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey),
  });
}

export function createPublicBookingSeriesForwardSplitCommand(
  value: unknown,
): PublicBookingSeriesForwardSplitCommand {
  const snapshot = snapshotRecord(
    value,
    "Public booking-series forward split command",
    ["bookingSeriesId", "selectedRecurrenceId", "idempotencyKey"],
  );
  return Object.freeze({
    bookingSeriesId: requireIdentifier(snapshot.bookingSeriesId),
    selectedRecurrenceId: recurrenceIdentifier(snapshot.selectedRecurrenceId),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey),
  });
}

export function createPublicBookingSeriesWholeEditCommand(
  value: unknown,
): PublicBookingSeriesWholeEditCommand {
  const snapshot = snapshotRecord(
    value,
    "Public booking-series whole edit command",
    ["bookingSeriesId", "durationMinutes", "resourceSelections", "idempotencyKey"],
    ["extensionData"],
  );
  return Object.freeze({
    ...(snapshot.extensionData === undefined ? {} : {
      extensionData: createBookingExtensionData(snapshot.extensionData),
    }),
    bookingSeriesId: requireIdentifier(snapshot.bookingSeriesId),
    durationMinutes: positiveSafeInteger(
      snapshot.durationMinutes,
      "Public booking-series duration",
    ),
    resourceSelections: createPublicResourceSelections(snapshot.resourceSelections),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey),
  });
}
