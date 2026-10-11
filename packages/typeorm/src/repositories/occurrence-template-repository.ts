import { createHash } from "node:crypto";

import {
  StableError,
  addLocalDays,
  createOccurrenceTemplateRevision,
  localDateIsoWeekday,
  localDateTimeForInstant,
  requireTrustedOrganizationId,
  resolveLocalDateTime,
  type OccurrenceTemplateRevision,
  type OccurrenceTemplateStore,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import { occurrenceEntityName, type OccurrenceRecord } from "../entities/occurrence.js";
import { occurrenceTemplateEntityName, type OccurrenceTemplateRecord } from "../entities/occurrence-template.js";
import { occurrenceTemplateMaterializationEntityName, type OccurrenceTemplateMaterializationRecord } from "../entities/occurrence-template-materialization.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { serviceOfferingEntityName, type ServiceOfferingRecord } from "../entities/service-offering.js";
import { readDatabaseTime } from "./database-time.js";
import { runInTransaction, runSqliteImmediateTransaction } from "./transaction.js";

function positive(value: unknown, label: string, maximum: number) {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) throw new TypeError(`${label} is invalid.`);
  return value as number;
}

function transaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
  isolation: "READ COMMITTED" | "SERIALIZABLE" = "SERIALIZABLE",
) {
  return dataSource.options.type === "better-sqlite3"
    ? runSqliteImmediateTransaction(dataSource, operation)
    : runInTransaction(dataSource, operation, isolation);
}

function fromRow(row: OccurrenceTemplateRecord): OccurrenceTemplateRevision {
  return createOccurrenceTemplateRevision({
    organizationId: row.organizationId,
    occurrenceTemplateId: row.occurrenceTemplateId,
    revision: Number(row.revision),
    serviceOfferingId: row.serviceOfferingId,
    scopeNodeId: row.scopeNodeId,
    timeZone: row.timeZone,
    firstLocalDate: row.firstLocalDate,
    effectiveLocalDate: row.effectiveLocalDate,
    localStartTime: row.localStartTime,
    durationMinutes: Number(row.durationMinutes),
    intervalWeeks: Number(row.intervalWeeks),
    weekdays: JSON.parse(row.weekdays) as number[],
    capacity: row.capacityState === "UNLIMITED" ? { state: "UNLIMITED" } : { state: "FINITE", value: Number(row.capacity) },
    lifecycleState: row.lifecycleState,
  });
}

function daysBetween(left: string, right: string) {
  return Math.floor((Date.parse(`${right}T00:00:00.000Z`) - Date.parse(`${left}T00:00:00.000Z`)) / 86_400_000);
}

function isScheduled(row: OccurrenceTemplateRecord, localDate: string) {
  const days = daysBetween(row.firstLocalDate, localDate);
  if (days < 0 || Math.floor(days / 7) % Number(row.intervalWeeks) !== 0) return false;
  const weekdays = JSON.parse(row.weekdays) as number[];
  return weekdays.includes(localDateIsoWeekday(localDate));
}

function identity(row: OccurrenceTemplateRecord, localDate: string, instant: string) {
  return `${localDate}T${row.localStartTime}@${instant}`;
}

function occurrenceId(row: OccurrenceTemplateRecord, recurrenceIdentity: string) {
  return `ot_${createHash("sha256").update(`${row.organizationId}\0${row.occurrenceTemplateId}\0${row.revision}\0${recurrenceIdentity}`).digest("hex").slice(0, 48)}`;
}

async function nextEligible(
  manager: EntityManager,
  row: OccurrenceTemplateRecord,
  startLocalDate: string,
  afterMilliseconds: number,
) {
  let localDate = startLocalDate;
  for (let offset = 0; offset <= 370; offset += 1) {
    if (isScheduled(row, localDate)) {
      const instants = resolveLocalDateTime({
        localDate,
        localTime: row.localStartTime,
        timeZone: row.timeZone,
      });
      for (const instant of instants) {
        if (new Date(instant).getTime() <= afterMilliseconds) continue;
        const recurrenceIdentity = identity(row, localDate, instant);
        const existing = await manager.getRepository<OccurrenceTemplateMaterializationRecord>(
          occurrenceTemplateMaterializationEntityName,
        ).findOneBy({
          organizationId: row.organizationId,
          occurrenceTemplateId: row.occurrenceTemplateId,
          revision: Number(row.revision),
          recurrenceIdentity,
        });
        if (existing === null) {
          return Object.freeze({ instant, localDate, recurrenceIdentity });
        }
      }
    }
    localDate = addLocalDays(localDate, 1);
  }
  throw new TypeError("Occurrence template has no resolvable future instant.");
}

