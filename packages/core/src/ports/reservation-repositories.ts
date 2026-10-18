import type { Booking, BookingStartInput } from "../booking/booking.js";
import type { BookingSeriesPlan } from "../booking/booking-series.js";
import type { BookingTransition } from "../booking/booking-lifecycle.js";
import {
  createInventoryAllocationInputs,
  type InventoryAllocationInput,
  type OnDemandReservationInput,
  type ReservedOnDemandBooking,
} from "../inventory/inventory.js";
import type {
  OccurrenceReleaseInput,
  OccurrenceReservationInput,
  ReleasedOccurrenceBooking,
  ReservedOccurrenceBooking,
} from "../inventory/occurrence.js";
import type {
  OfferingAssignmentPolicy,
  OfferingResourceRequirements,
  ResourceRequirement,
} from "../inventory/resource-requirement.js";
import { snapshotPlainRecord } from "../internal/plain-data.js";
import {
  requireTimeZone,
  requireUtcInstant,
  type TimeZone,
  type UtcInstant,
} from "../scheduling/local-date-time.js";
import type { Schedule } from "../scheduling/schedule.js";
import { requireIdentifier } from "../tenancy/write-input.js";
import {
  requireCreatedWaitlistEntry,
  requireCreatedWaitlistTarget,
  type WaitlistEntry,
  type WaitlistPromotionClaimResult,
  type WaitlistTarget,
} from "../waitlist/waitlist.js";
import type { TrustedOrganizationContext } from "./organization-context.js";

export type ScheduleOwnerKind = "RESOURCE" | "OFFERING";

export interface ScheduleOwnerReference {
  readonly kind: ScheduleOwnerKind;
  readonly ownerId: string;
}

const createdScheduleOwnerReferences = new WeakSet<object>();

export function createScheduleOwnerReference(
  value: ScheduleOwnerReference,
): ScheduleOwnerReference {
  const snapshot = snapshotPlainRecord(value, "Schedule owner reference");
  if (snapshot.kind !== "RESOURCE" && snapshot.kind !== "OFFERING") {
    throw new TypeError("Schedule owner kind must be RESOURCE or OFFERING.");
  }
  const owner = Object.freeze({
    kind: snapshot.kind,
    ownerId: requireIdentifier(snapshot.ownerId),
  });
  createdScheduleOwnerReferences.add(owner);
  return owner;
}

export function requireCreatedScheduleOwnerReference(
  value: ScheduleOwnerReference,
): ScheduleOwnerReference {
  if (
    typeof value !== "object"
    || value === null
    || !createdScheduleOwnerReferences.has(value)
  ) {
    throw new TypeError(
      "Schedule owner reference must be created by createScheduleOwnerReference.",
    );
  }
  return value;
}

export interface ScheduleRepository {
  find(
    context: TrustedOrganizationContext,
    owner: ScheduleOwnerReference,
  ): Promise<Schedule | null>;
  replace(
    context: TrustedOrganizationContext,
    owner: ScheduleOwnerReference,
    schedule: Schedule,
  ): Promise<Schedule>;
}

export interface OnDemandInventoryRepository {
  reserve(
    context: TrustedOrganizationContext,
    input: OnDemandReservationInput,
  ): Promise<ReservedOnDemandBooking>;
}

export interface BookingTransitionRepository {
  findById(
    context: TrustedOrganizationContext,
    bookingId: string,
  ): Promise<Booking | null>;
  apply(
    context: TrustedOrganizationContext,
    transition: BookingTransition,
  ): Promise<Booking>;
}

export interface BookingSeriesPersistenceResult {
  readonly bookingSeriesId: string;
  readonly bookingIds: readonly string[];
  readonly recurrenceIds: readonly string[];
}

export interface BookingSeriesCreatePersistenceInput {
  readonly series: BookingSeriesPlan;
  readonly bookings: readonly BookingStartInput[];
}

export interface BookingSeriesReplacementInput {
  readonly bookingId: string;
  readonly occurrenceId: string | null;
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly timeZone: TimeZone;
  readonly allocations: readonly InventoryAllocationInput[];
}

const createdBookingSeriesReplacementInputs = new WeakSet<object>();

