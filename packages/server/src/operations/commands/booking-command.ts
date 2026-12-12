import { types as utilTypes } from "node:util";

import {
  createInheritedValue,
  requireIdentifier,
  requireTimeZone,
  requireUtcInstant,
  type JsonCompatibleValue,
  type TimeZone,
  type UtcInstant,
} from "@reserbase/core";

const MAX_IDEMPOTENCY_KEY_LENGTH = 512;
const MAX_PARTICIPANTS = 256;
const MAX_RESOURCE_SELECTIONS = 64;
const MAX_CANCELLATION_REASON_LENGTH = 1_000;
export const BOOKING_EXTENSION_NAMESPACE_PATTERN = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,63}$/u;

export type PublicRequestedTime =
  | Readonly<{
      kind: "FIXED_OCCURRENCE";
      occurrenceId: string;
      expectedInterval?: Readonly<{ startInstant: UtcInstant; endInstant: UtcInstant }>;
    }>
  | Readonly<{
      kind: "ON_DEMAND";
      startInstant: UtcInstant;
      endInstant: UtcInstant;
      timeZone: TimeZone;
    }>;

export interface PublicResourceSelection {
  readonly requirementId: string;
  readonly targetKind: "RESOURCE" | "RESOURCE_POOL";
  readonly targetId: string;
}

export interface PublicBookingCreateCommand {
  readonly serviceOfferingId: string;
  readonly requestedTime: PublicRequestedTime;
  readonly partySize: number;
  readonly participantIds: readonly string[];
  readonly resourceSelections: readonly PublicResourceSelection[];
  readonly idempotencyKey: string;
  readonly extensionData?: Readonly<Record<string, JsonCompatibleValue>>;
}

export interface PublicBookingApproveCommand {
  readonly bookingId: string;
  readonly requirementId: string;
  readonly resourceSelections: readonly PublicResourceSelection[];
  readonly idempotencyKey: string;
}

export interface PublicBookingRejectCommand {
  readonly bookingId: string;
  readonly reason: string | null;
  readonly idempotencyKey: string;
}

export interface PublicBookingAssignCommand {
  readonly bookingId: string;
  readonly requirementId: string;
  readonly resourceSelections: readonly PublicResourceSelection[];
  readonly idempotencyKey: string | null;
}

export interface PublicBookingReassignCommand {
  readonly bookingId: string;
  readonly resourceSelections: readonly PublicResourceSelection[];
  readonly idempotencyKey: string | null;
}

export interface PublicBookingRescheduleCommand {
  readonly bookingId: string;
  readonly requestedTime: PublicRequestedTime;
  readonly resourceSelections: readonly PublicResourceSelection[];
  readonly idempotencyKey: string;
}

export interface PublicBookingPartySizeCommand {
  readonly bookingId: string;
  readonly partySize: number;
  readonly resourceSelections: readonly PublicResourceSelection[];
  readonly idempotencyKey: string | null;
}

export interface PublicBookingCancelCommand {
  readonly bookingId: string;
  readonly reason: string | null;
  readonly idempotencyKey: string;
}

export interface PublicBookingConfirmHoldCommand {
  readonly bookingId: string;
  readonly idempotencyKey: string;
}

export interface PublicBookingTerminalCommand {
  readonly bookingId: string;
  readonly idempotencyKey: string | null;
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
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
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
    return invalid(label, "must be a plain data array");
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined
    || !("value" in lengthDescriptor)
    || !Number.isSafeInteger(lengthDescriptor.value)
    || lengthDescriptor.value < 0
    || lengthDescriptor.value > maximumLength
  ) {
    return invalid(label, "has an invalid length");
  }
  const expected = new Set(["length"]);
  const snapshot: unknown[] = [];
  for (let index = 0; index < lengthDescriptor.value; index += 1) {
    const key = String(index);
    expected.add(key);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      return invalid(label, "must be a dense data array");
    }
    snapshot.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).some((key) => (
    typeof key !== "string" || !expected.has(key)
  ))) {
    return invalid(label, "has invalid fields");
  }
  return Object.freeze(snapshot);
}

function positiveSafeInteger(value: unknown, label: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    return invalid(label, "must be a positive safe integer");
  }
  return value as number;
}