function targetInvalid() {
  return new StableError("OCCURRENCE_TEMPLATE_TARGET_INVALID", "The occurrence template target is not an active fixed-occurrence offering and scope.");
}

async function hasActiveFixedOccurrenceTarget(
  manager: EntityManager,
  target: Readonly<{
    organizationId: string;
    serviceOfferingId: string;
    scopeNodeId: string;
  }>,
) {
  let offeringQuery = manager.getRepository<ServiceOfferingRecord>(
    serviceOfferingEntityName,
  ).createQueryBuilder("offering").where({
    organizationId: target.organizationId,
    serviceOfferingId: target.serviceOfferingId,
  });
  if (manager.connection.options.type !== "better-sqlite3") {
    offeringQuery = offeringQuery.setLock("pessimistic_write");
  }
  const offering = await offeringQuery.getOne();
  let scopeQuery = manager.getRepository<{ state: string }>(
    scopeNodeEntityName,
  ).createQueryBuilder("scope").where({
    organizationId: target.organizationId,
    scopeNodeId: target.scopeNodeId,
  });
  if (manager.connection.options.type !== "better-sqlite3") {
    scopeQuery = scopeQuery.setLock("pessimistic_write");
  }
  const scope = await scopeQuery.getOne();
  return offering !== null
    && offering.state === "ACTIVE"
    && offering.inventoryMode === "FIXED_OCCURRENCE"
    && offering.scopeNodeId === target.scopeNodeId
    && scope !== null
    && scope.state === "ACTIVE";
}

