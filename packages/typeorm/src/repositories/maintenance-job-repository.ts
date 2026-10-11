import { createHash } from "node:crypto";

import {
  createAuditAppendInput,
  expireBookingHold,
  requireIdentifier,
  requireOrganizationContext,
  type MaintenanceBatchResult,
  type MaintenanceJobStore,
} from "@reserbase/core";
import { LessThanOrEqual, type DataSource, type EntityManager } from "typeorm";

import { auditEntryEntityName, type AuditEntryRecord } from "../entities/audit-entry.js";
import { bookingEntityName, type BookingRecord } from "../entities/booking.js";
import { calendarSyncChangeEntityName, type CalendarSyncChangeRecord } from "../entities/calendar-sync-change.js";
import { idempotencyRecordEntityName, type IdempotencyRecordRow } from "../entities/idempotency-record.js";
import { systemAuditEntryEntityName, type SystemAuditEntryRecord } from "../entities/system-audit-entry.js";
import { systemIdempotencyRecordEntityName, type SystemIdempotencyRecordRow } from "../entities/system-idempotency-record.js";
import { readDatabaseTime } from "./database-time.js";
import { createTypeOrmAuditRepository } from "./audit-repository.js";
import { createTypeOrmBookingTransitionRepository } from "./booking-transition-repository.js";
import { createTypeOrmOccurrenceTemplateRepository } from "./occurrence-template-repository.js";
import { createTypeOrmOutboxRepository } from "./outbox-repository.js";
import { runInTransaction } from "./transaction.js";

const MAX_BATCH = 100;
const MAX_RETENTION = 10 * 366 * 24 * 3_600;
const EXPIRED_HOLD_JOB_ID = "maintenance.expired-hold-cleanup";
const EXPIRED_HOLD_EVENT_TYPE = "booking.hold.expired";

export interface TypeOrmMaintenanceJobRepositoryOptions {
  readonly actorPrincipalId: string;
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
  return Object.freeze<MaintenanceJobStore>({
    expireBookingHolds(input) {
      const batchSize = integer(input.batchSize, "Expired-hold batch size", MAX_BATCH);
      return transaction(dataSource, async (manager) => {
        const now = await readDatabaseTime(manager);
        const rows = await manager.getRepository<BookingRecord>(bookingEntityName)
          .createQueryBuilder("booking")
          .where("booking.status = :status", { status: "HOLD" })
          .andWhere("booking.holdExpiresAt <= :now", { now })
          .orderBy("booking.holdExpiresAt", "ASC")
          .addOrderBy("booking.organizationId", "ASC")
          .addOrderBy("booking.bookingId", "ASC")
          .take(batchSize)
          .getMany();
        let affected = 0;
        for (const row of rows) {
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
            continue;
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
            requestId: `maintenance-expire-${eventId}`,
          });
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
          affected += 1;
        }
        await transactionProbe?.({
          jobId: EXPIRED_HOLD_JOB_ID,
          phase: "BEFORE_COMMIT",
        });
        return result(affected, batchSize);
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
        const affected = await deleteRows(manager, calendarSyncChangeEntityName, rows, (row) => ({ organizationId: row.organizationId, principalId: row.principalId, sequence: row.sequence }));
        return result(affected, batchSize);
      });
    },

    deleteAuditAndIdempotencyRecords(input) {
      const batchSize = integer(input.batchSize, "Retention batch size", MAX_BATCH);
      const auditRetentionSeconds = integer(input.auditRetentionSeconds, "Audit retention", MAX_RETENTION);
      const idempotencyRetentionSeconds = integer(input.idempotencyRetentionSeconds, "Idempotency retention", MAX_RETENTION);
      return transaction(dataSource, async (manager) => {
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
        }
        return result(affected, batchSize);
      });
    },
  });
}
