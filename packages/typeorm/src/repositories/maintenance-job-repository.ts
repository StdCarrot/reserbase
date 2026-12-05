import { createHash, randomUUID } from "node:crypto";

import {
  StableError,
  createAuditAppendInput,
  createWaitlistPromotionExpireInput,
  expireBookingHold,
  expireWaitlistOffer,
  requireIdentifier,
  requireOrganizationContext,
  type MaintenanceBatchResult,
  type MaintenanceJobStore,
  type WebhookSecretStore,
} from "@reserbase/core";
import { notificationDeliveryEntityName, type NotificationDeliveryRow } from "../entities/notification-delivery.js";
import { outboxAttemptEntityName } from "../entities/outbox-attempt.js";
import { outboxRecordEntityName } from "../entities/outbox-record.js";
import { In, LessThanOrEqual, type DataSource, type EntityManager } from "typeorm";

import { auditEntryEntityName, type AuditEntryRecord } from "../entities/audit-entry.js";
import { bookingEntityName, type BookingRecord } from "../entities/booking.js";
import { calendarSyncChangeEntityName, type CalendarSyncChangeRecord } from "../entities/calendar-sync-change.js";
import { idempotencyRecordEntityName, type IdempotencyRecordRow } from "../entities/idempotency-record.js";
import { occurrenceEntityName } from "../entities/occurrence.js";
import { rateLimitBucketEntityName, type RateLimitBucketRow } from "../entities/rate-limit-bucket.js";
import { systemAuditEntryEntityName, type SystemAuditEntryRecord } from "../entities/system-audit-entry.js";
import { systemIdempotencyRecordEntityName, type SystemIdempotencyRecordRow } from "../entities/system-idempotency-record.js";
import { readDatabaseTime } from "./database-time.js";
import { createTypeOrmAuditRepository } from "./audit-repository.js";
import { retainCalendarSyncFloor } from "./calendar-repository.js";
import { createTypeOrmBookingTransitionRepository } from "./booking-transition-repository.js";
import { createTypeOrmOccurrenceTemplateRepository } from "./occurrence-template-repository.js";
import { createTypeOrmOutboxRepository } from "./outbox-repository.js";
import { createTypeOrmWaitlistRepository } from "./waitlist-repository.js";
import { requireActiveTransactionManager, runInventoryInTransaction, runInTransaction } from "./transaction.js";
import { appendWaitlistPromotionForReleasedBooking } from "./waitlist-inventory-release.js";
import { createTypeOrmWebhookSecretRetirementRepository } from "./webhook-secret-retirement.js";
import { waitlistEntryIdForBooking } from "./waitlist-offer-booking.js";

const MAX_BATCH = 100;
const NOTIFICATION_SNAPSHOT_RETENTION_SECONDS = 30 * 24 * 3_600;
const MAX_RETENTION = 10 * 366 * 24 * 3_600;
const EXPIRED_HOLD_JOB_ID = "maintenance.expired-hold-cleanup";
const EXPIRED_HOLD_EVENT_TYPE = "booking.hold.expired";
const EXPIRY_CONFLICT_ACTION = "booking.hold.expiry_conflict";

export interface TypeOrmMaintenanceJobRepositoryOptions {
  readonly actorPrincipalId: string;
  readonly notificationSnapshotRetentionSeconds?: number;
  readonly webhookSecrets?: Pick<WebhookSecretStore, "remove">;
  readonly transactionProbe?: (input: Readonly<{
    jobId: typeof EXPIRED_HOLD_JOB_ID;
    phase: "BEFORE_COMMIT";
  }>) => void | Promise<void>;
}

function integer(value: unknown, label: string, maximum: number) {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new TypeError(`${label} must be an integer from 1 through ${maximum}.`);
  }
  return value as number;
}

function transaction<T>(dataSource: DataSource, operation: (manager: EntityManager) => Promise<T>) {
  return dataSource.options.type === "better-sqlite3"
    ? runInTransaction(dataSource, operation)
    : runInTransaction(dataSource, operation, "SERIALIZABLE");
}

