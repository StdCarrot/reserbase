import {
  bookingPaymentTiming,
  bookingPolicyCutoffMinutes,
  bookingPolicyRequirementId,
  cancelBookingInternal,
  changeBookingPartySizeInternal,
  completeBookingInternal,
  createBooking,
  evolveBookingRequirementsInternal,
  evolveBookingStatusInternal,
  releaseBookingHoldInternal,
  rescheduleBookingInternal,
  requireCreatedBooking,
  type Booking,
  type BookingStartInput,
} from "./booking.js";
import { StableError } from "../errors.js";
import {
  type BookingInventoryAction,
  type InventoryAllocationInput,
} from "../inventory/inventory.js";
import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import {
  requireTimeZone,
  requireUtcInstant,
  type TimeZone,
  type UtcInstant,
} from "../scheduling/local-date-time.js";
import { requireIdentifier } from "../tenancy/write-input.js";

declare const bookingTransitionBrand: unique symbol;

export interface BookingTransition {
  readonly [bookingTransitionBrand]: true;
  readonly booking: Booking;
  readonly inventoryAction: BookingInventoryAction;
}

export interface BookingApprovalInput {
  readonly approvedInstant: UtcInstant;
  readonly requirementId: string;
}

export interface BookingRequirementSatisfactionInput {
  readonly requirementId: string;
  readonly satisfiedInstant: UtcInstant;
}

export interface BookingCancellationInput {
  readonly cancelledByPrincipalId: string;
  readonly cancelledInstant: UtcInstant;
  readonly reason: string | null;
}

export interface BookingRescheduleInput {
  readonly occurrenceId?: string;
  readonly allocations: readonly InventoryAllocationInput[];
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly timeZone: TimeZone;
  readonly rescheduledInstant: UtcInstant;
}

export interface BookingPartySizeInput {
  readonly allocations: readonly InventoryAllocationInput[];
  readonly changedInstant: UtcInstant;
  readonly partySize: number;
}

export interface BookingCompletionInput {
  readonly completedByPrincipalId: string;
  readonly completedInstant: UtcInstant;
}

const createdBookingTransitions = new WeakSet<object>();

function action(
  kind: "RESERVE" | "RETAIN" | "RELEASE",
  booking: Booking,
): BookingInventoryAction {
  return Object.freeze({ kind, allocations: booking.allocations });
}

function transition(
  booking: Booking,
  inventoryAction: BookingInventoryAction,
): BookingTransition {
  const result = Object.freeze({
    booking,
    inventoryAction,
  }) as unknown as BookingTransition;
  createdBookingTransitions.add(result);
  return result;
}

export function requireCreatedBookingTransition(
  value: BookingTransition,
): BookingTransition {
  if (
    typeof value !== "object"
    || value === null
    || !createdBookingTransitions.has(value)
  ) {
    throw new TypeError(
      "Booking transition must be created by a lifecycle operation.",
    );
  }
  return value;
}

function requireTransitionInstant(
  booking: Booking,
  value: unknown,
  label: string,
): UtcInstant {
  const instant = requireUtcInstant(value);
  if (
    new Date(instant).getTime()
    < new Date(booking.updatedInstant).getTime()
  ) {
    throw new TypeError(`${label} must not precede the booking update instant.`);
  }
  return instant;
}

function requireActiveBooking(value: Booking): Booking {
  const booking = requireCreatedBooking(value);
  if (
    booking.status !== "HOLD"
    && booking.status !== "PENDING"
    && booking.status !== "CONFIRMED"
  ) {
    throw new TypeError("Terminal bookings cannot transition.");
  }
  return booking;
}

function requireStatus(
  value: Booking,
  statuses: readonly Booking["status"][],
  operation: string,
): Booking {
  const booking = requireCreatedBooking(value);
  if (!statuses.includes(booking.status)) {
    throw new TypeError(`${operation} is not allowed from ${booking.status}.`);
  }
  return booking;
}

function withoutRequirement(
  booking: Booking,
  requirementIdValue: unknown,
): readonly string[] {
  const requirementId = requireIdentifier(requirementIdValue);
  if (!booking.unmetRequirements.includes(requirementId)) {
    throw new TypeError("Booking requirement is not unmet.");
  }
  return Object.freeze(booking.unmetRequirements.filter(
    (candidate) => candidate !== requirementId,
  ));
}

function advanceRequirement(
  booking: Booking,
  requirementId: unknown,
  instant: UtcInstant,
): BookingTransition {
  const unmetRequirements = withoutRequirement(booking, requirementId);
  const next = evolveBookingRequirementsInternal(
    booking,
    booking.status === "HOLD"
      ? "HOLD"
      : unmetRequirements.length === 0 ? "CONFIRMED" : "PENDING",
    unmetRequirements,
    instant,
  );
  return transition(next, action("RETAIN", next));
}

