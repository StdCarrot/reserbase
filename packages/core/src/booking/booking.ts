import {
  bookingStatuses,
  createInventoryAllocationInputs,
  type BookingStatus,
  type InventoryAllocationInput,
} from "../inventory/inventory.js";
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

export type BookingPaymentTiming = "BEFORE_APPROVAL" | "AFTER_APPROVAL";
export type BookingRequirementKind = "APPROVAL" | "PAYMENT" | "ASSIGNMENT";

export interface BookingLifecyclePolicySnapshot {
  readonly [key: string]: JsonCompatibleValue;
  readonly approvalRequirementId: string | null;
  readonly paymentRequirementId: string | null;
  readonly paymentTiming: BookingPaymentTiming | null;
  readonly assignmentRequirementIds: readonly string[];
  readonly cancellationCutoffMinutes: number | null;
  readonly reschedulingCutoffMinutes: number | null;
}

export interface Booking {
  readonly organizationId: string;
  readonly bookingId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly createdByPrincipalId: string;
  readonly occurrenceId: string | null;
  readonly bookingSeriesId: string | null;
  readonly recurrenceId: string | null;
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly timeZone: TimeZone;
  readonly partySize: number;
  readonly participantIds: readonly string[];
  readonly status: BookingStatus;
  readonly policySnapshot: BookingLifecyclePolicySnapshot;
  readonly priceSnapshot: JsonCompatibleValue;
  readonly unmetRequirements: readonly string[];
  readonly holdExpiresInstant: UtcInstant | null;
  readonly cancelledInstant: UtcInstant | null;
  readonly cancelledByPrincipalId: string | null;
  readonly cancellationReason: string | null;
  readonly completedInstant: UtcInstant | null;
  readonly completedByPrincipalId: string | null;
  readonly externalIdentifiers: JsonCompatibleValue;
  readonly metadata: JsonCompatibleValue;
  readonly createdInstant: UtcInstant;
  readonly updatedInstant: UtcInstant;
  readonly allocations: readonly InventoryAllocationInput[];
}

export interface BookingStartInput {
  readonly organizationId: string;
  readonly bookingId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly createdByPrincipalId: string;
  readonly occurrenceId: string | null;
  readonly bookingSeriesId: string | null;
  readonly recurrenceId: string | null;
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly timeZone: TimeZone;
  readonly partySize: number;
  readonly participantIds: readonly string[];
  readonly policySnapshot: BookingLifecyclePolicySnapshot;
  readonly priceSnapshot: JsonCompatibleValue;
  readonly unmetRequirements: readonly string[];
  readonly holdExpiresInstant: UtcInstant | null;
  readonly externalIdentifiers: JsonCompatibleValue;
  readonly metadata: JsonCompatibleValue;
  readonly createdInstant: UtcInstant;
  readonly allocations: readonly InventoryAllocationInput[];
}

const createdBookings = new WeakSet<object>();
const createdBookingLifecyclePolicySnapshots = new WeakSet<object>();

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

function optionalIdentifier(value: unknown): string | null {
  return value === null ? null : requireIdentifier(value);
}

function nullableInstant(value: unknown): UtcInstant | null {
  return value === null ? null : requireUtcInstant(value);
}

function distinctIdentifiers(value: unknown, label: string): readonly string[] {
  const snapshot = snapshotPlainArray(value, label, 256);
  const identifiers = snapshot.map(requireIdentifier);
  if (new Set(identifiers).size !== identifiers.length) {
    throw new TypeError(`${label} must not contain duplicate identifiers.`);
  }
  return Object.freeze(identifiers);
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

function requireStatus(value: unknown): BookingStatus {
  if (!(bookingStatuses as readonly unknown[]).includes(value)) {
    throw new TypeError("Booking status is invalid.");
  }
  return value as BookingStatus;
}

function cancellationReason(value: unknown): string | null {
  if (
    value !== null
    && (typeof value !== "string" || value.length > 1_000)
  ) {
    throw new TypeError(
      "Booking cancellation reason must be null or at most 1000 characters.",
    );
  }
  return value as string | null;
}

function nullablePolicyIdentifier(value: unknown): string | null {
  return value === null ? null : requireIdentifier(value);
}

function nullableCutoff(value: unknown, label: string): number | null {
  if (value === null) {
    return null;
  }
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < 0
  ) {
    throw new TypeError(`${label} must be null or a nonnegative safe integer.`);
  }
  return value;
}

