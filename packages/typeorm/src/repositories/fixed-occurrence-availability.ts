import {
  localDateTimeForInstant,
  requireLocalDate,
  requireTimeZone,
  requireUtcInstant,
  type AvailabilitySlot,
  type PublicScheduleAvailabilityRepository,
  type TimeZone,
} from "@reserbase/core";
import { Between, type EntityManager } from "typeorm";

import { occurrenceEntityName, type OccurrenceRecord } from "../entities/occurrence.js";
import { bookingEntityName, type BookingRecord } from "../entities/booking.js";
import {
  scheduleRuleEntityName,
  type ScheduleRuleRecord,
} from "../entities/schedule-rule.js";
import { filterConfiguredAvailability } from "./resource-allocation.js";

const minuteMilliseconds = 60_000;
const dayMilliseconds = 24 * 60 * minuteMilliseconds;
const earliestPersistenceTime = Date.parse("1000-01-01T00:00:00.000Z");
const latestPersistenceTime = Date.parse("9999-12-31T23:59:59.999Z");

export async function readFixedOccurrenceAvailability(
  manager: EntityManager,
  organizationId: string,
  serviceOfferingId: string,
  scopeNodeId: string,
  input: Parameters<PublicScheduleAvailabilityRepository["readAvailability"]>[1],
  databaseTime: Date,
): Promise<readonly AvailabilitySlot[]> {
  const startLocalDate = requireLocalDate(input.startLocalDate);
  const endLocalDate = requireLocalDate(input.endLocalDate);
  if (startLocalDate > endLocalDate) {
    throw new TypeError("Availability local date range must be ordered.");
  }
  if (!Number.isSafeInteger(input.durationMinutes) || input.durationMinutes <= 0) {
    throw new TypeError("Availability duration must be a positive whole number of minutes.");
  }
  const schedule = await manager.getRepository<ScheduleRuleRecord>(
    scheduleRuleEntityName,
  ).findOneBy({ organizationId, ownerKind: "OFFERING", ownerId: serviceOfferingId });
  if (schedule === null) {
    return Object.freeze([]);
  }
  const displayTimeZone = requireTimeZone(input.displayTimeZone ?? schedule.timeZone);

  // Widen the UTC scan for timezone offsets, then check each stored local date.
  const now = databaseTime.getTime();
  const earliest = Math.max(
    earliestPersistenceTime,
    now + schedule.leadTimeMinutes * minuteMilliseconds,
    Date.parse(startLocalDate) - dayMilliseconds,
  );
  const latest = Math.min(
    latestPersistenceTime,
    now + schedule.bookingHorizonMinutes * minuteMilliseconds,
    Date.parse(endLocalDate) + 2 * dayMilliseconds - 1,
  );
  if (earliest > latest) {
    return Object.freeze([]);
  }

  const occurrences = await manager.getRepository<OccurrenceRecord>(
    occurrenceEntityName,
  ).find({
    where: {
      organizationId,
      serviceOfferingId,
      scopeNodeId,
      state: "PUBLISHED",
      startAt: Between(new Date(earliest), new Date(latest)),
    },
    order: { startAt: "ASC", endAt: "ASC", occurrenceId: "ASC" },
  });
  const fullOccurrenceIds = occurrences
    .filter((item) => item.capacityState === "FINITE" && item.reservedQuantity === item.capacity)
    .map((item) => item.occurrenceId);
  const expiredHolds = new Set<string>();
  for (let start = 0; start < fullOccurrenceIds.length; start += 100) {
    const holds = await manager.getRepository<BookingRecord>(bookingEntityName)
      .createQueryBuilder("booking")
      .select("booking.occurrenceId", "occurrenceId")
      .distinct()
      .where({ organizationId, serviceOfferingId, scopeNodeId, status: "HOLD" })
      .andWhere("booking.holdExpiresAt <= :databaseTime", { databaseTime })
      .andWhere("booking.occurrenceId IN (:...occurrenceIds)", {
        occurrenceIds: fullOccurrenceIds.slice(start, start + 100),
      })
      .getRawMany<{ occurrenceId: string }>();
    for (const { occurrenceId } of holds) expiredHolds.add(occurrenceId);
  }
  const slots: AvailabilitySlot[] = [];
  const timeZonesBySlot = new Map<AvailabilitySlot, TimeZone>();
  for (const occurrence of occurrences) {
    const start = occurrence.startAt.getTime();
    const end = occurrence.endAt.getTime();
    if (
      end > latestPersistenceTime
      || end - start !== input.durationMinutes * minuteMilliseconds
      || (occurrence.capacityState === "FINITE"
        && occurrence.reservedQuantity === occurrence.capacity
        && !expiredHolds.has(occurrence.occurrenceId))
    ) {
      continue;
    }
    const startInstant = requireUtcInstant(occurrence.startAt.toISOString());
    const timeZone = requireTimeZone(occurrence.timeZone);
    const { localDate } = localDateTimeForInstant({ instant: startInstant, timeZone });
    if (localDate < startLocalDate || localDate > endLocalDate) {
      continue;
    }
    const endInstant = requireUtcInstant(occurrence.endAt.toISOString());
    const slot = Object.freeze({
      occurrenceId: occurrence.occurrenceId,
      startInstant,
      endInstant,
      allocationStartInstant: startInstant,
      allocationEndInstant: endInstant,
      displayTimeZone,
    });
    slots.push(slot);
    timeZonesBySlot.set(slot, timeZone);
  }
  return filterConfiguredAvailability(
    manager,
    organizationId,
    serviceOfferingId,
    scopeNodeId,
    Object.freeze(slots),
    databaseTime,
    (slot) => timeZonesBySlot.get(slot)!,
  );
}
