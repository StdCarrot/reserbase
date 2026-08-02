import type { OnDemandReservationInput, ReservedOnDemandBooking } from "../inventory/inventory.js";
import type { Booking } from "../booking/booking.js";
import type { BookingTransition } from "../booking/booking-lifecycle.js";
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