export function createBookingLifecyclePolicySnapshot(
  value: BookingLifecyclePolicySnapshot,
): BookingLifecyclePolicySnapshot {
  const snapshot = snapshotPlainRecord(
    value,
    "Booking lifecycle policy snapshot",
  );
  const approvalRequirementId = nullablePolicyIdentifier(
    snapshot.approvalRequirementId,
  );
  const paymentRequirementId = nullablePolicyIdentifier(
    snapshot.paymentRequirementId,
  );
  const assignmentRequirementIds = distinctIdentifiers(
    snapshot.assignmentRequirementIds,
    "Booking assignment requirement identifiers",
  );
  const requirementIds = [
    approvalRequirementId,
    paymentRequirementId,
    ...assignmentRequirementIds,
  ].filter((identifier): identifier is string => identifier !== null);
  if (new Set(requirementIds).size !== requirementIds.length) {
    throw new TypeError("Booking policy requirement identifiers must be distinct.");
  }
  const paymentTiming = snapshot.paymentTiming;
  if (paymentRequirementId === null) {
    if (paymentTiming !== null) {
      throw new TypeError(
        "Booking payment timing requires a payment requirement identifier.",
      );
    }
  } else if (
    paymentTiming !== "BEFORE_APPROVAL"
    && paymentTiming !== "AFTER_APPROVAL"
  ) {
    throw new TypeError(
      "Booking payment timing must be BEFORE_APPROVAL or AFTER_APPROVAL.",
    );
  }
  const clonedValue = cloneJson(value);
  if (
    typeof clonedValue !== "object"
    || clonedValue === null
    || Array.isArray(clonedValue)
  ) {
    throw new TypeError("Booking lifecycle policy snapshot must be an object.");
  }
  const clonedRecord = clonedValue as Readonly<
    Record<string, JsonCompatibleValue>
  >;
  const policy = Object.freeze<BookingLifecyclePolicySnapshot>({
    ...clonedRecord,
    approvalRequirementId,
    paymentRequirementId,
    paymentTiming: paymentTiming as BookingPaymentTiming | null,
    assignmentRequirementIds,
    cancellationCutoffMinutes: nullableCutoff(
      snapshot.cancellationCutoffMinutes,
      "Booking cancellation cutoff",
    ),
    reschedulingCutoffMinutes: nullableCutoff(
      snapshot.reschedulingCutoffMinutes,
      "Booking rescheduling cutoff",
    ),
  });
  createdBookingLifecyclePolicySnapshots.add(policy);
  return policy;
}

export function requireCreatedBookingLifecyclePolicySnapshot(
  value: BookingLifecyclePolicySnapshot,
): BookingLifecyclePolicySnapshot {
  if (
    typeof value !== "object"
    || value === null
    || !createdBookingLifecyclePolicySnapshots.has(value)
  ) {
    throw new TypeError(
      "Booking lifecycle policy snapshot must be created by its factory.",
    );
  }
  return value;
}