function result(affected: number, batchSize: number): MaintenanceBatchResult {
  return Object.freeze({ affected, hasMore: affected === batchSize });
}

async function deleteRows<Row extends object>(
  manager: EntityManager,
  entityName: string,
  rows: readonly Row[],
  identity: (row: Row) => object,
) {
  for (const row of rows) await manager.getRepository(entityName).delete(identity(row));
  return rows.length;
}

async function redactNotificationSnapshots(
  manager: EntityManager,
  now: Date,
  batchSize: number,
  retentionSeconds: number,
) {
  const repository = manager.getRepository<NotificationDeliveryRow>(notificationDeliveryEntityName);
  const cutoff = new Date(now.getTime() - retentionSeconds * 1_000);
  const rows = await repository.createQueryBuilder("delivery")
    .innerJoin(outboxRecordEntityName, "event",
      "event.eventId = delivery.eventId AND event.organizationId = delivery.organizationId")
    .leftJoin(outboxAttemptEntityName, "attempt",
      "attempt.eventId = event.eventId AND attempt.attemptNumber = event.attemptCount")
    .where("delivery.redactedAt IS NULL AND delivery.updatedAt <= :cutoff", { cutoff })
    .andWhere(
      "(delivery.state = :delivered OR (event.state = :deadLetter AND attempt.completedAt <= :cutoff) "
      + "OR (event.state = :completed AND event.completedAt <= :cutoff AND delivery.failureCode = :renderFailed))",
      {
        delivered: "DELIVERED",
        deadLetter: "DEAD_LETTER",
        completed: "COMPLETED",
        renderFailed: "SMTP_TEMPLATE_INVALID",
      },
    )
    .orderBy("delivery.updatedAt", "ASC")
    .addOrderBy("delivery.deliveryId", "ASC")
    .limit(batchSize)
    .getMany();
  let affected = 0;
  for (const delivery of rows) {
    const result = await repository.update({
      deliveryId: delivery.deliveryId,
      updatedAt: delivery.updatedAt,
      address: delivery.address,
    }, {
      stableRecipientId: `redacted:${randomUUID()}`,
      address: "",
      redactedAt: now,
      subject: "",
      text: "",
      html: null,
    });
    affected += result.affected ?? 0;
  }
  return affected;
}

function expiredHoldEventId(
  organizationId: string,
  bookingId: string,
  holdExpiresInstant: string,
) {
  return createHash("sha256")
    .update(EXPIRED_HOLD_EVENT_TYPE)
    .update("\0")
    .update(organizationId)
    .update("\0")
    .update(bookingId)
    .update("\0")
    .update(holdExpiresInstant)
    .digest("hex");
}

async function recordHoldExpiryConflict(
  manager: EntityManager,
  row: BookingRecord,
  actorPrincipalId: string,
  now: Date,
  reason: string,
) {
  const auditEntryId = createHash("sha256").update(JSON.stringify([
    EXPIRY_CONFLICT_ACTION, row.organizationId, row.bookingId, row.holdExpiresAt?.toISOString(),
  ])).digest("hex");
  const repository = manager.getRepository<AuditEntryRecord>(auditEntryEntityName);
  const identity = { organizationId: row.organizationId, auditEntryId };
  if (await repository.existsBy(identity)) return false;
  await repository.createQueryBuilder().insert().values({
    ...identity,
    action: EXPIRY_CONFLICT_ACTION,
    actorPrincipalId,
    requestId: `maintenance-expiry-conflict-${auditEntryId}`,
    targetType: "booking",
    targetId: row.bookingId,
    changeSummary: JSON.stringify({ reason }),
    timestamp: now,
  }).orIgnore().execute();
  return true;
}