export function createBookingSeriesReplacementInput(
  value: BookingSeriesReplacementInput,
): BookingSeriesReplacementInput {
  const snapshot = snapshotPlainRecord(
    value,
    "Booking series replacement input",
  );
  const startInstant = requireUtcInstant(snapshot.startInstant);
  const endInstant = requireUtcInstant(snapshot.endInstant);
  if (startInstant >= endInstant) {
    throw new TypeError("Booking series replacement range must be ordered.");
  }
  const replacement = Object.freeze<BookingSeriesReplacementInput>({
    bookingId: requireIdentifier(snapshot.bookingId),
    occurrenceId: snapshot.occurrenceId === null
      ? null
      : requireIdentifier(snapshot.occurrenceId),
    startInstant,
    endInstant,
    timeZone: requireTimeZone(snapshot.timeZone),
    allocations: createInventoryAllocationInputs(
      snapshot.allocations as readonly InventoryAllocationInput[],
    ),
  });
  createdBookingSeriesReplacementInputs.add(replacement);
  return replacement;
}

export function requireCreatedBookingSeriesReplacementInput(
  value: BookingSeriesReplacementInput,
): BookingSeriesReplacementInput {
  if (
    typeof value !== "object"
    || value === null
    || !createdBookingSeriesReplacementInputs.has(value)
  ) {
    throw new TypeError(
      "Booking series replacement input must be created by its factory.",
    );
  }
  return value;
}

export interface BookingSeriesOccurrenceOverridePersistenceInput {
  readonly bookingSeriesId: string;
  readonly changedInstant: string;
  readonly overrideId: string;
  readonly recurrenceId: string;
  readonly replacement: BookingSeriesReplacementInput | null;
}

export interface BookingSeriesForwardSplitPersistenceInput {
  readonly bookingSeriesId: string;
  readonly newBookingSeriesId: string;
  readonly overrideId: string;
  readonly recurrenceId: string;
}

export interface BookingSeriesWholeEditPersistenceInput {
  readonly bookingSeriesId: string;
  readonly changedInstant: string;
  readonly durationMinutes: number;
  readonly replacements: readonly BookingSeriesReplacementInput[];
}

export interface BookingSeriesRepository {
  create(
    context: TrustedOrganizationContext,
    input: BookingSeriesCreatePersistenceInput,
  ): Promise<BookingSeriesPersistenceResult>;
  recordOccurrenceOverride(
    context: TrustedOrganizationContext,
    input: BookingSeriesOccurrenceOverridePersistenceInput,
  ): Promise<BookingSeriesPersistenceResult>;
  splitForward(
    context: TrustedOrganizationContext,
    input: BookingSeriesForwardSplitPersistenceInput,
  ): Promise<BookingSeriesPersistenceResult>;
  editWhole(
    context: TrustedOrganizationContext,
    input: BookingSeriesWholeEditPersistenceInput,
  ): Promise<BookingSeriesPersistenceResult>;
}

export interface OccurrenceInventoryRepository {
  reserve(
    context: TrustedOrganizationContext,
    input: OccurrenceReservationInput,
  ): Promise<ReservedOccurrenceBooking>;
  release(
    context: TrustedOrganizationContext,
    input: OccurrenceReleaseInput,
  ): Promise<ReleasedOccurrenceBooking>;
}

export interface ResourceRequirementRepository {
  findByOffering(
    context: TrustedOrganizationContext,
    serviceOfferingId: string,
  ): Promise<OfferingResourceRequirements | null>;
  replace(
    context: TrustedOrganizationContext,
    assignmentPolicy: OfferingAssignmentPolicy,
    requirements: readonly ResourceRequirement[],
  ): Promise<OfferingResourceRequirements>;
}

export interface WaitlistPromotionClaimInput {
  readonly target: WaitlistTarget;
  readonly availableQuantity: number;
  readonly claimId: string;
}

export interface WaitlistPromotionClaimByIdInput
  extends WaitlistPromotionClaimInput {
  readonly waitlistEntryId: string;
}

const createdWaitlistPromotionClaimInputs = new WeakSet<object>();
const createdWaitlistPromotionClaimByIdInputs = new WeakSet<object>();
const createdWaitlistLeaveCompareAndSetInputs = new WeakSet<object>();
const createdWaitlistPromotionCompleteInputs = new WeakSet<object>();
const createdWaitlistPromotionExpireInputs = new WeakSet<object>();

export interface WaitlistLeaveCompareAndSetInput {
  readonly expectedState: "WAITING" | "OFFERED";
  readonly expectedUpdatedAt: UtcInstant;
  readonly removedEntry: WaitlistEntry;
}