function validateStatusFields(booking: Booking): void {
  const configuredRequirementIds = new Set([
    booking.policySnapshot.approvalRequirementId,
    booking.policySnapshot.paymentRequirementId,
    ...booking.policySnapshot.assignmentRequirementIds,
  ].filter((identifier): identifier is string => identifier !== null));
  if (booking.unmetRequirements.some(
    (identifier) => !configuredRequirementIds.has(identifier),
  )) {
    throw new TypeError(
      "Booking unmet requirements must be configured by lifecycle policy.",
    );
  }
  if (
    (booking.status === "COMPLETED" || booking.status === "NO_SHOW")
    && booking.unmetRequirements.length > 0
  ) {
    throw new TypeError(
      "COMPLETED and NO_SHOW bookings must not contain unmet requirements.",
    );
  }
  if (
    booking.status === "HOLD"
    || booking.status === "PENDING"
    || booking.status === "CONFIRMED"
  ) {
    const approvalRequirementId = booking.policySnapshot.approvalRequirementId;
    const paymentRequirementId = booking.policySnapshot.paymentRequirementId;
    if (approvalRequirementId !== null && paymentRequirementId !== null) {
      const approvalUnmet = booking.unmetRequirements.includes(
        approvalRequirementId,
      );
      const paymentUnmet = booking.unmetRequirements.includes(
        paymentRequirementId,
      );
      if (
        booking.policySnapshot.paymentTiming === "BEFORE_APPROVAL"
        && !approvalUnmet
        && paymentUnmet
      ) {
        throw new TypeError(
          "Active booking approval cannot precede required payment.",
        );
      }
      if (
        booking.policySnapshot.paymentTiming === "AFTER_APPROVAL"
        && approvalUnmet
        && !paymentUnmet
      ) {
        throw new TypeError(
          "Active booking payment cannot precede required approval.",
        );
      }
    }
  }
  if (
    booking.holdExpiresInstant !== null
    && new Date(booking.holdExpiresInstant).getTime()
      <= new Date(booking.createdInstant).getTime()
  ) {
    throw new TypeError(
      "Booking hold expiration must be later than its creation instant.",
    );
  }
  if (booking.status === "HOLD") {
    if (booking.holdExpiresInstant === null) {
      throw new TypeError("HOLD bookings require a hold expiration instant.");
    }
  }
  if (
    (booking.status === "PENDING" || booking.status === "CONFIRMED")
    && booking.holdExpiresInstant !== null
  ) {
    throw new TypeError(
      "PENDING and CONFIRMED bookings must not retain an active hold.",
    );
  }
  if (booking.status === "PENDING" && booking.unmetRequirements.length === 0) {
    throw new TypeError("PENDING bookings require an unmet requirement.");
  }
  if (
    booking.status === "CONFIRMED"
    && booking.unmetRequirements.length > 0
  ) {
    throw new TypeError(
      "CONFIRMED bookings must not contain unmet requirements.",
    );
  }
  if (booking.status === "EXPIRED" && booking.holdExpiresInstant === null) {
    throw new TypeError("EXPIRED bookings require a hold expiration instant.");
  }
  if (
    booking.status === "EXPIRED"
    && new Date(booking.updatedInstant).getTime()
      < new Date(booking.holdExpiresInstant as UtcInstant).getTime()
  ) {
    throw new TypeError(
      "EXPIRED booking updates must not precede hold expiration.",
    );
  }

  const isCancelled = booking.status === "CANCELLED";
  if (
    isCancelled
      !== (
        booking.cancelledInstant !== null
        && booking.cancelledByPrincipalId !== null
      )
    || (!isCancelled && booking.cancellationReason !== null)
  ) {
    throw new TypeError(
      "Only CANCELLED bookings must contain complete cancellation data.",
    );
  }
  if (
    booking.cancelledInstant !== null
    && new Date(booking.cancelledInstant).getTime()
      < new Date(booking.createdInstant).getTime()
  ) {
    throw new TypeError(
      "Booking cancellation instant must not precede creation.",
    );
  }

  const isCompleted = booking.status === "COMPLETED";
  if (
    isCompleted
      !== (
        booking.completedInstant !== null
        && booking.completedByPrincipalId !== null
      )
  ) {
    throw new TypeError(
      "Only COMPLETED bookings must contain complete completion data.",
    );
  }
  if (
    (booking.status === "COMPLETED" || booking.status === "NO_SHOW")
    && booking.holdExpiresInstant !== null
  ) {
    throw new TypeError(
      "COMPLETED and NO_SHOW bookings must not retain a hold expiration.",
    );
  }
  if (
    booking.completedInstant !== null
    && new Date(booking.completedInstant).getTime()
      < new Date(booking.endInstant).getTime()
  ) {
    throw new TypeError(
      "Booking completion instant must not precede booking end.",
    );
  }
  if (
    (booking.status === "COMPLETED" || booking.status === "NO_SHOW")
    && new Date(booking.updatedInstant).getTime()
      < new Date(booking.endInstant).getTime()
  ) {
    throw new TypeError(
      "COMPLETED and NO_SHOW booking updates must not precede booking end.",
    );
  }
}