export function createTypeOrmOccurrenceTemplateRepository(dataSource: DataSource): OccurrenceTemplateStore {
  if (!dataSource.isInitialized) throw new TypeError("The supplied DataSource must be initialized.");
  return Object.freeze<OccurrenceTemplateStore>({
    async createRevision(context, supplied) {
      const organizationId = requireTrustedOrganizationId(context);
      const input = createOccurrenceTemplateRevision(supplied);
      if (organizationId !== input.organizationId || input.lifecycleState !== "PUBLISHED") throw targetInvalid();
      return transaction(dataSource, async (manager) => {
        let query = manager.getRepository<OccurrenceTemplateRecord>(occurrenceTemplateEntityName)
          .createQueryBuilder("template")
          .where({ organizationId, occurrenceTemplateId: input.occurrenceTemplateId })
          .orderBy("template.revision", "DESC");
        if (dataSource.options.type !== "better-sqlite3") {
          query = query.setLock("pessimistic_write");
        }
        const previous = await query.getOne();
        if (!await hasActiveFixedOccurrenceTarget(manager, input)) {
          throw targetInvalid();
        }
        if ((previous === null && input.revision !== 1) || (previous !== null && input.revision !== Number(previous.revision) + 1)) {
          throw new StableError("OCCURRENCE_TEMPLATE_REVISION_CONFLICT", "Occurrence template revisions must increase monotonically.");
        }
        if (previous !== null) {
          const cutoff = previous.cursorLocalDate ?? previous.effectiveLocalDate;
          if (input.effectiveLocalDate <= cutoff) throw new StableError("OCCURRENCE_TEMPLATE_REVISION_OVERLAP", "A new occurrence template revision must begin after the prior materialized cutoff.");
        }
        const now = await readDatabaseTime(manager);
        if (previous !== null) {
          await manager.getRepository<OccurrenceTemplateRecord>(occurrenceTemplateEntityName).update(
            { organizationId, occurrenceTemplateId: input.occurrenceTemplateId, revision: Number(previous.revision) },
            { lifecycleState: "RETIRED", updatedAt: now },
          );
        }
        const provisional: OccurrenceTemplateRecord = {
          ...input,
          weekdays: JSON.stringify(input.weekdays),
          capacityState: input.capacity.state,
          capacity: input.capacity.state === "FINITE" ? input.capacity.value : null,
          cursorLocalDate: null,
          nextMaterializeAt: now,
          createdAt: now,
          updatedAt: now,
        };
        const currentLocalDate = localDateTimeForInstant({
          instant: now.toISOString(),
          timeZone: input.timeZone,
        }).localDate;
        const next = await nextEligible(
          manager,
          provisional,
          input.effectiveLocalDate > currentLocalDate
            ? input.effectiveLocalDate
            : currentLocalDate,
          now.getTime(),
        );
        const row: OccurrenceTemplateRecord = {
          ...provisional,
          nextMaterializeAt: new Date(next.instant),
        };
        await manager.getRepository<OccurrenceTemplateRecord>(occurrenceTemplateEntityName).insert(row);
        return fromRow(row);
      });
    },

    materialize(input) {
      const batchSize = positive(input.batchSize, "Occurrence materialization batch size", 100);
      const forwardWindowSeconds = positive(input.forwardWindowSeconds, "Occurrence forward window", 366 * 86_400);
      return transaction(dataSource, async (manager) => {
        const now = await readDatabaseTime(manager);
        const targetMilliseconds = now.getTime() + forwardWindowSeconds * 1_000;
        let query = manager.getRepository<OccurrenceTemplateRecord>(occurrenceTemplateEntityName)
          .createQueryBuilder("template")
          .where("template.lifecycleState = :state AND template.nextMaterializeAt <= :target", {
            state: "PUBLISHED",
            target: new Date(targetMilliseconds),
          })
          .orderBy("template.nextMaterializeAt", "ASC")
          .addOrderBy("template.organizationId", "ASC")
          .addOrderBy("template.occurrenceTemplateId", "ASC")
          .addOrderBy("template.revision", "ASC")
          .take(batchSize);
        if (dataSource.options.type !== "better-sqlite3") {
          query = query.setLock("pessimistic_write").setOnLocked("skip_locked");
        }
        const templates = await query.getMany();
        let affected = 0;
        let hasMore = false;
        for (const row of templates) {
          if (!await hasActiveFixedOccurrenceTarget(manager, row)) {
            await manager.getRepository<OccurrenceTemplateRecord>(
              occurrenceTemplateEntityName,
            ).update(
              {
                organizationId: row.organizationId,
                occurrenceTemplateId: row.occurrenceTemplateId,
                revision: Number(row.revision),
              },
              { lifecycleState: "RETIRED", updatedAt: now },
            );
            continue;
          }
          const currentLocalDate = localDateTimeForInstant({
            instant: now.toISOString(),
            timeZone: row.timeZone,
          }).localDate;
          let startLocalDate = row.cursorLocalDate === null
            ? row.effectiveLocalDate
            : addLocalDays(row.cursorLocalDate, 1);
          if (startLocalDate < currentLocalDate) startLocalDate = currentLocalDate;
          let cursor = row.cursorLocalDate;
          let afterMilliseconds = now.getTime();
          let next = await nextEligible(manager, row, startLocalDate, afterMilliseconds);
          while (
            new Date(next.instant).getTime() <= targetMilliseconds
            && affected < batchSize
          ) {
              const id = occurrenceId(row, next.recurrenceIdentity);
              const startAt = new Date(next.instant);
              const occurrence: OccurrenceRecord = {
                organizationId: row.organizationId,
                occurrenceId: id,
                serviceOfferingId: row.serviceOfferingId,
                scopeNodeId: row.scopeNodeId,
                startAt,
                endAt: new Date(startAt.getTime() + Number(row.durationMinutes) * 60_000),
                timeZone: row.timeZone,
                state: "PUBLISHED",
                capacityState: row.capacityState,
                capacity: row.capacityState === "FINITE" ? Number(row.capacity) : null,
                reservedQuantity: row.capacityState === "FINITE" ? 0 : null,
              };
              await manager.getRepository<OccurrenceRecord>(occurrenceEntityName).insert(occurrence);
              await manager.getRepository<OccurrenceTemplateMaterializationRecord>(occurrenceTemplateMaterializationEntityName).insert({
                organizationId: row.organizationId,
                occurrenceTemplateId: row.occurrenceTemplateId,
                revision: Number(row.revision),
                recurrenceIdentity: next.recurrenceIdentity,
                localDate: next.localDate,
                occurrenceId: id,
                materializedAt: now,
              });
              affected += 1;
              const resolved = resolveLocalDateTime({
                localDate: next.localDate,
                localTime: row.localStartTime,
                timeZone: row.timeZone,
              });
              const linked = await manager.getRepository<OccurrenceTemplateMaterializationRecord>(
                occurrenceTemplateMaterializationEntityName,
              ).countBy({
                organizationId: row.organizationId,
                occurrenceTemplateId: row.occurrenceTemplateId,
                revision: Number(row.revision),
                localDate: next.localDate,
              });
              if (linked === resolved.length) cursor = next.localDate;
              afterMilliseconds = startAt.getTime();
              startLocalDate = next.localDate;
              next = await nextEligible(manager, row, startLocalDate, afterMilliseconds);
          }
          if (new Date(next.instant).getTime() <= targetMilliseconds) hasMore = true;
          await manager.getRepository<OccurrenceTemplateRecord>(occurrenceTemplateEntityName).update(
            { organizationId: row.organizationId, occurrenceTemplateId: row.occurrenceTemplateId, revision: Number(row.revision) },
            { cursorLocalDate: cursor, nextMaterializeAt: new Date(next.instant), updatedAt: now },
          );
          if (affected >= batchSize) { hasMore = true; break; }
        }
        return Object.freeze({ affected, hasMore });
      }, "READ COMMITTED");
    },
  });
}
