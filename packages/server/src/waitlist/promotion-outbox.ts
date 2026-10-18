import { createHash } from "node:crypto";

import {
  createFixedOccurrenceWaitlistTarget,
  createOnDemandWaitlistTarget,
  requireCreatedWaitlistTarget,
  requireIdentifier,
  type Booking,
  type JsonCompatibleValue,
  type WaitlistTarget,
} from "@reserbase/core";
import {
  createTypeOrmOutboxRepository,
} from "@reserbase/typeorm";
import type { DataSource, EntityManager } from "typeorm";

export const WAITLIST_PROMOTION_JOB_ID =
  "delivery.waitlist-promotion" as const;
export const WAITLIST_PROMOTION_REQUESTED_EVENT_TYPE =
  "waitlist.promotion.requested" as const;

function eventId(sourceEventId: string) {
  return createHash("sha256")
    .update(WAITLIST_PROMOTION_REQUESTED_EVENT_TYPE)
    .update("\0")
    .update(sourceEventId)
    .digest("hex");
}

function preferences(booking: Booking) {
  const distinct = new Map<string, Readonly<{
    targetKind: "RESOURCE" | "RESOURCE_POOL";
    targetId: string;
  }>>();
  for (const allocation of booking.allocations) {
    const key = `${allocation.targetKind}\0${allocation.targetId}`;
    distinct.set(key, Object.freeze({
      targetKind: allocation.targetKind,
      targetId: allocation.targetId,
    }));
  }
  return Object.freeze([...distinct.values()].sort((left, right) => (
    left.targetKind.localeCompare(right.targetKind)
    || left.targetId.localeCompare(right.targetId)
  )));
}

async function targetFor(
  manager: EntityManager,
  booking: Booking,
): Promise<WaitlistTarget | null> {
  if (booking.occurrenceId !== null) {
    const occurrence = await manager.getRepository("ReserbaseOccurrence")
      .findOneBy({
        organizationId: booking.organizationId,
        occurrenceId: booking.occurrenceId,
      }) as Readonly<{ capacityState: "FINITE" | "UNLIMITED" }> | null;
    if (occurrence === null || occurrence.capacityState !== "FINITE") {
      return null;
    }
    return createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: booking.serviceOfferingId,
      scopeNodeId: booking.scopeNodeId,
      occurrenceId: booking.occurrenceId,
      bookingSeriesId: booking.bookingSeriesId,
      recurrenceId: booking.recurrenceId,
      capacityState: "FINITE",
    });
  }
  const resourcePreferences = preferences(booking);
  if (resourcePreferences.length === 0) return null;
  return createOnDemandWaitlistTarget({
    kind: "ON_DEMAND",
    serviceOfferingId: booking.serviceOfferingId,
    scopeNodeId: booking.scopeNodeId,
    startInstant: booking.startInstant,
    endInstant: booking.endInstant,
    timeZone: booking.timeZone,
    resourcePreferences,
  });
}

function targetPayload(target: WaitlistTarget): JsonCompatibleValue {
  return target.kind === "FIXED_OCCURRENCE"
    ? {
        kind: target.kind,
        serviceOfferingId: target.serviceOfferingId,
        scopeNodeId: target.scopeNodeId,
        occurrenceId: target.occurrenceId,
        bookingSeriesId: target.bookingSeriesId,
        recurrenceId: target.recurrenceId,
        capacityState: target.capacityState,
      }
    : {
        kind: target.kind,
        serviceOfferingId: target.serviceOfferingId,
        scopeNodeId: target.scopeNodeId,
        startInstant: target.startInstant,
        endInstant: target.endInstant,
        timeZone: target.timeZone,
        resourcePreferences: target.resourcePreferences.map((preference) => ({
          targetKind: preference.targetKind,
          targetId: preference.targetId,
        })),
      };
}

export async function appendWaitlistPromotionRequest(
  dataSource: DataSource,
  manager: EntityManager,
  input: Readonly<{
    booking: Booking;
    releasedQuantity: number;
    sourceEventId: string;
  }>,
) {
  if (!Number.isSafeInteger(input.releasedQuantity) || input.releasedQuantity < 1) {
    return null;
  }
  const target = await targetFor(manager, input.booking);
  if (target === null) return null;
  return appendWaitlistPromotionTargetRequest(dataSource, manager, {
    aggregateId: input.booking.bookingId,
    organizationId: input.booking.organizationId,
    releasedQuantity: input.releasedQuantity,
    sourceEventId: input.sourceEventId,
    target,
  });
}

export function appendWaitlistPromotionTargetRequest(
  dataSource: DataSource,
  manager: EntityManager,
  input: Readonly<{
    aggregateId: string;
    organizationId: string;
    releasedQuantity: number;
    sourceEventId: string;
    target: WaitlistTarget;
  }>,
) {
  if (!Number.isSafeInteger(input.releasedQuantity) || input.releasedQuantity < 1) {
    throw new TypeError("Released waitlist promotion quantity is invalid.");
  }
  const sourceEventId = requireIdentifier(input.sourceEventId);
  const target = requireCreatedWaitlistTarget(input.target);
  return createTypeOrmOutboxRepository(dataSource, manager).append({
    schemaVersion: 1,
    eventId: eventId(sourceEventId),
    eventType: WAITLIST_PROMOTION_REQUESTED_EVENT_TYPE,
    scope: {
      kind: "ORGANIZATION",
      organizationId: input.organizationId,
    },
    aggregate: { type: "booking", id: input.aggregateId },
    payload: {
      releasedQuantity: input.releasedQuantity,
      sourceEventId,
      target: targetPayload(target),
    },
    jobId: WAITLIST_PROMOTION_JOB_ID,
    attemptLimit: 8,
  });
}
