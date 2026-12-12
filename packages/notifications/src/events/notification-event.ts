import type {
  NotificationAudienceEvent,
  OutboxClaimedRecord,
} from "@reserbase/core";

export const BOOKING_NOTIFICATION_EVENT_TYPES = Object.freeze([
  "booking.created",
  "booking.hold.confirmed",
  "booking.approved",
  "booking.rejected",
  "booking.assigned",
  "booking.reassigned",
  "booking.rescheduled",
  "booking.party_size.changed",
  "booking.cancelled",
  "booking.completed",
  "booking.no_show.marked",
  "booking_series.created",
  "booking_series.occurrence.edited",
  "booking_series.forward.edited",
  "booking_series.whole.edited",
  "waitlist.offered",
] as const);

const selectedEventTypes = new Set<string>(BOOKING_NOTIFICATION_EVENT_TYPES);

export function selectNotificationEvent(
  record: OutboxClaimedRecord,
): NotificationAudienceEvent | null {
  if (typeof record !== "object" || record === null) {
    throw new TypeError("Notification outbox event is invalid.");
  }
  if (!selectedEventTypes.has(record.eventType)) return null;
  if (
    record.jobId !== "delivery.booking-domain-event"
    || record.scope.kind !== "ORGANIZATION"
    || typeof record.scope.organizationId !== "string"
  ) {
    throw new TypeError(
      "A booking notification event requires a trusted organization scope.",
    );
  }
  if (record.eventType === "waitlist.offered" && record.aggregate.type !== "booking") {
    throw new TypeError("A waitlist offer notification requires a booking aggregate.");
  }
  return Object.freeze({
    eventId: record.eventId,
    eventType: record.eventType,
    organizationId: record.scope.organizationId,
    aggregateType: record.aggregate.type,
    aggregateId: record.aggregate.id,
    occurredAt: record.occurredAt,
  });
}