export interface WaitlistPromotionCompleteInput {
  readonly expectedClaimId: string;
  readonly completedEntry: WaitlistEntry;
}

export interface WaitlistPromotionExpireInput {
  readonly expectedOfferExpiresAt: UtcInstant;
  readonly expiredEntry: WaitlistEntry;
}

export function createWaitlistPromotionExpireInput(
  value: WaitlistPromotionExpireInput,
): WaitlistPromotionExpireInput {
  const snapshot = snapshotPlainRecord(
    value,
    "Waitlist promotion expire input",
  );
  if (
    Object.keys(snapshot).length !== 2
    || !Object.hasOwn(snapshot, "expectedOfferExpiresAt")
    || !Object.hasOwn(snapshot, "expiredEntry")
  ) {
    throw new TypeError("Waitlist promotion expire input has invalid fields.");
  }
  const expiredEntry = requireCreatedWaitlistEntry(
    snapshot.expiredEntry as WaitlistEntry,
  );
  if (expiredEntry.state !== "EXPIRED") {
    throw new TypeError("Waitlist promotion expiration state is invalid.");
  }
  const input = Object.freeze({
    expectedOfferExpiresAt: requireUtcInstant(snapshot.expectedOfferExpiresAt),
    expiredEntry,
  });
  createdWaitlistPromotionExpireInputs.add(input);
  return input;
}

export function requireCreatedWaitlistPromotionExpireInput(
  value: WaitlistPromotionExpireInput,
): WaitlistPromotionExpireInput {
  if (
    typeof value !== "object"
    || value === null
    || !createdWaitlistPromotionExpireInputs.has(value)
  ) {
    throw new TypeError(
      "Waitlist promotion expire input must be created by its factory.",
    );
  }
  return value;
}

export function createWaitlistPromotionCompleteInput(
  value: WaitlistPromotionCompleteInput,
): WaitlistPromotionCompleteInput {
  const snapshot = snapshotPlainRecord(
    value,
    "Waitlist promotion complete input",
  );
  if (
    Object.keys(snapshot).length !== 2
    || !Object.hasOwn(snapshot, "expectedClaimId")
    || !Object.hasOwn(snapshot, "completedEntry")
  ) {
    throw new TypeError("Waitlist promotion complete input has invalid fields.");
  }
  const completedEntry = requireCreatedWaitlistEntry(
    snapshot.completedEntry as WaitlistEntry,
  );
  if (
    completedEntry.state !== "OFFERED"
    && completedEntry.state !== "PROMOTED"
  ) {
    throw new TypeError("Waitlist promotion completion state is invalid.");
  }
  const input = Object.freeze({
    expectedClaimId: requireIdentifier(snapshot.expectedClaimId),
    completedEntry,
  });
  createdWaitlistPromotionCompleteInputs.add(input);
  return input;
}

export function requireCreatedWaitlistPromotionCompleteInput(
  value: WaitlistPromotionCompleteInput,
): WaitlistPromotionCompleteInput {
  if (
    typeof value !== "object"
    || value === null
    || !createdWaitlistPromotionCompleteInputs.has(value)
  ) {
    throw new TypeError(
      "Waitlist promotion complete input must be created by its factory.",
    );
  }
  return value;
}

export function createWaitlistLeaveCompareAndSetInput(
  value: WaitlistLeaveCompareAndSetInput,
): WaitlistLeaveCompareAndSetInput {
  const snapshot = snapshotPlainRecord(
    value,
    "Waitlist leave compare-and-set input",
  );
  const keys = Object.keys(snapshot);
  if (
    keys.length !== 3
    || !Object.hasOwn(snapshot, "expectedState")
    || !Object.hasOwn(snapshot, "expectedUpdatedAt")
    || !Object.hasOwn(snapshot, "removedEntry")
  ) {
    throw new TypeError(
      "Waitlist leave compare-and-set input has invalid fields.",
    );
  }
  if (snapshot.expectedState !== "WAITING" && snapshot.expectedState !== "OFFERED") {
    throw new TypeError("Waitlist leave compare-and-set state is invalid.");
  }
  const expectedUpdatedAt = requireUtcInstant(snapshot.expectedUpdatedAt);
  const removedEntry = requireCreatedWaitlistEntry(
    snapshot.removedEntry as WaitlistEntry,
  );
  if (removedEntry.state !== "REMOVED") {
    throw new TypeError(
      "Waitlist leave compare-and-set entry must be removed.",
    );
  }
  if (removedEntry.updatedAt < expectedUpdatedAt) {
    throw new TypeError(
      "Waitlist leave compare-and-set timestamps are invalid.",
    );
  }
  const input = Object.freeze<WaitlistLeaveCompareAndSetInput>({
    expectedState: snapshot.expectedState,
    expectedUpdatedAt,
    removedEntry,
  });
  createdWaitlistLeaveCompareAndSetInputs.add(input);
  return input;
}