export function createBooking(value: Booking): Booking {
  const snapshot = snapshotPlainRecord(value, "Booking");
  const startInstant = requireUtcInstant(snapshot.startInstant);
  const endInstant = requireUtcInstant(snapshot.endInstant);
  if (new Date(startInstant).getTime() >= new Date(endInstant).getTime()) {
    throw new TypeError("Booking range must be ordered.");
  }
  const bookingSeriesId = optionalIdentifier(snapshot.bookingSeriesId);
  const recurrenceId = optionalIdentifier(snapshot.recurrenceId);
  if ((bookingSeriesId === null) !== (recurrenceId === null)) {
    throw new TypeError(
      "Booking series and recurrence identifiers must appear together.",
    );
  }
  const createdInstant = requireUtcInstant(snapshot.createdInstant);
  const updatedInstant = requireUtcInstant(snapshot.updatedInstant);
  if (
    new Date(updatedInstant).getTime() < new Date(createdInstant).getTime()
  ) {
    throw new TypeError(
      "Booking update instant must not precede its creation instant.",
    );
  }
  const policySnapshot = requireCreatedBookingLifecyclePolicySnapshot(
    snapshot.policySnapshot as BookingLifecyclePolicySnapshot,
  );
  const booking = Object.freeze<Booking>({
    organizationId: requireIdentifier(snapshot.organizationId),
    bookingId: requireIdentifier(snapshot.bookingId),
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    scopeNodeId: requireIdentifier(snapshot.scopeNodeId),
    createdByPrincipalId: requireIdentifier(snapshot.createdByPrincipalId),
    occurrenceId: optionalIdentifier(snapshot.occurrenceId),
    bookingSeriesId,
    recurrenceId,
    startInstant,
    endInstant,
    timeZone: requireTimeZone(snapshot.timeZone),
    partySize: requirePositiveSafeInteger(snapshot.partySize, "Booking party size"),
    participantIds: distinctIdentifiers(
      snapshot.participantIds,
      "Booking participant identifiers",
    ),
    status: requireStatus(snapshot.status),
    policySnapshot,
    priceSnapshot: cloneJson(snapshot.priceSnapshot),
    unmetRequirements: distinctIdentifiers(
      snapshot.unmetRequirements,
      "Booking unmet requirements",
    ),
    holdExpiresInstant: nullableInstant(snapshot.holdExpiresInstant),
    cancelledInstant: nullableInstant(snapshot.cancelledInstant),
    cancelledByPrincipalId: optionalIdentifier(
      snapshot.cancelledByPrincipalId,
    ),
    cancellationReason: cancellationReason(snapshot.cancellationReason),
    completedInstant: nullableInstant(snapshot.completedInstant),
    completedByPrincipalId: optionalIdentifier(
      snapshot.completedByPrincipalId,
    ),
    externalIdentifiers: cloneJson(snapshot.externalIdentifiers),
    metadata: cloneJson(snapshot.metadata),
    createdInstant,
    updatedInstant,
    allocations: createInventoryAllocationInputs(
      snapshot.allocations as readonly InventoryAllocationInput[],
    ),
  });
  validateStatusFields(booking);
  if (
    booking.cancelledInstant !== null
    && new Date(booking.cancelledInstant).getTime()
      > new Date(booking.updatedInstant).getTime()
  ) {
    throw new TypeError(
      "Booking cancellation instant must not follow its update instant.",
    );
  }
  if (
    booking.completedInstant !== null
    && new Date(booking.completedInstant).getTime()
      > new Date(booking.updatedInstant).getTime()
  ) {
    throw new TypeError(
      "Booking completion instant must not follow its update instant.",
    );
  }
  createdBookings.add(booking);
  return booking;
}

