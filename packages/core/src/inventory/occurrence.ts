import { StableError } from "../errors.js";
import {
  createInventoryAllocationInputs,
  type InventoryAllocationInput,
} from "./inventory.js";
import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import {
  createInheritedValue,
  type JsonCompatibleValue,
} from "../policy/inherited-value.js";
import {
  requireTimeZone,
  requireUtcInstant,
  type TimeZone,
  type UtcInstant,
} from "../scheduling/local-date-time.js";
import { requireIdentifier } from "../tenancy/write-input.js";

export type OccurrenceState = "PUBLISHED" | "CLOSED";
export type OccurrenceCapacityState = "FINITE" | "UNLIMITED";
export type OccurrenceReleaseStatus =
  | "REJECTED"
  | "CANCELLED"
  | "EXPIRED"
  | "COMPLETED"
  | "NO_SHOW";

export interface Occurrence {
  readonly organizationId: string;
  readonly occurrenceId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly timeZone: TimeZone;
  readonly state: OccurrenceState;
  readonly capacityState: OccurrenceCapacityState;
  readonly capacity: number | null;
  readonly reservedQuantity: number | null;
}

export interface OccurrenceReservationInput {
  readonly bookingId: string;
  readonly occurrenceId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly timeZone: TimeZone;
  readonly quantity: number;
  readonly participantIds: readonly string[];
  readonly policySnapshot: JsonCompatibleValue;
  readonly priceSnapshot: JsonCompatibleValue;
  readonly unmetRequirements: readonly string[];
  readonly externalIdentifiers: JsonCompatibleValue;
  readonly metadata: JsonCompatibleValue;
  readonly status?: "PENDING" | "CONFIRMED";
  readonly allocations?: readonly InventoryAllocationInput[];
}

export type OccurrenceTerminalOutcome =
  | Readonly<{ status: "CANCELLED"; reason: string | null }>
  | Readonly<{
      status: Exclude<OccurrenceReleaseStatus, "CANCELLED">;
    }>;

export interface OccurrenceReleaseInput {
  readonly bookingId: string;
  readonly occurrenceId: string;
  readonly terminalOutcome: OccurrenceTerminalOutcome;
}

export interface ReservedOccurrenceBooking {
  readonly bookingId: string;
  readonly occurrenceId: string;
  readonly status: "PENDING" | "CONFIRMED";
}

export interface ReleasedOccurrenceBooking {
  readonly bookingId: string;
  readonly occurrenceId: string;
  readonly status: OccurrenceReleaseStatus;
}

const createdOccurrences = new WeakSet<object>();
const createdOccurrenceReservationInputs = new WeakSet<object>();
const createdOccurrenceReleaseInputs = new WeakSet<object>();

function requirePositiveSafeInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value <= 0
  ) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value;
}

function requireNonnegativeSafeInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < 0
  ) {
    throw new TypeError(`${label} must be a nonnegative safe integer.`);
  }
  return value;
}

function cloneJson(value: unknown): JsonCompatibleValue {
  const cloned = createInheritedValue({
    state: "VALUE",
    value: value as JsonCompatibleValue,
  });
  if (cloned.state !== "VALUE") {
    throw new TypeError("JSON snapshot could not be created.");
  }
  return cloned.value;
}

function distinctIdentifiers(value: unknown, label: string): readonly string[] {
  const snapshot = snapshotPlainArray(value, label, 64);
  const identifiers = snapshot.map(requireIdentifier);
  if (new Set(identifiers).size !== identifiers.length) {
    throw new TypeError(`${label} must not contain duplicate identifiers.`);
  }
  return Object.freeze(identifiers);
}

function requireOccurrenceState(value: unknown): OccurrenceState {
  if (value !== "PUBLISHED" && value !== "CLOSED") {
    throw new TypeError("Occurrence state must be PUBLISHED or CLOSED.");
  }
  return value;
}

export function createOccurrence(value: Occurrence): Occurrence {
  const snapshot = snapshotPlainRecord(value, "Occurrence");
  const startInstant = requireUtcInstant(snapshot.startInstant);
  const endInstant = requireUtcInstant(snapshot.endInstant);
  if (new Date(startInstant).getTime() >= new Date(endInstant).getTime()) {
    throw new TypeError("Occurrence range must be ordered.");
  }
  const capacityState = snapshot.capacityState;
  let capacity: number | null;
  let reservedQuantity: number | null;
  if (capacityState === "FINITE") {
    capacity = requirePositiveSafeInteger(
      snapshot.capacity,
      "Occurrence capacity",
    );
    reservedQuantity = requireNonnegativeSafeInteger(
      snapshot.reservedQuantity,
      "Occurrence reserved quantity",
    );
    if (reservedQuantity > capacity) {
      throw new TypeError(
        "Occurrence reserved quantity must not exceed capacity.",
      );
    }
  } else if (capacityState === "UNLIMITED") {
    if (snapshot.capacity !== null || snapshot.reservedQuantity !== null) {
      throw new TypeError(
        "Unlimited occurrence capacity must not contain finite quantities.",
      );
    }
    capacity = null;
    reservedQuantity = null;
  } else {
    throw new TypeError(
      "Occurrence capacity state must be FINITE or UNLIMITED.",
    );
  }
  const occurrence = Object.freeze<Occurrence>({
    organizationId: requireIdentifier(snapshot.organizationId),
    occurrenceId: requireIdentifier(snapshot.occurrenceId),
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    scopeNodeId: requireIdentifier(snapshot.scopeNodeId),
    startInstant,
    endInstant,
    timeZone: requireTimeZone(snapshot.timeZone),
    state: requireOccurrenceState(snapshot.state),
    capacityState,
    capacity,
    reservedQuantity,
  });
  createdOccurrences.add(occurrence);
  return occurrence;
}