function requireUnexpiredHoldAt(
  booking: Booking,
  operationInstant: UtcInstant,
): void {
  if (
    booking.status === "HOLD"
    && new Date(operationInstant).getTime()
      >= new Date(booking.holdExpiresInstant as UtcInstant).getTime()
  ) {
    throw new TypeError("Booking hold has expired.");
  }
}

function requireWithinCutoff(
  booking: Booking,
  operationInstant: UtcInstant,
  key: "cancellationCutoffMinutes" | "reschedulingCutoffMinutes",
): void {
  const cutoffMinutes = bookingPolicyCutoffMinutes(booking, key);
  if (cutoffMinutes === null) {
    return;
  }
  const remainingMilliseconds = new Date(booking.startInstant).getTime()
    - new Date(operationInstant).getTime();
  if (remainingMilliseconds < cutoffMinutes * 60_000) {
    throw new TypeError(`Booking ${key} has passed.`);
  }
}

export function startBooking(input: BookingStartInput): BookingTransition {
  const snapshot = snapshotPlainRecord(input, "Booking start input");
  if (Object.hasOwn(snapshot, "status")) {
    throw new TypeError("Booking start input must not choose a status.");
  }
  const unmetRequirements = snapshotPlainArray(
    snapshot.unmetRequirements,
    "Booking unmet requirements",
    256,
  );
  const status = snapshot.holdExpiresInstant !== null
    ? "HOLD"
    : unmetRequirements.length > 0 ? "PENDING" : "CONFIRMED";
  const booking = createBooking({
    ...snapshot,
    status,
    cancelledInstant: null,
    cancelledByPrincipalId: null,
    cancellationReason: null,
    completedInstant: null,
    completedByPrincipalId: null,
    updatedInstant: snapshot.createdInstant,
  } as unknown as Booking);
  const configuredRequirementIds = [
    booking.policySnapshot.approvalRequirementId,
    booking.policySnapshot.paymentRequirementId,
    ...booking.policySnapshot.assignmentRequirementIds,
  ].filter((identifier): identifier is string => identifier !== null);
  if (
    configuredRequirementIds.length !== booking.unmetRequirements.length
    || configuredRequirementIds.some(
      (identifier) => !booking.unmetRequirements.includes(identifier),
    )
  ) {
    throw new TypeError(
      "Booking start requirements must exactly match lifecycle policy.",
    );
  }
  if (
    new Date(booking.startInstant).getTime()
    < new Date(booking.createdInstant).getTime()
  ) {
    throw new TypeError(
      "Booking start instant must not precede its creation instant.",
    );
  }
  return transition(booking, action("RESERVE", booking));
}

export function releaseBookingHold(
  bookingValue: Booking,
  releasedInstantValue: UtcInstant,
): BookingTransition {
  const booking = requireStatus(bookingValue, ["HOLD"], "Hold release");
  const releasedInstant = requireTransitionInstant(
    booking,
    releasedInstantValue,
    "Hold release instant",
  );
  if (
    new Date(releasedInstant).getTime()
    >= new Date(booking.holdExpiresInstant as UtcInstant).getTime()
  ) {
    throw new TypeError("An expired booking hold cannot be released.");
  }
  const next = releaseBookingHoldInternal(
    booking,
    booking.unmetRequirements.length === 0 ? "CONFIRMED" : "PENDING",
    releasedInstant,
  );
  return transition(next, action("RETAIN", next));
}

export function bookingHoldConfirmationConflict(): StableError {
  return new StableError("BOOKING_HOLD_CONFIRMATION_CONFLICT", "The booking hold cannot be confirmed.");
}

export function confirmBookingHold(bookingValue: Booking, confirmedInstantValue: UtcInstant): BookingTransition {
  const booking = requireCreatedBooking(bookingValue);
  const confirmedInstant = requireTransitionInstant(booking, confirmedInstantValue, "Hold confirmation instant");
  if (booking.status !== "HOLD" || booking.holdExpiresInstant === null
    || confirmedInstant >= booking.holdExpiresInstant || booking.unmetRequirements.length > 0) {
    throw bookingHoldConfirmationConflict();
  }
  return releaseBookingHold(booking, confirmedInstant);
}

