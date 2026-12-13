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
  const releases = new Map<string, {
    allocation: Booking["allocations"][number];
    quantity: number;
  }>();
  for (const allocation of booking.allocations) {
    const key = JSON.stringify([
      allocation.targetKind, allocation.targetId, allocation.allocationStartInstant, allocation.allocationEndInstant,
    ]);
    const quantity = (releases.get(key)?.quantity ?? 0) + allocation.quantity;
    releases.set(key, { allocation, quantity });
  }
  for (const [key, { allocation, quantity }] of releases) {
    const target = createOnDemandWaitlistTarget({
      kind: "ON_DEMAND",
      serviceOfferingId: booking.serviceOfferingId,
      scopeNodeId: booking.scopeNodeId,
      startInstant: allocation.allocationStartInstant,
      endInstant: allocation.allocationEndInstant,
      timeZone: allocation.timeZone,
      resourcePreferences: [{ targetKind: allocation.targetKind, targetId: allocation.targetId }],
    });
    if (booking.occurrenceId !== null
      && !await hasOnDemandWaitlistForResourceRelease(manager, booking.organizationId, target)) continue;
    const resourceEventId = createHash("sha256")
      .update(JSON.stringify(["booking-resource-inventory-release", sourceEventId, key]))
      .digest("hex");
    await appendRelease(dataSource, manager, booking, resourceEventId, target, quantity);
  }
}
