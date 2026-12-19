import type { EntityManager } from "typeorm";

import { bookingEntityName, type BookingRecord } from "../entities/booking.js";
import type { OccurrenceRecord } from "../entities/occurrence.js";
import { readDatabaseTime } from "./database-time.js";
import { exactIdentityComparison } from "./exact-identity.js";

export async function expiredHoldsCanCoverShortage(
  manager: EntityManager,
  occurrence: OccurrenceRecord,
  quantity: number,
): Promise<boolean> {
  const { organizationId, occurrenceId, state, capacity, reservedQuantity } = occurrence;
  if (state !== "PUBLISHED" || capacity === null || reservedQuantity === null || quantity > capacity) {
    return false;
  }
  const shortage = quantity - (capacity - reservedQuantity);
  if (shortage <= 0) return false;

  // The counter includes holds created before an occurrence moved to another offering or scope.
  // Read without locking bookings so a retry can reclaim them in booking-first order.
  const now = await readDatabaseTime(manager, { wallClock: true });
  const matchingHolds = await manager.getRepository<BookingRecord>(bookingEntityName)
    .createQueryBuilder("booking")
    .select("SUM(booking.partySize)", "quantity")
    .where(exactIdentityComparison(manager.connection, "booking.organizationId", ":organizationId"), { organizationId })
    .andWhere(exactIdentityComparison(manager.connection, "booking.occurrenceId", ":occurrenceId"), { occurrenceId })
    .andWhere("booking.status = :status AND booking.holdExpiresAt <= :now", { status: "HOLD", now })
    .having("SUM(booking.partySize) BETWEEN :shortage AND :reservedQuantity", { shortage, reservedQuantity })
    .getRawOne();
  return matchingHolds !== undefined;
}