export function approveBooking(
  bookingValue: Booking,
  input: BookingApprovalInput,
): BookingTransition {
  const booking = requireStatus(
    bookingValue,
    ["HOLD", "PENDING"],
    "Approval",
  );
  const snapshot = snapshotPlainRecord(input, "Booking approval input");
  const approvedInstant = requireTransitionInstant(
    booking,
    snapshot.approvedInstant,
    "Approval instant",
  );
  requireUnexpiredHoldAt(booking, approvedInstant);
  const requirementId = requireIdentifier(snapshot.requirementId);
  const approvalRequirementId = bookingPolicyRequirementId(
    booking,
    "APPROVAL",
  );
  if (
    approvalRequirementId !== undefined
    && approvalRequirementId !== requirementId
  ) {
    throw new TypeError("Booking approval requirement does not match policy.");
  }
  const paymentRequirementId = bookingPolicyRequirementId(booking, "PAYMENT");
  if (
    bookingPaymentTiming(booking) === "BEFORE_APPROVAL"
    && paymentRequirementId !== null
    && paymentRequirementId !== undefined
    && booking.unmetRequirements.includes(paymentRequirementId)
  ) {
    throw new TypeError("Booking payment is required before approval.");
  }
  return advanceRequirement(booking, requirementId, approvedInstant);
}

export function satisfyBookingRequirement(
  bookingValue: Booking,
  input: BookingRequirementSatisfactionInput,
): BookingTransition {
  const booking = requireStatus(
    bookingValue,
    ["HOLD", "PENDING"],
    "Requirement satisfaction",
  );
  const snapshot = snapshotPlainRecord(
    input,
    "Booking requirement satisfaction input",
  );
  const satisfiedInstant = requireTransitionInstant(
    booking,
    snapshot.satisfiedInstant,
    "Requirement satisfaction instant",
  );
  requireUnexpiredHoldAt(booking, satisfiedInstant);
  const requirementId = requireIdentifier(snapshot.requirementId);
  const approvalRequirementId = bookingPolicyRequirementId(
    booking,
    "APPROVAL",
  );
  if (approvalRequirementId === requirementId) {
    throw new TypeError("Approval requirements must use approveBooking.");
  }
  const paymentRequirementId = bookingPolicyRequirementId(booking, "PAYMENT");
  if (
    paymentRequirementId === requirementId
    && bookingPaymentTiming(booking) === "AFTER_APPROVAL"
    && approvalRequirementId !== null
    && approvalRequirementId !== undefined
    && booking.unmetRequirements.includes(approvalRequirementId)
  ) {
    throw new TypeError("Booking approval is required before payment.");
  }
  return advanceRequirement(
    booking,
    requirementId,
    satisfiedInstant,
  );
}

export function rejectBooking(
  bookingValue: Booking,
  rejectedInstantValue: UtcInstant,
): BookingTransition {
  const booking = requireStatus(
    bookingValue,
    ["HOLD", "PENDING"],
    "Rejection",
  );
  const rejectedInstant = requireTransitionInstant(
    booking,
    rejectedInstantValue,
    "Rejection instant",
  );
  requireUnexpiredHoldAt(booking, rejectedInstant);
  const next = evolveBookingStatusInternal(
    booking,
    "REJECTED",
    rejectedInstant,
  );
  return transition(next, action("RELEASE", next));
}

export function expireBookingHold(
  bookingValue: Booking,
  currentInstantValue: UtcInstant,
): BookingTransition {
  const booking = requireStatus(bookingValue, ["HOLD"], "Hold expiration");
  const currentInstant = requireTransitionInstant(
    booking,
    currentInstantValue,
    "Hold expiration check instant",
  );
  if (
    new Date(currentInstant).getTime()
    < new Date(booking.holdExpiresInstant as UtcInstant).getTime()
  ) {
    throw new TypeError("Booking hold has not expired.");
  }
  const next = evolveBookingStatusInternal(
    booking,
    "EXPIRED",
    currentInstant,
  );
  return transition(next, action("RELEASE", next));
}

export function cancelBooking(
  bookingValue: Booking,
  input: BookingCancellationInput,
): BookingTransition {
  const booking = requireActiveBooking(bookingValue);
  const snapshot = snapshotPlainRecord(input, "Booking cancellation input");
  const cancelledInstant = requireTransitionInstant(
    booking,
    snapshot.cancelledInstant,
    "Cancellation instant",
  );
  requireUnexpiredHoldAt(booking, cancelledInstant);
  requireWithinCutoff(
    booking,
    cancelledInstant,
    "cancellationCutoffMinutes",
  );
  const reason = snapshot.reason;
  if (
    reason !== null
    && (typeof reason !== "string" || reason.length > 1_000)
  ) {
    throw new TypeError(
      "Booking cancellation reason must be null or at most 1000 characters.",
    );
  }
  const next = cancelBookingInternal(
    booking,
    cancelledInstant,
    requireIdentifier(snapshot.cancelledByPrincipalId),
    reason as string | null,
  );
  return transition(next, action("RELEASE", next));
}

