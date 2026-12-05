import { StableError, type BookingDeliveryProgressStore } from "@reserbase/core";
import type { DataSource } from "typeorm";

import { bookingDeliveryEffectEntityName, type BookingDeliveryEffectRow } from "../entities/delivery-maintenance.js";
import { outboxRecordEntityName, type OutboxRecordRow } from "../entities/outbox-record.js";
import { readDatabaseTime } from "./database-time.js";
import { runDatabaseOperation, runInTransaction, runSqliteImmediateTransaction } from "./transaction.js";

export function createTypeOrmBookingDeliveryProgressRepository(dataSource: DataSource): BookingDeliveryProgressStore {
  if (!dataSource.isInitialized) throw new TypeError("The supplied DataSource must be initialized.");
  return Object.freeze<BookingDeliveryProgressStore>({
    listCompleted(event) {
      return runDatabaseOperation(dataSource, async () => {
        const rows = await dataSource.getRepository<BookingDeliveryEffectRow>(bookingDeliveryEffectEntityName)
          .findBy({ eventId: event.eventId });
        return Object.freeze(rows.map((row) => row.effectId));
      });
    },
    complete(event, effectId) {
      if (event.jobId !== "delivery.booking-domain-event" || typeof effectId !== "string"
        || effectId.trim().length === 0 || Array.from(effectId).length > 128) {
        throw new TypeError("Booking delivery effect completion is invalid.");
      }
      const transaction = dataSource.options.type === "better-sqlite3"
        ? runSqliteImmediateTransaction
        : runInTransaction;
      return transaction(dataSource, async (manager) => {
        const repository = manager.getRepository<OutboxRecordRow>(outboxRecordEntityName);
        const lease = await repository.findOne({
          where: {
            eventId: event.eventId,
            jobId: event.jobId,
            state: "LEASED",
            leaseOwner: event.leaseOwner,
            leaseToken: event.leaseToken,
            attemptCount: event.attemptNumber,
          },
          ...(dataSource.options.type === "better-sqlite3" ? {} : { lock: { mode: "pessimistic_write" as const } }),
        });
        const now = await readDatabaseTime(manager);
        if (lease?.leaseExpiresAt == null || lease.leaseExpiresAt.getTime() <= now.getTime()) {
          throw new StableError("OUTBOX_LEASE_LOST", "The outbox lease is no longer current.");
        }
        const progress = manager.getRepository<BookingDeliveryEffectRow>(bookingDeliveryEffectEntityName);
        const identity = { eventId: lease.eventId, effectId };
        if (!await progress.existsBy(identity)) await progress.insert(identity);
      });
    },
  });
}