async function expireBookingHoldRow(
  dataSource: DataSource,
  manager: EntityManager,
  row: Pick<BookingRecord, "bookingId" | "organizationId">,
  now: Date,
  actorPrincipalId: string,
  requestId?: string,
): Promise<boolean> {
  const context = requireOrganizationContext({
    principal: { kind: "anonymous" },
    organizationId: row.organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `maintenance-expire-${row.organizationId}-${row.bookingId}`,
  });
  const repository = createTypeOrmBookingTransitionRepository(
    dataSource,
    manager,
  );
  const current = await repository.findById(context, row.bookingId);
  if (
    current === null
    || current.status !== "HOLD"
    || current.holdExpiresInstant === null
    || new Date(current.holdExpiresInstant).getTime() > now.getTime()
  ) {
    return false;
  }
  const holdExpiresInstant = current.holdExpiresInstant;
  const eventId = expiredHoldEventId(
    row.organizationId,
    row.bookingId,
    holdExpiresInstant,
  );
  await repository.apply(
    context,
    expireBookingHold(current, now.toISOString()),
  );
  const actorContext = requireOrganizationContext({
    principal: { kind: "principal", principalId: actorPrincipalId },
    organizationId: row.organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: requestId ?? `maintenance-expire-${eventId}`,
  });
  const waitlistEntryId = waitlistEntryIdForBooking(current);
  if (waitlistEntryId !== null) {
    const waitlist = createTypeOrmWaitlistRepository(dataSource, manager);
    const entry = await waitlist.findById(actorContext, waitlistEntryId);
    if (
      entry?.state === "OFFERED"
      && entry.offerExpiresAt !== null
      && new Date(entry.offerExpiresAt).getTime() <= now.getTime()
    ) {
      await waitlist.expirePromotion(
        actorContext,
        createWaitlistPromotionExpireInput({
          expectedOfferExpiresAt: entry.offerExpiresAt,
          expiredEntry: expireWaitlistOffer(entry, {
            expiredAt: now.toISOString(),
          }),
        }),
      );
    }
  }
  await createTypeOrmAuditRepository(dataSource, manager).append(
    actorContext,
    createAuditAppendInput({
      auditEntryId: eventId,
      action: EXPIRED_HOLD_EVENT_TYPE,
      target: { type: "booking", id: row.bookingId },
      changeSummary: {
        previousStatus: "HOLD",
        status: "EXPIRED",
        holdExpiresInstant,
        ...(requestId === undefined ? {} : { trigger: "INVENTORY_CHECK" }),
      },
    }),
  );
  await createTypeOrmOutboxRepository(dataSource, manager).append({
    schemaVersion: 1,
    eventId,
    eventType: EXPIRED_HOLD_EVENT_TYPE,
    scope: { kind: "ORGANIZATION", organizationId: row.organizationId },
    aggregate: { type: "booking", id: row.bookingId },
    payload: {
      previousStatus: "HOLD",
      status: "EXPIRED",
      holdExpiresInstant,
    },
    jobId: "delivery.booking-domain-event",
    attemptLimit: 8,
  });
  await appendWaitlistPromotionForReleasedBooking(
    dataSource,
    manager,
    current,
    eventId,
  );
  return true;
}

