import {
  createSchedule,
  requireCreatedSchedule,
  requireCreatedScheduleOwnerReference,
  requireTrustedOrganizationId,
  type Schedule,
  type ScheduleOwnerReference,
  type ScheduleRepository,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  scheduleExceptionEntityName,
  type ScheduleExceptionRecord,
} from "../entities/schedule-exception.js";
import {
  scheduleRuleEntityName,
  type ScheduleRuleRecord,
} from "../entities/schedule-rule.js";
import { resourceEntityName } from "../entities/resource.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { repositoryTransactionAccess, runInTransaction } from "./transaction.js";

async function lockOwnerAndSchedule(
  manager: EntityManager,
  organizationId: string,
  owner: ScheduleOwnerReference,
) {
  const lockRows = manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
  const ownerQuery = manager.getRepository(
    owner.kind === "RESOURCE" ? resourceEntityName : serviceOfferingEntityName,
  ).createQueryBuilder("owner").where({
    organizationId,
    [owner.kind === "RESOURCE" ? "resourceId" : "serviceOfferingId"]:
      owner.ownerId,
  });
  if (lockRows) {
    ownerQuery.setLock("pessimistic_write");
  }
  if (await ownerQuery.getOne() === null) {
    throw tenantRecordNotFound();
  }
  const scheduleQuery = manager.getRepository(scheduleRuleEntityName)
    .createQueryBuilder("schedule")
    .where({
      organizationId,
      ownerKind: owner.kind,
      ownerId: owner.ownerId,
    });
  if (lockRows) {
    scheduleQuery.setLock("pessimistic_write");
  }
  await scheduleQuery.getOne();
}

function scheduleRuleRecord(
  organizationId: string,
  owner: ScheduleOwnerReference,
  schedule: Schedule,
): ScheduleRuleRecord {
  return Object.freeze({
    organizationId,
    ownerKind: owner.kind,
    ownerId: owner.ownerId,
    timeZone: schedule.timeZone,
    rules: JSON.stringify(schedule.rules),
    startIncrementMinutes: schedule.startIncrementMinutes,
    durationKind: schedule.duration.kind,
    durationMinutes: schedule.duration.kind === "FIXED"
      ? schedule.duration.minutes
      : null,
    minimumDurationMinutes: schedule.duration.kind === "RANGE"
      ? schedule.duration.minimumMinutes
      : null,
    maximumDurationMinutes: schedule.duration.kind === "RANGE"
      ? schedule.duration.maximumMinutes
      : null,
    durationIncrementMinutes: schedule.duration.kind === "RANGE"
      ? schedule.duration.incrementMinutes
      : null,
    setupBufferMinutes: schedule.setupBufferMinutes,
    cleanupBufferMinutes: schedule.cleanupBufferMinutes,
    leadTimeMinutes: schedule.leadTimeMinutes,
    bookingHorizonMinutes: schedule.bookingHorizonMinutes,
  });
}

function parseArray(value: string, label: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new TypeError(`${label} must contain valid JSON.`, { cause: error });
  }
  if (!Array.isArray(parsed)) {
    throw new TypeError(`${label} must contain a JSON array.`);
  }
  return parsed;
}

export async function findSchedule(
  manager: EntityManager,
  organizationId: string,
  owner: ScheduleOwnerReference,
): Promise<Schedule | null> {
  const where = {
    organizationId,
    ownerKind: owner.kind,
    ownerId: owner.ownerId,
  };
  const row = await manager.getRepository(scheduleRuleEntityName).findOneBy(where);
  if (row === null) {
    return null;
  }
  const record = row as unknown as ScheduleRuleRecord;
  const exceptions = await manager.getRepository(scheduleExceptionEntityName)
    .find({ where, order: { localDate: "ASC" } });
  return createSchedule({
    timeZone: record.timeZone,
    rules: parseArray(record.rules, "Stored schedule rules") as never,
    exceptions: exceptions.map((exception) => {
      const stored = exception as unknown as ScheduleExceptionRecord;
      return {
        localDate: stored.localDate,
        intervals: parseArray(
          stored.intervals,
          "Stored schedule exception intervals",
        ),
      };
    }) as never,
    startIncrementMinutes: record.startIncrementMinutes,
    duration: record.durationKind === "FIXED"
      ? { kind: "FIXED", minutes: record.durationMinutes as number }
      : {
          kind: "RANGE",
          minimumMinutes: record.minimumDurationMinutes as number,
          maximumMinutes: record.maximumDurationMinutes as number,
          incrementMinutes: record.durationIncrementMinutes as number,
        },
    setupBufferMinutes: record.setupBufferMinutes,
    cleanupBufferMinutes: record.cleanupBufferMinutes,
    leadTimeMinutes: record.leadTimeMinutes,
    bookingHorizonMinutes: record.bookingHorizonMinutes,
  });
}

export function runScheduleReadInTransaction<T>(
  dataSource: DataSource,
  read: (manager: EntityManager) => Promise<T>,
): Promise<T> {
  const isolation = dataSource.options.type === "postgres"
    || dataSource.options.type === "mysql"
    ? "REPEATABLE READ"
    : undefined;
  return runInTransaction(dataSource, read, isolation);
}

export function createTypeOrmScheduleRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): ScheduleRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return Object.freeze<ScheduleRepository>({
    async find(context, suppliedOwner) {
      const organizationId = requireTrustedOrganizationId(context);
      const owner = requireCreatedScheduleOwnerReference(suppliedOwner);
      const read = (manager: EntityManager) => findSchedule(manager, organizationId, owner);
      return suppliedManager === undefined
        ? runScheduleReadInTransaction(dataSource, read)
        : access.read(read);
    },
    async replace(context, suppliedOwner, suppliedSchedule) {
      const organizationId = requireTrustedOrganizationId(context);
      const owner = requireCreatedScheduleOwnerReference(suppliedOwner);
      const schedule = requireCreatedSchedule(suppliedSchedule);
      try {
        return await access.write(async (manager) => {
          await lockOwnerAndSchedule(manager, organizationId, owner);
          const where = {
            organizationId,
            ownerKind: owner.kind,
            ownerId: owner.ownerId,
          };
          await manager.getRepository(scheduleExceptionEntityName).delete(where);
          await manager.getRepository(scheduleRuleEntityName).upsert(
            scheduleRuleRecord(organizationId, owner, schedule),
            ["organizationId", "ownerKind", "ownerId"],
          );
          if (schedule.exceptions.length > 0) {
            await manager.getRepository(scheduleExceptionEntityName).insert(
              schedule.exceptions.map((exception) => ({
                ...where,
                localDate: exception.localDate,
                intervals: JSON.stringify(exception.intervals),
              } satisfies ScheduleExceptionRecord)),
            );
          }
          const stored = await findSchedule(manager, organizationId, owner);
          if (stored === null) {
            throw new TypeError("Stored schedule could not be reloaded.");
          }
          return stored;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
  });
}