export function withdrawBookingHold(
  bookingValue: Booking,
  principalId: string,
  withdrawnInstant: UtcInstant,
): BookingTransition {
  const booking = requireStatus(bookingValue, ["HOLD"], "Hold withdrawal");
  const instant = requireTransitionInstant(booking, withdrawnInstant, "Withdrawal instant");
  requireUnexpiredHoldAt(booking, instant);
  const next = cancelBookingInternal(booking, instant, requireIdentifier(principalId), "Waitlist offer withdrawn.");
  return transition(next, action("RELEASE", next));
}

export function rescheduleBooking(
  bookingValue: Booking,
  input: BookingRescheduleInput,
): BookingTransition {
  const booking = requireActiveBooking(bookingValue);
  const snapshot = snapshotPlainRecord(input, "Booking reschedule input");
  const rescheduledInstant = requireTransitionInstant(
    booking,
    snapshot.rescheduledInstant,
    "Reschedule instant",
  );
  requireUnexpiredHoldAt(booking, rescheduledInstant);
  requireWithinCutoff(
    booking,
    rescheduledInstant,
    "reschedulingCutoffMinutes",
  );
  const replacementStartInstant = requireUtcInstant(snapshot.startInstant);
  if (
    new Date(replacementStartInstant).getTime()
    < new Date(rescheduledInstant).getTime()
  ) {
    throw new TypeError(
      "Replacement start instant must not precede the reschedule instant.",
    );
  }
  const occurrenceId = snapshot.occurrenceId === undefined
    ? booking.occurrenceId
    : requireIdentifier(snapshot.occurrenceId);
  if (
    occurrenceId !== booking.occurrenceId
    && (booking.occurrenceId === null || booking.bookingSeriesId !== null)
  ) {
    throw new TypeError("The booking cannot be moved to a different occurrence.");
  }
  const next = rescheduleBookingInternal(
    booking,
    replacementStartInstant,
    requireUtcInstant(snapshot.endInstant),
    requireTimeZone(snapshot.timeZone),
    snapshot.allocations as readonly InventoryAllocationInput[],
    rescheduledInstant,
    occurrenceId,
  );
  const inventoryAction = Object.freeze<BookingInventoryAction>({
    kind: "REPLACE",
    previousAllocations: booking.allocations,
    replacementAllocations: next.allocations,
  });
  return transition(next, inventoryAction);
}

export function changeBookingPartySize(
  bookingValue: Booking,
  input: BookingPartySizeInput,
): BookingTransition {
  const booking = requireActiveBooking(bookingValue);
  const snapshot = snapshotPlainRecord(input, "Booking party-size input");
  const changedInstant = requireTransitionInstant(
    booking,
    snapshot.changedInstant,
    "Party-size change instant",
  );
  requireUnexpiredHoldAt(booking, changedInstant);
  if (
    new Date(changedInstant).getTime()
    > new Date(booking.startInstant).getTime()
  ) {
    throw new TypeError("Booking party size cannot change after booking start.");
  }
  const next = changeBookingPartySizeInternal(
    booking,
    snapshot.partySize as number,
    snapshot.allocations as readonly InventoryAllocationInput[],
    changedInstant,
  );
  if (next.partySize === booking.partySize) {
    throw new TypeError("Booking party size must change.");
  }
  return transition(next, Object.freeze({
    kind: "REPLACE",
    previousAllocations: booking.allocations,
    replacementAllocations: next.allocations,
  }));
}

function requireBookingEnded(
  booking: Booking,
  currentInstant: UtcInstant,
): void {
  if (
    new Date(currentInstant).getTime()
    < new Date(booking.endInstant).getTime()
  ) {
    throw new TypeError("Booking has not ended.");
  }
}

export function completeBooking(
  bookingValue: Booking,
  input: BookingCompletionInput,
): BookingTransition {
  const booking = requireStatus(bookingValue, ["CONFIRMED"], "Completion");
  const snapshot = snapshotPlainRecord(input, "Booking completion input");
  const completedInstant = requireTransitionInstant(
    booking,
    snapshot.completedInstant,
    "Completion instant",
  );
  requireBookingEnded(booking, completedInstant);
  const next = completeBookingInternal(
    booking,
    completedInstant,
    requireIdentifier(snapshot.completedByPrincipalId),
  );
  return transition(next, action("RELEASE", next));
}

export function markBookingNoShow(
  bookingValue: Booking,
  currentInstantValue: UtcInstant,
): BookingTransition {
  const booking = requireStatus(bookingValue, ["CONFIRMED"], "No-show");
  const currentInstant = requireTransitionInstant(
    booking,
    currentInstantValue,
    "No-show instant",
  );
  requireBookingEnded(booking, currentInstant);
  const next = evolveBookingStatusInternal(
    booking,
    "NO_SHOW",
    currentInstant,
  );
  return transition(next, action("RELEASE", next));
}