export async function expireFixedOccurrenceHoldsInTransaction(
  dataSource: DataSource,
  suppliedManager: EntityManager,
  input: Readonly<{
    organizationId: string;
    serviceOfferingId: string;
    occurrenceId: string;
    actorPrincipalId: string;
    now: Date;
    requestId: string;
  }>,
): Promise<number> {
  const manager = requireActiveTransactionManager(dataSource, suppliedManager);
  const bookings = manager.getRepository<BookingRecord>(bookingEntityName);
  const rows: Pick<BookingRecord, "organizationId" | "bookingId">[] = [];
  let after: Pick<BookingRecord, "bookingId" | "holdExpiresAt"> | undefined;
  for (;;) {
    const query = bookings.createQueryBuilder("booking")
      .select(["booking.organizationId", "booking.bookingId", "booking.holdExpiresAt"])
      .where({
        organizationId: input.organizationId,
        occurrenceId: input.occurrenceId,
        status: "HOLD",
      })
      .andWhere("booking.holdExpiresAt <= :now", { now: input.now })
      .orderBy("booking.holdExpiresAt", "ASC")
      .addOrderBy("booking.bookingId", "ASC")
      .take(MAX_BATCH);
    if (after !== undefined) {
      query.andWhere(
        "(booking.holdExpiresAt > :expiry OR (booking.holdExpiresAt = :expiry AND booking.bookingId > :bookingId))",
        { expiry: after.holdExpiresAt, bookingId: after.bookingId },
      );
    }
    if (dataSource.options.type === "postgres") {
      // Lock expired bookings before the first transition can lock the occurrence.
      query.setLock("pessimistic_write");
    }
    const batch = await query.getMany();
    if (dataSource.options.type === "mysql") {
      // InnoDB can wait on unrelated booking rows during a locking scan.
      // Discover candidates without locks and recheck them under exact PK locks.
      for (const candidate of batch) {
        const current = await bookings.createQueryBuilder("booking")
          .where({ organizationId: input.organizationId, bookingId: candidate.bookingId })
          .setLock("pessimistic_write")
          .getOne();
        if (
          current !== null
          && current.occurrenceId === input.occurrenceId
          && current.status === "HOLD"
          && current.holdExpiresAt !== null
          && current.holdExpiresAt.getTime() <= input.now.getTime()
        ) {
          rows.push(current);
        }
      }
    } else {
      rows.push(...batch);
    }
    if (batch.length < MAX_BATCH) {
      break;
    }
    after = batch.at(-1);
  }
  let affected = 0;
  for (const row of rows) {
    if (await expireBookingHoldRow(dataSource, manager, row, input.now, input.actorPrincipalId, input.requestId)) {
      affected += 1;
    }
  }
  return affected;
}

export async function expireFixedPartyGrowthHoldsInTransaction(
  dataSource: DataSource,
  suppliedManager: EntityManager,
  input: Readonly<{
    organizationId: string;
    bookingId: string;
    partySize: number;
    actorPrincipalId: string;
    requestId: string;
  }>,
): Promise<void> {
  const manager = requireActiveTransactionManager(dataSource, suppliedManager);
  const booking = await manager.getRepository<BookingRecord>(bookingEntityName).findOneBy({
    organizationId: input.organizationId, bookingId: input.bookingId,
  });
  if (booking?.occurrenceId === undefined || booking.occurrenceId === null || input.partySize <= booking.partySize) {
    return;
  }
  await expireFixedOccurrenceHoldsInTransaction(dataSource, manager, {
    organizationId: input.organizationId,
    serviceOfferingId: booking.serviceOfferingId,
    occurrenceId: booking.occurrenceId,
    actorPrincipalId: input.actorPrincipalId,
    now: await readDatabaseTime(manager),
    requestId: input.requestId,
  });
}