function idempotencyKey(value: unknown, required: boolean) {
  if (value === undefined && !required) {
    return null;
  }
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > MAX_IDEMPOTENCY_KEY_LENGTH
  ) {
    return invalid(
      "Public booking idempotency key",
      `must contain 1 through ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    );
  }
  return value;
}

function cancellationReason(value: unknown) {
  if (
    value !== null
    && (
      typeof value !== "string"
      || Array.from(value).length > MAX_CANCELLATION_REASON_LENGTH
    )
  ) {
    return invalid(
      "Public booking cancellation reason",
      `must be null or at most ${MAX_CANCELLATION_REASON_LENGTH} characters`,
    );
  }
  return value as string | null;
}

function requirePublicBookingInstant(value: unknown): UtcInstant {
  const parts = typeof value === "string"
    ? /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value)
    : null;
  if (parts === null) {
    return invalid("Booking instant", "must include an explicit UTC or numeric offset");
  }
  const [, dateTime, fraction = ""] = parts;
  const local = requireUtcInstant(`${dateTime}.${fraction.padEnd(3, "0")}Z`);
  const offset = parts[3]!;
  if (offset === "Z") return local;
  const minutes = Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4));
  const offsetMilliseconds = (offset[0] === "+" ? minutes : -minutes) * 60_000;
  return requireUtcInstant(new Date(Date.parse(local) - offsetMilliseconds).toISOString());
}

export function createPublicRequestedTime(value: unknown): PublicRequestedTime {
  const kindSnapshot = snapshotRecord(
    value,
    "Public requested time",
    ["kind"],
    ["occurrenceId", "startInstant", "endInstant", "timeZone", "expectedInterval"],
  );
  if (kindSnapshot.kind === "FIXED_OCCURRENCE") {
    const snapshot = snapshotRecord(
      value,
      "Public requested time",
      ["kind", "occurrenceId"],
      ["expectedInterval"],
    );
    let expectedInterval: Extract<PublicRequestedTime, { kind: "FIXED_OCCURRENCE" }>["expectedInterval"];
    if (snapshot.expectedInterval !== undefined) {
      const interval = snapshotRecord(snapshot.expectedInterval, "Expected occurrence interval", [
        "startInstant", "endInstant",
      ]);
      const startInstant = requirePublicBookingInstant(interval.startInstant);
      const endInstant = requirePublicBookingInstant(interval.endInstant);
      if (startInstant >= endInstant) {
        return invalid("Expected occurrence interval", "must be ordered");
      }
      expectedInterval = Object.freeze({ startInstant, endInstant });
    }
    return Object.freeze({
      kind: "FIXED_OCCURRENCE",
      occurrenceId: requireIdentifier(snapshot.occurrenceId),
      ...(expectedInterval === undefined ? {} : { expectedInterval }),
    });
  }
  if (kindSnapshot.kind === "ON_DEMAND") {
    const snapshot = snapshotRecord(
      value,
      "Public requested time",
      ["kind", "startInstant", "endInstant", "timeZone"],
    );
    const startInstant = requirePublicBookingInstant(snapshot.startInstant);
    const endInstant = requirePublicBookingInstant(snapshot.endInstant);
    if (startInstant >= endInstant) {
      return invalid("Public requested time", "range must be ordered");
    }
    return Object.freeze({
      kind: "ON_DEMAND",
      startInstant,
      endInstant,
      timeZone: requireTimeZone(snapshot.timeZone),
    });
  }
  return invalid("Public requested time", "kind is invalid");
}

function createResourceSelection(value: unknown): PublicResourceSelection {
  const snapshot = snapshotRecord(
    value,
    "Public resource selection",
    ["requirementId", "targetKind", "targetId"],
  );
  if (
    snapshot.targetKind !== "RESOURCE"
    && snapshot.targetKind !== "RESOURCE_POOL"
  ) {
    return invalid("Public resource selection", "target kind is invalid");
  }
  return Object.freeze({
    requirementId: requireIdentifier(snapshot.requirementId),
    targetKind: snapshot.targetKind,
    targetId: requireIdentifier(snapshot.targetId),
  });
}

export function createPublicResourceSelections(value: unknown) {
  const selections = snapshotArray(
    value,
    "Public resource selections",
    MAX_RESOURCE_SELECTIONS,
  ).map(createResourceSelection);
  const keys = selections.map(({ requirementId, targetKind, targetId }) => (
    `${requirementId}\u0000${targetKind}\u0000${targetId}`
  ));
  if (new Set(keys).size !== keys.length) {
    return invalid("Public resource selections", "must not contain duplicates");
  }
  return Object.freeze(selections);
}

function participantIds(value: unknown) {
  const identifiers = snapshotArray(
    value,
    "Public booking participant identifiers",
    MAX_PARTICIPANTS,
  ).map(requireIdentifier);
  if (new Set(identifiers).size !== identifiers.length) {
    return invalid(
      "Public booking participant identifiers",
      "must not contain duplicates",
    );
  }
  return Object.freeze(identifiers);
}

export function createPublicBookingCreateCommand(
  value: unknown,
): PublicBookingCreateCommand {
  const snapshot = snapshotRecord(value, "Public booking create command", [
    "serviceOfferingId",
    "requestedTime",
    "partySize",
    "participantIds",
    "resourceSelections",
    "idempotencyKey",
  ], ["extensionData"]);
  const extensionData = snapshot.extensionData === undefined
    ? undefined
    : createBookingExtensionData(snapshot.extensionData);
  return Object.freeze({
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    requestedTime: createPublicRequestedTime(snapshot.requestedTime),
    partySize: positiveSafeInteger(snapshot.partySize, "Public booking party size"),
    participantIds: participantIds(snapshot.participantIds),
    resourceSelections: createPublicResourceSelections(snapshot.resourceSelections),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, true) as string,
    ...(extensionData === undefined ? {} : { extensionData }),
  });
}

export function createBookingExtensionData(value: unknown): Readonly<Record<string, JsonCompatibleValue>> {
  const field = createInheritedValue({ state: "VALUE", value: value as JsonCompatibleValue });
  if (field.state !== "VALUE") return invalid("Public booking extension data", "is invalid");
  const snapshot = field.value;
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return invalid("Public booking extension data", "must be a namespaced object");
  }
  if (Object.keys(snapshot).some((name) => !BOOKING_EXTENSION_NAMESPACE_PATTERN.test(name))) {
    return invalid("Public booking extension data", "contains an invalid namespace");
  }
  return snapshot as Readonly<Record<string, JsonCompatibleValue>>;
}

export function createPublicBookingApproveCommand(
  value: unknown,
): PublicBookingApproveCommand {
  const snapshot = snapshotRecord(value, "Public booking approve command", [
    "bookingId",
    "requirementId",
    "resourceSelections",
    "idempotencyKey",
  ]);
  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    requirementId: requireIdentifier(snapshot.requirementId),
    resourceSelections: createPublicResourceSelections(snapshot.resourceSelections),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, true) as string,
  });
}

export function createPublicBookingRejectCommand(
  value: unknown,
): PublicBookingRejectCommand {
  const snapshot = snapshotRecord(value, "Public booking reject command", [
    "bookingId",
    "reason",
    "idempotencyKey",
  ]);
  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    reason: cancellationReason(snapshot.reason),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, true) as string,
  });
}

export function createPublicBookingAssignCommand(
  value: unknown,
): PublicBookingAssignCommand {
  const snapshot = snapshotRecord(
    value,
    "Public booking assign command",
    ["bookingId", "requirementId", "resourceSelections"],
    ["idempotencyKey"],
  );
  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    requirementId: requireIdentifier(snapshot.requirementId),
    resourceSelections: createPublicResourceSelections(snapshot.resourceSelections),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, false),
  });
}

export function createPublicBookingReassignCommand(
  value: unknown,
): PublicBookingReassignCommand {
  const snapshot = snapshotRecord(
    value,
    "Public booking reassign command",
    ["bookingId", "resourceSelections"],
    ["idempotencyKey"],
  );
  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    resourceSelections: createPublicResourceSelections(snapshot.resourceSelections),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, false),
  });
}

export function createPublicBookingRescheduleCommand(
  value: unknown,
): PublicBookingRescheduleCommand {
  const snapshot = snapshotRecord(value, "Public booking reschedule command", [
    "bookingId",
    "requestedTime",
    "resourceSelections",
    "idempotencyKey",
  ]);
  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    requestedTime: createPublicRequestedTime(snapshot.requestedTime),
    resourceSelections: createPublicResourceSelections(snapshot.resourceSelections),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, true) as string,
  });
}

export function createPublicBookingPartySizeCommand(
  value: unknown,
): PublicBookingPartySizeCommand {
  const snapshot = snapshotRecord(
    value,
    "Public booking party-size command",
    ["bookingId", "partySize", "resourceSelections"],
    ["idempotencyKey"],
  );
  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    partySize: positiveSafeInteger(snapshot.partySize, "Public booking party size"),
    resourceSelections: createPublicResourceSelections(snapshot.resourceSelections),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, false),
  });
}

export function createPublicBookingCancelCommand(
  value: unknown,
): PublicBookingCancelCommand {
  const snapshot = snapshotRecord(value, "Public booking cancel command", [
    "bookingId",
    "reason",
    "idempotencyKey",
  ]);
  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    reason: cancellationReason(snapshot.reason),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, true) as string,
  });
}

export function createPublicBookingConfirmHoldCommand(value: unknown): PublicBookingConfirmHoldCommand {
  const snapshot = snapshotRecord(value, "Public booking confirm-hold command", ["bookingId", "idempotencyKey"]);
  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, true) as string,
  });
}

function createTerminalCommand(
  value: unknown,
  label: string,
): PublicBookingTerminalCommand {
  const snapshot = snapshotRecord(
    value,
    label,
    ["bookingId"],
    ["idempotencyKey"],
  );
  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    idempotencyKey: idempotencyKey(snapshot.idempotencyKey, false),
  });
}

export function createPublicBookingCompleteCommand(value: unknown) {
  return createTerminalCommand(value, "Public booking complete command");
}

export function createPublicBookingNoShowCommand(value: unknown) {
  return createTerminalCommand(value, "Public booking no-show command");
}