export function requireCreatedWaitlistLeaveCompareAndSetInput(
  value: WaitlistLeaveCompareAndSetInput,
): WaitlistLeaveCompareAndSetInput {
  if (
    typeof value !== "object"
    || value === null
    || !createdWaitlistLeaveCompareAndSetInputs.has(value)
  ) {
    throw new TypeError(
      "Waitlist leave compare-and-set input must be created by its factory.",
    );
  }
  return value;
}

function waitlistPromotionClaimFields(value: unknown) {
  const snapshot = snapshotPlainRecord(value, "Waitlist promotion claim input");
  if (
    !Number.isSafeInteger(snapshot.availableQuantity)
    || (snapshot.availableQuantity as number) < 1
  ) {
    throw new TypeError(
      "Available waitlist quantity must be a positive safe integer.",
    );
  }
  return Object.freeze({
    target: requireCreatedWaitlistTarget(snapshot.target as WaitlistTarget),
    availableQuantity: snapshot.availableQuantity as number,
    claimId: requireIdentifier(snapshot.claimId),
  });
}

export function createWaitlistPromotionClaimInput(
  value: WaitlistPromotionClaimInput,
): WaitlistPromotionClaimInput {
  const input = Object.freeze<WaitlistPromotionClaimInput>({
    ...waitlistPromotionClaimFields(value),
  });
  createdWaitlistPromotionClaimInputs.add(input);
  return input;
}

export function requireCreatedWaitlistPromotionClaimInput(
  value: WaitlistPromotionClaimInput,
): WaitlistPromotionClaimInput {
  if (
    typeof value !== "object"
    || value === null
    || !createdWaitlistPromotionClaimInputs.has(value)
  ) {
    throw new TypeError(
      "Waitlist promotion claim input must be created by its factory.",
    );
  }
  return value;
}

export function createWaitlistPromotionClaimByIdInput(
  value: WaitlistPromotionClaimByIdInput,
): WaitlistPromotionClaimByIdInput {
  const snapshot = snapshotPlainRecord(
    value,
    "Waitlist promotion claim-by-id input",
  );
  const input = Object.freeze<WaitlistPromotionClaimByIdInput>({
    ...waitlistPromotionClaimFields(snapshot),
    waitlistEntryId: requireIdentifier(snapshot.waitlistEntryId),
  });
  createdWaitlistPromotionClaimByIdInputs.add(input);
  return input;
}

export function requireCreatedWaitlistPromotionClaimByIdInput(
  value: WaitlistPromotionClaimByIdInput,
): WaitlistPromotionClaimByIdInput {
  if (
    typeof value !== "object"
    || value === null
    || !createdWaitlistPromotionClaimByIdInputs.has(value)
  ) {
    throw new TypeError(
      "Waitlist promotion claim-by-id input must be created by its factory.",
    );
  }
  return value;
}

export interface WaitlistRepository {
  insert(
    context: TrustedOrganizationContext,
    entry: WaitlistEntry,
  ): Promise<WaitlistEntry>;
  findById(
    context: TrustedOrganizationContext,
    waitlistEntryId: string,
  ): Promise<WaitlistEntry | null>;
  claimNext(
    context: TrustedOrganizationContext,
    input: WaitlistPromotionClaimInput,
  ): Promise<WaitlistPromotionClaimResult | null>;
  claimById(
    context: TrustedOrganizationContext,
    input: WaitlistPromotionClaimByIdInput,
  ): Promise<WaitlistPromotionClaimResult | null>;
  completePromotion(
    context: TrustedOrganizationContext,
    input: WaitlistPromotionCompleteInput,
  ): Promise<WaitlistEntry | null>;
  expirePromotion(
    context: TrustedOrganizationContext,
    input: WaitlistPromotionExpireInput,
  ): Promise<WaitlistEntry | null>;
  compareAndSetRemoved(
    context: TrustedOrganizationContext,
    input: WaitlistLeaveCompareAndSetInput,
  ): Promise<WaitlistEntry | null>;
}