export function createTypeOrmMaintenanceJobRepository(
  dataSource: DataSource,
  options: TypeOrmMaintenanceJobRepositoryOptions,
): MaintenanceJobStore {
  if (!dataSource.isInitialized) throw new TypeError("The supplied DataSource must be initialized.");
  if (typeof options !== "object" || options === null) {
    throw new TypeError("Maintenance repository options are required.");
  }
  const actorPrincipalId = requireIdentifier(options.actorPrincipalId);
  if (options.transactionProbe !== undefined && typeof options.transactionProbe !== "function") {
    throw new TypeError("Maintenance transaction probe must be a function.");
  }
  const transactionProbe = options.transactionProbe;
  const notificationRetentionSeconds = integer(
    options.notificationSnapshotRetentionSeconds ?? NOTIFICATION_SNAPSHOT_RETENTION_SECONDS,
    "Notification snapshot retention",
    MAX_RETENTION,
  );
  return Object.freeze<MaintenanceJobStore>({
    expireBookingHolds(input) {
      const batchSize = integer(input.batchSize, "Expired-hold batch size", MAX_BATCH);
      return runInventoryInTransaction(dataSource, async (manager) => {
        const now = await readDatabaseTime(manager);
        const candidates = manager.getRepository<BookingRecord>(bookingEntityName).createQueryBuilder("booking");
        const releasableOccurrence = candidates.subQuery().select("1")
          .from(occurrenceEntityName, "occurrence")
          .where("occurrence.organizationId = booking.organizationId")
          .andWhere("occurrence.occurrenceId = booking.occurrenceId")
          .andWhere("(occurrence.capacityState = 'UNLIMITED' OR occurrence.reservedQuantity >= booking.partySize)")
          .getQuery();
        const priorConflict = candidates.subQuery().select("1")
          .from(auditEntryEntityName, "conflict")
          .where("conflict.organizationId = booking.organizationId")
          .andWhere("conflict.targetId = booking.bookingId")
          .andWhere("conflict.action = :expiryConflictAction", { expiryConflictAction: EXPIRY_CONFLICT_ACTION })
          .andWhere("conflict.timestamp >= booking.holdExpiresAt")
          .getQuery();
        const rows = await candidates
          .where("booking.status = :status", { status: "HOLD" })
          .andWhere("booking.holdExpiresAt <= :now", { now })
          .andWhere(`(booking.occurrenceId IS NULL OR EXISTS ${releasableOccurrence})`)
          .addSelect(`CASE WHEN EXISTS ${priorConflict} THEN 1 ELSE 0 END`, "expiry_conflict_order")
          .orderBy("expiry_conflict_order", "ASC")
          .addOrderBy("booking.holdExpiresAt", "ASC")
          .addOrderBy("booking.organizationId", "ASC")
          .addOrderBy("booking.bookingId", "ASC")
          .take(batchSize)
          .getMany();
        let affected = 0;
        let recordedConflict = false;
        for (const row of rows) {
          try {
            const expired = await manager.transaction((holdManager) => (
              expireBookingHoldRow(dataSource, holdManager, row, now, actorPrincipalId)
            ));
            if (expired) affected += 1;
          } catch (error) {
            if (!(error instanceof StableError)
              || (error.code !== "INVENTORY_CAPACITY_CONFLICT" && error.code !== "TENANT_RECORD_NOT_FOUND")) {
              throw error;
            }
            if (await recordHoldExpiryConflict(manager, row, actorPrincipalId, now, error.code)) recordedConflict = true;
          }
        }
        await transactionProbe?.({
          jobId: EXPIRED_HOLD_JOB_ID,
          phase: "BEFORE_COMMIT",
        });
        return Object.freeze({ affected, hasMore: rows.length === batchSize && (affected > 0 || recordedConflict) });
      });
    },

    materializeOccurrences(input) {
      return createTypeOrmOccurrenceTemplateRepository(dataSource).materialize(input);
    },

    deleteCalendarTombstones(input) {
      const batchSize = integer(input.batchSize, "Calendar cleanup batch size", MAX_BATCH);
      const retentionSeconds = integer(input.retentionSeconds, "Calendar retention", MAX_RETENTION);
      return transaction(dataSource, async (manager) => {
        const now = await readDatabaseTime(manager);
        const cutoff = new Date(now.getTime() - retentionSeconds * 1_000);
        const rows = await manager.getRepository<CalendarSyncChangeRecord>(calendarSyncChangeEntityName).find({
          where: { changedAt: LessThanOrEqual(cutoff), deleted: true },
          order: { changedAt: "ASC", organizationId: "ASC", principalId: "ASC", sequence: "ASC" },
          take: batchSize,
        });
        const floors = new Map<string, CalendarSyncChangeRecord>();
        for (const row of rows) {
          const key = JSON.stringify([row.principalId, row.organizationId]);
          if ((floors.get(key)?.sequence ?? 0) < row.sequence) floors.set(key, row);
        }
        for (const key of [...floors.keys()].sort()) {
          const { organizationId, principalId, sequence } = floors.get(key)!;
          await retainCalendarSyncFloor(manager, { organizationId, principalId }, sequence);
        }
        const affected = await deleteRows(manager, calendarSyncChangeEntityName, rows, (row) => ({ organizationId: row.organizationId, principalId: row.principalId, sequence: row.sequence }));
        return result(affected, batchSize);
      });
    },

    async deleteAuditAndIdempotencyRecords(input) {
      const batchSize = integer(input.batchSize, "Retention batch size", MAX_BATCH);
      const auditRetentionSeconds = integer(input.auditRetentionSeconds, "Audit retention", MAX_RETENTION);
      const idempotencyRetentionSeconds = integer(input.idempotencyRetentionSeconds, "Idempotency retention", MAX_RETENTION);
      const local = await transaction(dataSource, async (manager) => {
        const now = await readDatabaseTime(manager);
        const auditCutoff = new Date(now.getTime() - auditRetentionSeconds * 1_000);
        const idempotencyCutoff = new Date(now.getTime() - idempotencyRetentionSeconds * 1_000);
        let remaining = batchSize;
        let affected = 0;
        const auditRows = await manager.getRepository<AuditEntryRecord>(auditEntryEntityName).find({
          where: { timestamp: LessThanOrEqual(auditCutoff) },
          order: { timestamp: "ASC", organizationId: "ASC", auditEntryId: "ASC" },
          take: remaining,
        });
        affected += await deleteRows(manager, auditEntryEntityName, auditRows, (row) => ({ organizationId: row.organizationId, auditEntryId: row.auditEntryId }));
        remaining = batchSize - affected;
        if (remaining > 0) {
          const rows = await manager.getRepository<SystemAuditEntryRecord>(systemAuditEntryEntityName).find({ where: { timestamp: LessThanOrEqual(auditCutoff) }, order: { timestamp: "ASC", auditEntryId: "ASC" }, take: remaining });
          affected += await deleteRows(manager, systemAuditEntryEntityName, rows, (row) => ({ auditEntryId: row.auditEntryId }));
          remaining = batchSize - affected;
        }
        if (remaining > 0) {
          const rows = await manager.getRepository<IdempotencyRecordRow>(idempotencyRecordEntityName)
            .createQueryBuilder("record")
            .where("record.createdAt <= :cutoff AND record.expiresAt <= :now", { cutoff: idempotencyCutoff, now })
            .orderBy("record.createdAt", "ASC").addOrderBy("record.organizationId", "ASC").addOrderBy("record.claimId", "ASC").take(remaining).getMany();
          affected += await deleteRows(manager, idempotencyRecordEntityName, rows, (row) => ({ claimId: row.claimId }));
          remaining = batchSize - affected;
        }
        if (remaining > 0) {
          const rows = await manager.getRepository<SystemIdempotencyRecordRow>(systemIdempotencyRecordEntityName)
            .createQueryBuilder("record")
            .where("record.createdAt <= :cutoff AND record.expiresAt <= :now", { cutoff: idempotencyCutoff, now })
            .orderBy("record.createdAt", "ASC").addOrderBy("record.claimId", "ASC").take(remaining).getMany();
          affected += await deleteRows(manager, systemIdempotencyRecordEntityName, rows, (row) => ({ claimId: row.claimId }));
          remaining = batchSize - affected;
        }
        if (remaining > 0) {
          const buckets = manager.getRepository<RateLimitBucketRow>(rateLimitBucketEntityName);
          const expired = LessThanOrEqual(now);
          const candidates = await buckets.find({
            select: { bucketKey: true },
            where: { expiresAt: expired },
            order: { expiresAt: "ASC", bucketKey: "ASC" },
            take: remaining,
          });
          if (candidates.length > 0) {
            // A request can renew a bucket between discovery and deletion.
            const deletion = await buckets.delete({
              bucketKey: In(candidates.map(({ bucketKey }) => bucketKey)),
              expiresAt: expired,
            });
            affected += deletion.affected ?? 0;
          }
        }
        remaining = batchSize - affected;
        if (remaining > 0) affected += await redactNotificationSnapshots(manager, now, remaining, notificationRetentionSeconds);
        return result(affected, batchSize);
      });
      if (options.webhookSecrets === undefined || local.affected === batchSize) return local;
      const retirement = await createTypeOrmWebhookSecretRetirementRepository(dataSource).run({
        batchSize: batchSize - local.affected,
        secrets: options.webhookSecrets,
        signal: input.signal,
      });
      return Object.freeze({
        affected: local.affected + retirement.affected,
        hasMore: retirement.hasMore,
      });
    },
  });
}
