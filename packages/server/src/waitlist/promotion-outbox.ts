import { createHash } from "node:crypto";

import {
  createFixedOccurrenceWaitlistTarget,
  createOnDemandWaitlistTarget,
  requireCreatedWaitlistTarget,
  requireIdentifier,
  type Booking,
  type InventoryAllocationInput,
  type JsonCompatibleValue,
  type WaitlistTarget,
} from "@reserbase/core";
import {
  createTypeOrmOutboxRepository,
  hasOnDemandWaitlistForResourceRelease,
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

function preferences(allocations: readonly InventoryAllocationInput[]) {
  const distinct = new Map<string, Readonly<{
    targetKind: "RESOURCE" | "RESOURCE_POOL";
    targetId: string;
  }>>();
  for (const allocation of allocations) {
    const key = allocationKey(allocation);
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

function allocationKey(allocation: InventoryAllocationInput) {
  return `${allocation.targetKind}\0${allocation.targetId}`;
}

function releasedResourceIntervals(before: readonly Booking[], after: readonly Booking[]) {
  const changes = new Map<string, Map<string, number>>();
  for (const [sign, bookings] of [[1, before], [-1, after]] as const) {
    for (const { allocations } of bookings) {
      for (const allocation of allocations) {
        const key = allocationKey(allocation);
        const events = changes.get(key) ?? new Map<string, number>();
        const { allocationStartInstant, allocationEndInstant, quantity } = allocation;
        events.set(allocationStartInstant, (events.get(allocationStartInstant) ?? 0) + sign * quantity);
        events.set(allocationEndInstant, (events.get(allocationEndInstant) ?? 0) - sign * quantity);
        changes.set(key, events);
      }
    }
  }
  const releases = new Map<string, Readonly<{ start: string; end: string; units: number }>[]>();
  for (const [key, events] of changes) {
    const intervals = [];
    const times = [...events.keys()].sort();
    // Each interval has a constant net difference between its two endpoints.
    let released = 0;
    for (const [index, start] of times.entries()) {
      released += events.get(start)!;
      const end = times[index + 1];
      if (released > 0 && end !== undefined) intervals.push({ start, end, units: released });
    }
    releases.set(key, intervals);
  }
  return releases;
}

function onDemandTarget(booking: Booking, allocations = booking.allocations) {
  const resourcePreferences = preferences(allocations);
  if (resourcePreferences.length === 0) return null;
  const startInstant = allocations.reduce((start, allocation) => (
    start < allocation.allocationStartInstant ? start : allocation.allocationStartInstant
  ), booking.startInstant);
  const endInstant = allocations.reduce((end, allocation) => (
    end > allocation.allocationEndInstant ? end : allocation.allocationEndInstant
  ), booking.endInstant);
  return createOnDemandWaitlistTarget({
    kind: "ON_DEMAND",
    serviceOfferingId: booking.serviceOfferingId,
    scopeNodeId: booking.scopeNodeId,
    startInstant,
    endInstant,
    timeZone: booking.timeZone,
    resourcePreferences,
  });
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
      }) as Readonly<{ capacityState: "FINITE" | "UNLIMITED"; serviceOfferingId: string; scopeNodeId: string; state: string }> | null;
    if (occurrence === null || occurrence.capacityState !== "FINITE" || occurrence.state !== "PUBLISHED") {
      return null;
    }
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
  return onDemandTarget(booking);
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
    seriesRelease: target.kind === "FIXED_OCCURRENCE" && target.bookingSeriesId !== null ? true : undefined,
    target,
  });
}

async function appendReleasedResourcePartitions(
  dataSource: DataSource,
  manager: EntityManager,
  sourceEventId: string,
  before: readonly Booking[],
  after: readonly Booking[],
  earliest?: string,
) {
  const sourceByPartition = new Map<string, Readonly<{ booking: Booking; allocation: InventoryAllocationInput }>>();
  for (const booking of before) {
    for (const allocation of booking.allocations) {
      const key = allocationKey(allocation);
      if (!sourceByPartition.has(key)) sourceByPartition.set(key, { booking, allocation });
    }
  }
  for (const [partition, intervals] of releasedResourceIntervals(before, after)) {
    const source = sourceByPartition.get(partition);
    if (source === undefined) continue;
    const { booking, allocation } = source;
    for (const { start, end, units } of intervals) {
      const releaseStart = earliest === undefined || earliest < start ? start : earliest;
      if (releaseStart >= end) continue;
      const target = createOnDemandWaitlistTarget({
        kind: "ON_DEMAND",
        serviceOfferingId: booking.serviceOfferingId,
        scopeNodeId: booking.scopeNodeId,
        startInstant: releaseStart,
        endInstant: end,
        timeZone: booking.timeZone,
        resourcePreferences: [{ targetKind: allocation.targetKind, targetId: allocation.targetId }],
      });
      if (booking.occurrenceId !== null && !await hasOnDemandWaitlistForResourceRelease(manager, booking.organizationId, target)) continue;
      await appendWaitlistPromotionTargetRequest(dataSource, manager, {
        aggregateId: booking.bookingId,
        organizationId: booking.organizationId,
        releasedQuantity: units,
        sourceEventId: createHash("sha256")
          .update(JSON.stringify(["booking-resource-inventory-release", sourceEventId, partition, releaseStart, end]))
          .digest("hex"),
        target,
      });
    }
  }
}

export async function appendBookingInventoryReleaseRequests(
  dataSource: DataSource,
  manager: EntityManager,
  sourceEventId: string,
  before: readonly Booking[],
  after: readonly Booking[],
  earliestResourceRelease?: string,
) {
  await appendReleasedResourcePartitions(dataSource, manager, sourceEventId, before, after, earliestResourceRelease);
  if (earliestResourceRelease !== undefined) return;

  const releasedSeats = new Map<string, number>();
  for (const [sign, bookings] of [[1, before], [-1, after]] as const) {
    for (const { occurrenceId, partySize } of bookings) {
      if (occurrenceId !== null) {
        releasedSeats.set(occurrenceId, (releasedSeats.get(occurrenceId) ?? 0) + sign * partySize);
      }
    }
  }
  const publishedBookings = new Map<string, Booking>();
  for (const booking of before) {
    if (booking.occurrenceId !== null && !publishedBookings.has(booking.occurrenceId)) {
      publishedBookings.set(booking.occurrenceId, booking);
    }
  }
  for (const [occurrenceId, booking] of publishedBookings) {
    const releasedQuantity = releasedSeats.get(occurrenceId) ?? 0;
    if (releasedQuantity <= 0) continue;
    const target = await targetFor(manager, booking);
    if (target?.kind !== "FIXED_OCCURRENCE") continue;
    await appendWaitlistPromotionTargetRequest(dataSource, manager, {
      aggregateId: booking.bookingId,
      organizationId: booking.organizationId,
      releasedQuantity,
      sourceEventId: createHash("sha256")
        .update(JSON.stringify(["booking-fixed-inventory-release", sourceEventId, occurrenceId]))
        .digest("hex"),
      seriesRelease: target.bookingSeriesId === null ? undefined : true,
      target,
    });
  }
}

export function appendWaitlistPromotionTargetRequest(
  dataSource: DataSource,
  manager: EntityManager,
  input: Readonly<{
    aggregateId: string;
    organizationId: string;
    releasedQuantity: number;
    sourceEventId: string;
    seriesRelease?: true;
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
      ...(input.seriesRelease === true ? { seriesRelease: true } : {}),
      target: targetPayload(target),
    },
    jobId: WAITLIST_PROMOTION_JOB_ID,
    attemptLimit: 8,
  });
}