export function requireCreatedOccurrence(value: Occurrence): Occurrence {
  if (
    typeof value !== "object"
    || value === null
    || !createdOccurrences.has(value)
  ) {
    throw new TypeError("Occurrence must be created by createOccurrence.");
  }
  return value;
}

export function createOccurrenceReservationInput(
  value: OccurrenceReservationInput,
): OccurrenceReservationInput {
  const snapshot = snapshotPlainRecord(value, "Occurrence reservation input");
  const startInstant = requireUtcInstant(snapshot.startInstant);
  const endInstant = requireUtcInstant(snapshot.endInstant);
  if (new Date(startInstant).getTime() >= new Date(endInstant).getTime()) {
    throw new TypeError("Occurrence reservation range must be ordered.");
  }
  const unmetRequirements = distinctIdentifiers(
    snapshot.unmetRequirements,
    "Unmet requirements",
  );
  const status = snapshot.status === undefined ? "CONFIRMED" : snapshot.status;
  if (status !== "PENDING" && status !== "CONFIRMED") {
    throw new TypeError("Occurrence reservation status is invalid.");
  }
  if (status === "CONFIRMED" && unmetRequirements.length !== 0) {
    throw new TypeError(
      "Confirmed occurrence reservations must not contain unmet requirements.",
    );
  }
  const allocations = createInventoryAllocationInputs(
    (snapshot.allocations ?? []) as readonly InventoryAllocationInput[],
  );
  const input = Object.freeze<OccurrenceReservationInput>({
    bookingId: requireIdentifier(snapshot.bookingId),
    occurrenceId: requireIdentifier(snapshot.occurrenceId),
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    scopeNodeId: requireIdentifier(snapshot.scopeNodeId),
    startInstant,
    endInstant,
    timeZone: requireTimeZone(snapshot.timeZone),
    quantity: requirePositiveSafeInteger(
      snapshot.quantity,
      "Occurrence reservation quantity",
    ),
    participantIds: distinctIdentifiers(
      snapshot.participantIds,
      "Booking participant identifiers",
    ),
    policySnapshot: cloneJson(snapshot.policySnapshot),
    priceSnapshot: cloneJson(snapshot.priceSnapshot),
    unmetRequirements,
    externalIdentifiers: cloneJson(snapshot.externalIdentifiers),
    metadata: cloneJson(snapshot.metadata),
    status,
    allocations,
  });
  createdOccurrenceReservationInputs.add(input);
  return input;
}

export function requireCreatedOccurrenceReservationInput(
  value: OccurrenceReservationInput,
): OccurrenceReservationInput {
  if (
    typeof value !== "object"
    || value === null
    || !createdOccurrenceReservationInputs.has(value)
  ) {
    throw new TypeError(
      "Occurrence reservation input must be created by "
        + "createOccurrenceReservationInput.",
    );
  }
  return value;
}

function createTerminalOutcome(value: unknown): OccurrenceTerminalOutcome {
  const snapshot = snapshotPlainRecord(value, "Occurrence terminal outcome");
  if (snapshot.status === "CANCELLED") {
    if (
      snapshot.reason !== null
      && (
        typeof snapshot.reason !== "string"
        || snapshot.reason.length > 1_000
      )
    ) {
      throw new TypeError(
        "Occurrence cancellation reason must be null or at most 1000 characters.",
      );
    }
    return Object.freeze({
      status: "CANCELLED",
      reason: snapshot.reason as string | null,
    });
  }
  if (
    snapshot.status !== "REJECTED"
    && snapshot.status !== "EXPIRED"
    && snapshot.status !== "COMPLETED"
    && snapshot.status !== "NO_SHOW"
  ) {
    throw new TypeError("Occurrence terminal outcome is invalid.");
  }
  return Object.freeze({ status: snapshot.status });
}

export function createOccurrenceReleaseInput(
  value: OccurrenceReleaseInput,
): OccurrenceReleaseInput {
  const snapshot = snapshotPlainRecord(value, "Occurrence release input");
  const input = Object.freeze<OccurrenceReleaseInput>({
    bookingId: requireIdentifier(snapshot.bookingId),
    occurrenceId: requireIdentifier(snapshot.occurrenceId),
    terminalOutcome: createTerminalOutcome(snapshot.terminalOutcome),
  });
  createdOccurrenceReleaseInputs.add(input);
  return input;
}

export function requireCreatedOccurrenceReleaseInput(
  value: OccurrenceReleaseInput,
): OccurrenceReleaseInput {
  if (
    typeof value !== "object"
    || value === null
    || !createdOccurrenceReleaseInputs.has(value)
  ) {
    throw new TypeError(
      "Occurrence release input must be created by createOccurrenceReleaseInput.",
    );
  }
  return value;
}

export function occurrenceNotEligible(): StableError {
  return new StableError(
    "OCCURRENCE_NOT_ELIGIBLE",
    "The occurrence is outside its booking eligibility window.",
    { details: { retryable: false } },
  );
}

export function occurrenceInventoryAlreadyReleased(): StableError {
  return new StableError(
    "OCCURRENCE_INVENTORY_ALREADY_RELEASED",
    "Occurrence inventory has already been released for this booking.",
    { details: { retryable: false } },
  );
}

export function occurrenceInventoryReleaseConflict(): StableError {
  return new StableError(
    "OCCURRENCE_INVENTORY_RELEASE_CONFLICT",
    "Occurrence inventory cannot be released from the stored quantity.",
    { details: { retryable: false } },
  );
}
