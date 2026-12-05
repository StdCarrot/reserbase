import { createHash } from "node:crypto";

import {
  createFixedOccurrenceWaitlistTarget,
  createOnDemandWaitlistTarget,
  type Booking,
  type WaitlistTarget,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import { createTypeOrmOutboxRepository } from "./outbox-repository.js";
import { hasOnDemandWaitlistForResourceRelease } from "./waitlist-resource-partitions.js";

const WAITLIST_PROMOTION_JOB_ID = "delivery.waitlist-promotion";
const WAITLIST_PROMOTION_EVENT_TYPE = "waitlist.promotion.requested";

function waitlistPromotionEventId(sourceEventId: string) {
  return createHash("sha256")
    .update(WAITLIST_PROMOTION_EVENT_TYPE)
    .update("\0")
    .update(sourceEventId)
    .digest("hex");
}

async function fixedWaitlistTarget(
  manager: EntityManager,
  booking: Booking,
) {
  if (booking.occurrenceId === null) return null;
  const occurrence = await manager.getRepository("ReserbaseOccurrence")
    .findOneBy({ organizationId: booking.organizationId, occurrenceId: booking.occurrenceId }) as Readonly<{
      capacityState: "FINITE" | "UNLIMITED"; serviceOfferingId: string; scopeNodeId: string; state: string;
    }> | null;
  if (occurrence?.capacityState !== "FINITE" || occurrence.state !== "PUBLISHED") return null;
  const retainsSeries = occurrence.serviceOfferingId === booking.serviceOfferingId && occurrence.scopeNodeId === booking.scopeNodeId;
  return createFixedOccurrenceWaitlistTarget({
    kind: "FIXED_OCCURRENCE",
    serviceOfferingId: occurrence.serviceOfferingId,
    scopeNodeId: occurrence.scopeNodeId,
    occurrenceId: booking.occurrenceId,
    bookingSeriesId: retainsSeries ? booking.bookingSeriesId : null,
    recurrenceId: retainsSeries ? booking.recurrenceId : null,
    capacityState: "FINITE",
  });
}

function resourceWaitlistTarget(booking: Booking) {
  let startInstant = booking.startInstant;
  let endInstant = booking.endInstant;
  const byTarget = new Map<string, Readonly<{
    targetKind: "RESOURCE" | "RESOURCE_POOL";
    targetId: string;
  }>>();
  for (const allocation of booking.allocations) {
    if (allocation.allocationStartInstant < startInstant) startInstant = allocation.allocationStartInstant;
    if (allocation.allocationEndInstant > endInstant) endInstant = allocation.allocationEndInstant;
    byTarget.set(`${allocation.targetKind}\0${allocation.targetId}`, {
      targetKind: allocation.targetKind,
      targetId: allocation.targetId,
    });
  }
  const preferences = [...byTarget.values()].sort((left, right) => (
    left.targetKind.localeCompare(right.targetKind)
    || left.targetId.localeCompare(right.targetId)
  ));
  if (preferences.length === 0) return null;
  return createOnDemandWaitlistTarget({
    kind: "ON_DEMAND",
    serviceOfferingId: booking.serviceOfferingId,
    scopeNodeId: booking.scopeNodeId,
    startInstant,
    endInstant,
    timeZone: booking.timeZone,
    resourcePreferences: preferences,
  });
}

async function appendRelease(
  dataSource: DataSource,
  manager: EntityManager,
  booking: Booking,
  sourceEventId: string,
  target: WaitlistTarget,
  releasedQuantity: number,
) {
  await createTypeOrmOutboxRepository(dataSource, manager).append({
    schemaVersion: 1,
    eventId: waitlistPromotionEventId(sourceEventId),
    eventType: WAITLIST_PROMOTION_EVENT_TYPE,
    scope: { kind: "ORGANIZATION", organizationId: booking.organizationId },
    aggregate: { type: "booking", id: booking.bookingId },
    payload: {
      releasedQuantity,
      sourceEventId,
      ...(target.kind === "FIXED_OCCURRENCE" && target.bookingSeriesId !== null ? { seriesRelease: true } : {}),
      target: target.kind === "ON_DEMAND"
        ? { ...target, resourcePreferences: target.resourcePreferences.map((preference) => ({ ...preference })) }
        : { ...target },
    },
    jobId: WAITLIST_PROMOTION_JOB_ID,
    attemptLimit: 8,
  });
}

export async function appendWaitlistPromotionForReleasedBooking(
  dataSource: DataSource,
  manager: EntityManager,
  booking: Booking,
  sourceEventId: string,
) {
  const occurrence = await fixedWaitlistTarget(manager, booking);
  if (occurrence !== null) {
    await appendRelease(dataSource, manager, booking, sourceEventId, occurrence, booking.partySize);
  }
  const resources = resourceWaitlistTarget(booking);
  if (resources === null || (booking.occurrenceId !== null
    && !await hasOnDemandWaitlistForResourceRelease(manager, booking.organizationId, resources))) return;
  const resourceEventId = booking.occurrenceId === null ? sourceEventId : createHash("sha256")
    .update(`fixed-booking-resource-release:${sourceEventId}`).digest("hex");
  const releasedQuantity = booking.allocations.reduce((total, allocation) => total + allocation.quantity, 0);
  await appendRelease(dataSource, manager, booking, resourceEventId, resources, releasedQuantity);
}
