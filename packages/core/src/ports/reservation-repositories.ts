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