export function requireCreatedBooking(value: Booking): Booking {
  if (
    typeof value !== "object"
    || value === null
    || !createdBookings.has(value)
  ) {
    throw new TypeError("Booking must be created by createBooking or startBooking.");
  }
  return value;
}

function evolveBookingInternal(
  bookingValue: Booking,
  changes: Readonly<Partial<Booking>>,
): Booking {
  const booking = requireCreatedBooking(bookingValue);
  const evolved = createBooking({ ...booking, ...changes });
  const preserved = Object.freeze<Booking>({
    ...evolved,
    allocations: Object.hasOwn(changes, "allocations")
      ? evolved.allocations
      : booking.allocations,
    externalIdentifiers: booking.externalIdentifiers,
    metadata: booking.metadata,
    participantIds: booking.participantIds,
    policySnapshot: booking.policySnapshot,
    priceSnapshot: booking.priceSnapshot,
  });
  createdBookings.add(preserved);
  return preserved;
}

export function evolveBookingRequirementsInternal(
  booking: Booking,
  status: "HOLD" | "PENDING" | "CONFIRMED",
  unmetRequirements: readonly string[],
  updatedInstant: UtcInstant,
): Booking {
  return evolveBookingInternal(booking, {
    status,
    unmetRequirements,
    updatedInstant,
  });
}

export function releaseBookingHoldInternal(
  booking: Booking,
  status: "PENDING" | "CONFIRMED",
  updatedInstant: UtcInstant,
): Booking {
  return evolveBookingInternal(booking, {
    status,
    holdExpiresInstant: null,
    updatedInstant,
  });
}

export function evolveBookingStatusInternal(
  booking: Booking,
  status: "REJECTED" | "EXPIRED" | "NO_SHOW",
  updatedInstant: UtcInstant,
): Booking {
  return evolveBookingInternal(booking, { status, updatedInstant });
}

export function cancelBookingInternal(
  booking: Booking,
  cancelledInstant: UtcInstant,
  cancelledByPrincipalId: string,
  reason: string | null,
): Booking {
  return evolveBookingInternal(booking, {
    status: "CANCELLED",
    cancelledInstant,
    cancelledByPrincipalId,
    cancellationReason: reason,
    updatedInstant: cancelledInstant,
  });
}

export function rescheduleBookingInternal(
  booking: Booking,
  startInstant: UtcInstant,
  endInstant: UtcInstant,
  timeZone: TimeZone,
  allocations: readonly InventoryAllocationInput[],
  updatedInstant: UtcInstant,
  occurrenceId: string | null = booking.occurrenceId,
): Booking {
  return evolveBookingInternal(booking, {
    occurrenceId,
    startInstant,
    endInstant,
    timeZone,
    allocations,
    updatedInstant,
  });
}

export function changeBookingPartySizeInternal(
  booking: Booking,
  partySize: number,
  allocations: readonly InventoryAllocationInput[],
  updatedInstant: UtcInstant,
): Booking {
  return evolveBookingInternal(booking, {
    partySize,
    allocations,
    updatedInstant,
  });
}

export function completeBookingInternal(
  booking: Booking,
  completedInstant: UtcInstant,
  completedByPrincipalId: string,
): Booking {
  return evolveBookingInternal(booking, {
    status: "COMPLETED",
    completedInstant,
    completedByPrincipalId,
    updatedInstant: completedInstant,
  });
}

export function bookingPolicyCutoffMinutes(
  booking: Booking,
  key: "cancellationCutoffMinutes" | "reschedulingCutoffMinutes",
): number | null {
  return booking.policySnapshot[key];
}

export function bookingPolicyRequirementId(
  booking: Booking,
  kind: Exclude<BookingRequirementKind, "ASSIGNMENT">,
): string | null | undefined {
  const key = kind === "APPROVAL"
    ? "approvalRequirementId"
    : "paymentRequirementId";
  return booking.policySnapshot[key];
}

export function bookingPaymentTiming(
  booking: Booking,
): BookingPaymentTiming | null {
  return booking.policySnapshot.paymentTiming;
}
