import assert from "node:assert/strict";

import type { DataSource } from "typeorm";

import type { ContentionSnapshot } from "./contention.js";

export async function inspectContentionDatabase(
  source: DataSource,
  organizationId: string,
): Promise<ContentionSnapshot> {
  const manager = source.manager;
  const organization = { organizationId };
  const dialect = source.options.type;
  const currentTimeRows = await manager.query(
    dialect === "postgres" ? "SELECT CURRENT_TIMESTAMP AS observed_time"
      : dialect === "mysql" ? "SELECT ROUND(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000) AS observed_time"
        : "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS observed_time",
  ) as { observed_time: unknown }[];
  const currentTime = currentTimeRows[0]?.observed_time;
  const databaseInstant = dialect === "mysql"
    ? new Date(Number(currentTime)).toISOString()
    : (currentTime instanceof Date ? currentTime : new Date(String(currentTime))).toISOString();
  const [bookings, allocations, occurrences, resources, audits, outbox, idempotency, series] =
    await Promise.all([
      manager.getRepository("ReserbaseBooking").findBy(organization),
      manager.getRepository("ReserbaseBookingAllocation").findBy(organization),
      manager.getRepository("ReserbaseOccurrence").findBy(organization),
      manager.getRepository("ReserbaseResource").findBy(organization),
      manager.getRepository("ReserbaseAuditEntry").findBy(organization),
      manager.getRepository("ReserbaseOutboxRecord").findBy(organization),
      manager.getRepository("ReserbaseIdempotencyRecord").findBy(organization),
      manager.getRepository("ReserbaseBookingSeries").findBy(organization),
    ]);
  function instant(value: unknown) {
    assert(value instanceof Date, "Persisted contention instant has an unexpected type");
    return value.toISOString();
  }
  return {
    databaseInstant,
    bookings: bookings.map((booking) => ({
      bookingId: String(booking.bookingId),
      serviceOfferingId: String(booking.serviceOfferingId),
      occurrenceId: booking.occurrenceId === null ? null : String(booking.occurrenceId),
      seriesId: booking.bookingSeriesId === null ? null : String(booking.bookingSeriesId),
      status: String(booking.status),
      partySize: Number(booking.partySize),
      startInstant: instant(booking.startAt),
      endInstant: instant(booking.endAt),
      holdExpiresInstant: booking.holdExpiresAt === null ? null : instant(booking.holdExpiresAt),
    })).sort((left, right) => left.bookingId.localeCompare(right.bookingId)),
    allocations: allocations.map((allocation) => ({
      bookingId: String(allocation.bookingId),
      requirementId: allocation.resourceRequirementId === null ? null : String(allocation.resourceRequirementId),
      targetKind: allocation.targetKind as "RESOURCE" | "RESOURCE_POOL",
      targetId: String(allocation.targetId),
      quantity: Number(allocation.quantity),
      startInstant: instant(allocation.allocationStartAt),
      endInstant: instant(allocation.allocationEndAt),
    })).sort((left, right) => (
      left.bookingId.localeCompare(right.bookingId) || left.targetId.localeCompare(right.targetId)
    )),
    occurrences: occurrences.map((occurrence) => ({
      occurrenceId: String(occurrence.occurrenceId),
      capacity: occurrence.capacity === null ? null : Number(occurrence.capacity),
      reserved: occurrence.reservedQuantity === null ? null : Number(occurrence.reservedQuantity),
    })).sort((left, right) => left.occurrenceId.localeCompare(right.occurrenceId)),
    resourceCapacity: resources.map((resource) => ({
      targetId: String(resource.resourceId),
      capacity: resource.capacityValue === null ? null : Number(resource.capacityValue),
    })).sort((left, right) => left.targetId.localeCompare(right.targetId)),
    auditTargets: audits.map((audit) => String(audit.targetId)).sort(),
    outboxTargets: outbox.map((event) => String(event.aggregateId)).sort(),
    idempotencyKeys: idempotency.map((record) => String(record.keyDigest)).sort(),
    seriesIds: series.map((plan) => String(plan.bookingSeriesId)).sort(),
  };
}
