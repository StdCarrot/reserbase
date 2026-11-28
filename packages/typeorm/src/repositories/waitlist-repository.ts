import {
  StableError,
  claimWaitlistPromotion,
  createFixedOccurrenceWaitlistTarget,
  createOnDemandWaitlistTarget,
  createWaitlistEntry,
  requireCreatedWaitlistEntry,
  requireCreatedWaitlistLeaveCompareAndSetInput,
  requireCreatedWaitlistPromotionClaimByIdInput,
  requireCreatedWaitlistPromotionClaimInput,
  requireCreatedWaitlistPromotionCompleteInput,
  requireCreatedWaitlistPromotionExpireInput,
  requireIdentifier,
  requireTrustedOrganizationId,
  type TrustedOrganizationContext,
  type WaitlistEntry,
  type WaitlistLeaveCompareAndSetInput,
  type WaitlistPromotionClaimByIdInput,
  type WaitlistPromotionClaimInput,
  type WaitlistPromotionClaimResult,
  type WaitlistPromotionCompleteInput,
  type WaitlistPromotionExpireInput,
  type WaitlistRepository,
  type WaitlistTarget,
} from "@reserbase/core";
import {
  IsNull,
  type DataSource,
  type EntityManager,
  type SelectQueryBuilder,
} from "typeorm";

import {
  bookingEntityName,
  type BookingRecord,
} from "../entities/booking.js";
import {
  bookingSeriesEntityName,
  type BookingSeriesRecord,
} from "../entities/booking-series.js";
import {
  occurrenceEntityName,
  type OccurrenceRecord,
} from "../entities/occurrence.js";
import { resourcePoolEntityName } from "../entities/resource-pool.js";
import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import { resourceEntityName } from "../entities/resource.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import {
  waitlistEntryEntityName,
  type WaitlistEntryRecord,
} from "../entities/waitlist-entry.js";
import { readDatabaseTime } from "./database-time.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import {
  requireActiveTransactionManager,
  runSqliteImmediateTransaction,
} from "./transaction.js";

type Actor = Readonly<{ organizationId: string; principalId: string }>;

function requireActor(context: TrustedOrganizationContext): Actor {
  const organizationId = requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw tenantRecordNotFound();
  }
  return Object.freeze({
    organizationId,
    principalId: requireIdentifier(context.principal.principalId),
  });
}

function waitlistNotAvailable() {
  return new StableError(
    "WAITLIST_NOT_AVAILABLE",
    "The requested inventory target does not support a waitlist.",
  );
}

function runWaitlistTransaction<T>(
  dataSource: DataSource,
  suppliedManager: EntityManager | undefined,
  operation: (manager: EntityManager) => Promise<T>,
) {
  if (suppliedManager !== undefined) {
    return operation(requireActiveTransactionManager(dataSource, suppliedManager));
  }
  return dataSource.options.type === "better-sqlite3"
    ? runSqliteImmediateTransaction(dataSource, operation)
    : dataSource.transaction(operation);
}

function locksRows(manager: EntityManager) {
  return manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
}

function preferencesJson(target: WaitlistTarget) {
  return JSON.stringify(
    target.kind === "ON_DEMAND" ? target.resourcePreferences : [],
  );
}

function targetRowFields(target: WaitlistTarget) {
  return target.kind === "FIXED_OCCURRENCE"
    ? Object.freeze({
        serviceOfferingId: target.serviceOfferingId,
        scopeNodeId: target.scopeNodeId,
        targetKind: target.kind,
        occurrenceId: target.occurrenceId,
        bookingSeriesId: target.bookingSeriesId,
        recurrenceId: target.recurrenceId,
        startAt: null,
        endAt: null,
        timeZone: null,
        resourcePreferences: "[]",
      })
    : Object.freeze({
        serviceOfferingId: target.serviceOfferingId,
        scopeNodeId: target.scopeNodeId,
        targetKind: target.kind,
        occurrenceId: null,
        bookingSeriesId: null,
        recurrenceId: null,
        startAt: new Date(target.startInstant),
        endAt: new Date(target.endInstant),
        timeZone: target.timeZone,
        resourcePreferences: preferencesJson(target),
      });
}

function recordFor(entry: WaitlistEntry): WaitlistEntryRecord {
  const target = targetRowFields(entry.target);
  return Object.freeze({
    organizationId: entry.organizationId,
    waitlistEntryId: entry.waitlistEntryId,
    createdByPrincipalId: entry.createdByPrincipalId,
    ...target,
    quantity: entry.quantity,
    promotionPolicy: entry.promotionPolicy,
    state: entry.state,
    eligibilityStatus: entry.eligibility.status,
    eligibilityReason: entry.eligibility.status === "INELIGIBLE"
      ? entry.eligibility.reason
      : null,
    offerExpiresAt: entry.offerExpiresAt === null
      ? null
      : new Date(entry.offerExpiresAt),
    promotionClaimId: entry.promotionClaim?.claimId ?? null,
    promotionClaimedAt: entry.promotionClaim === null
      ? null
      : new Date(entry.promotionClaim.claimedAt),
    createdAt: new Date(entry.createdAt),
    updatedAt: new Date(entry.updatedAt),
  });
}

function parseResourcePreferences(value: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new TypeError("Stored waitlist preferences are invalid.", {
      cause: error,
    });
  }
  return parsed;
}

function targetFor(row: WaitlistEntryRecord): WaitlistTarget {
  if (row.targetKind === "FIXED_OCCURRENCE") {
    return createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: row.serviceOfferingId,
      scopeNodeId: row.scopeNodeId,
      occurrenceId: row.occurrenceId as string,
      bookingSeriesId: row.bookingSeriesId,
      recurrenceId: row.recurrenceId,
      capacityState: "FINITE",
    });
  }
  if (row.targetKind === "ON_DEMAND") {
    return createOnDemandWaitlistTarget({
      kind: "ON_DEMAND",
      serviceOfferingId: row.serviceOfferingId,
      scopeNodeId: row.scopeNodeId,
      startInstant: (row.startAt as Date).toISOString(),
      endInstant: (row.endAt as Date).toISOString(),
      timeZone: row.timeZone as string,
      resourcePreferences: parseResourcePreferences(
        row.resourcePreferences,
      ) as never,
    });
  }
  throw new TypeError("Stored waitlist target kind is invalid.");
}

function entryFor(row: WaitlistEntryRecord): WaitlistEntry {
  return createWaitlistEntry({
    organizationId: row.organizationId,
    waitlistEntryId: row.waitlistEntryId,
    createdByPrincipalId: row.createdByPrincipalId,
    target: targetFor(row),
    quantity: row.quantity,
    promotionPolicy: row.promotionPolicy,
    state: row.state,
    eligibility: row.eligibilityStatus === "ELIGIBLE"
      ? { status: "ELIGIBLE" }
      : {
          status: "INELIGIBLE",
          reason: row.eligibilityReason as string,
        },
    offerExpiresAt: row.offerExpiresAt?.toISOString() ?? null,
    promotionClaim: row.promotionClaimId === null
      ? null
      : {
          claimId: row.promotionClaimId,
          claimedAt: (row.promotionClaimedAt as Date).toISOString(),
        },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

async function requireStoredTarget(
  manager: EntityManager,
  organizationId: string,
  target: WaitlistTarget,
  allowHistoricalMember = false,
) {
  const offering = await manager.getRepository(serviceOfferingEntityName)
    .findOneBy({
      organizationId,
      serviceOfferingId: target.serviceOfferingId,
    });
  if (
    offering === null
    || offering.scopeNodeId !== target.scopeNodeId
    || offering.state !== "ACTIVE"
    || (target.kind === "FIXED_OCCURRENCE"
      ? offering.inventoryMode !== "FIXED_OCCURRENCE"
      : offering.inventoryMode !== "ON_DEMAND")
  ) {
    throw tenantRecordNotFound();
  }
  if (target.kind === "ON_DEMAND") {
    for (const preference of target.resourcePreferences) {
      const entityName = preference.targetKind === "RESOURCE"
        ? resourceEntityName
        : resourcePoolEntityName;
      const identifierProperty = preference.targetKind === "RESOURCE"
        ? "resourceId"
        : "resourcePoolId";
      const exists = await manager.getRepository(entityName).existsBy({
        organizationId,
        [identifierProperty]: preference.targetId,
        state: "ACTIVE",
      });
      if (!exists) {
        throw tenantRecordNotFound();
      }
    }
    return;
  }
  const occurrence = await manager.getRepository(occurrenceEntityName)
    .findOneBy({
      organizationId,
      occurrenceId: target.occurrenceId,
    }) as OccurrenceRecord | null;
  if (
    occurrence === null
    || occurrence.serviceOfferingId !== target.serviceOfferingId
    || occurrence.scopeNodeId !== target.scopeNodeId
    || occurrence.state !== "PUBLISHED"
  ) {
    throw tenantRecordNotFound();
  }
  if (occurrence.capacityState !== "FINITE") {
    throw waitlistNotAvailable();
  }
  if (target.bookingSeriesId !== null) {
    const series = await manager.getRepository(bookingSeriesEntityName)
      .findOneBy({
        organizationId,
        bookingSeriesId: target.bookingSeriesId,
      }) as BookingSeriesRecord | null;
    if (
      series === null
      || series.serviceOfferingId !== target.serviceOfferingId
      || series.scopeNodeId !== target.scopeNodeId
      || (!allowHistoricalMember && (
        (target.recurrenceId as string) < series.firstRecurrenceId
        || (target.recurrenceId as string) > series.lastRecurrenceId
      ))
    ) {
      throw tenantRecordNotFound();
    }
    const bookingQuery = manager.getRepository<BookingRecord>(bookingEntityName)
      .createQueryBuilder("booking")
      .where({
        organizationId,
        bookingSeriesId: target.bookingSeriesId,
        recurrenceId: target.recurrenceId,
        occurrenceId: target.occurrenceId,
        serviceOfferingId: target.serviceOfferingId,
        scopeNodeId: target.scopeNodeId,
      });
    if (!allowHistoricalMember) {
      bookingQuery.andWhere("booking.status IN (:...capacityBearingStatuses)", {
        capacityBearingStatuses: ["HOLD", "PENDING", "CONFIRMED"],
      });
    }
    if (locksRows(manager)) {
      bookingQuery.setLock("pessimistic_read");
    }
    if (await bookingQuery.getOne() === null) {
      throw tenantRecordNotFound();
    }
  }
}

function applyTargetWhere(
  query: SelectQueryBuilder<WaitlistEntryRecord>,
  target: WaitlistTarget,
  seriesRelease: boolean,
) {
  query.andWhere("entry.serviceOfferingId = :serviceOfferingId", {
    serviceOfferingId: target.serviceOfferingId,
  }).andWhere("entry.scopeNodeId = :scopeNodeId", {
    scopeNodeId: target.scopeNodeId,
  }).andWhere("entry.targetKind = :targetKind", {
    targetKind: target.kind,
  });
  if (target.kind === "FIXED_OCCURRENCE") {
    query.andWhere("entry.occurrenceId = :occurrenceId", {
      occurrenceId: target.occurrenceId,
    });
    if (target.bookingSeriesId === null) {
      query.andWhere("entry.bookingSeriesId IS NULL")
        .andWhere("entry.recurrenceId IS NULL");
    } else if (seriesRelease) {
      const historicalMember = query.subQuery()
        .select("1")
        .from(bookingEntityName, "member")
        .where("member.organizationId = entry.organizationId")
        .andWhere("member.bookingSeriesId = entry.bookingSeriesId")
        .andWhere("member.recurrenceId = entry.recurrenceId")
        .andWhere("member.occurrenceId = entry.occurrenceId")
        .andWhere("member.serviceOfferingId = entry.serviceOfferingId")
        .andWhere("member.scopeNodeId = entry.scopeNodeId")
        .getQuery();
      query.andWhere(`((entry.bookingSeriesId = :bookingSeriesId AND EXISTS ${historicalMember})`
        + " OR (entry.bookingSeriesId IS NULL AND entry.recurrenceId IS NULL))", {
        bookingSeriesId: target.bookingSeriesId,
      });
    } else {
      query.andWhere("entry.bookingSeriesId = :bookingSeriesId", {
        bookingSeriesId: target.bookingSeriesId,
      }).andWhere("entry.recurrenceId = :recurrenceId", {
        recurrenceId: target.recurrenceId,
      });
    }
  } else {
    query.andWhere("entry.startAt = :startAt", {
      startAt: new Date(target.startInstant),
    }).andWhere("entry.endAt = :endAt", {
      endAt: new Date(target.endInstant),
    }).andWhere("entry.timeZone = :timeZone", {
      timeZone: target.timeZone,
    });
  }
  return query;
}

async function onDemandTargetsOverlap(
  manager: EntityManager,
  organizationId: string,
  candidate: Extract<WaitlistTarget, { kind: "ON_DEMAND" }>,
  released: Extract<WaitlistTarget, { kind: "ON_DEMAND" }>,
) {
  for (const left of candidate.resourcePreferences) {
    for (const right of released.resourcePreferences) {
      if (left.targetKind === right.targetKind && left.targetId === right.targetId) {
        return true;
      }
      const resourcePoolId = left.targetKind === "RESOURCE_POOL"
        ? left.targetId
        : right.targetKind === "RESOURCE_POOL" ? right.targetId : null;
      const resourceId = left.targetKind === "RESOURCE"
        ? left.targetId
        : right.targetKind === "RESOURCE" ? right.targetId : null;
      if (
        resourcePoolId !== null
        && resourceId !== null
        && await manager.getRepository(resourcePoolMembershipEntityName).existsBy({
          organizationId,
          resourcePoolId,
          resourceId,
        })
      ) return true;
    }
  }
  return false;
}

function validateClaimInput(input: WaitlistPromotionClaimInput) {
  return requireCreatedWaitlistPromotionClaimInput(input);
}

async function claimCandidate(
  manager: EntityManager,
  actor: Actor,
  input: ReturnType<typeof validateClaimInput>,
  waitlistEntryId: string | null,
  releasedSeats?: number,
): Promise<WaitlistPromotionClaimResult | null> {
  await requireStoredTarget(manager, actor.organizationId, input.target, releasedSeats !== undefined);
  let query = manager.getRepository<WaitlistEntryRecord>(waitlistEntryEntityName)
    .createQueryBuilder("entry")
    .where("entry.organizationId = :organizationId", {
      organizationId: actor.organizationId,
    })
    .andWhere("entry.state = 'WAITING'")
    .andWhere("entry.promotionClaimId IS NULL")
    .andWhere("(entry.eligibilityStatus = 'ELIGIBLE' OR ("
      + "entry.eligibilityStatus = 'INELIGIBLE' AND "
      + "entry.eligibilityReason = :partySizeReason))", {
      partySizeReason: "PARTY_SIZE_EXCEEDS_AVAILABLE_CAPACITY",
    });
  query = applyTargetWhere(query, input.target, releasedSeats !== undefined);
  if (waitlistEntryId === null) {
    query.andWhere("entry.promotionPolicy <> 'MANUAL'");
  } else {
    query.andWhere("entry.waitlistEntryId = :waitlistEntryId", {
      waitlistEntryId,
    }).andWhere("entry.promotionPolicy = 'MANUAL'");
  }
  query.orderBy("entry.createdAt", "ASC")
    .addOrderBy("entry.waitlistEntryId", "ASC");
  if (locksRows(manager)) {
    query.setLock("pessimistic_write");
  }
  const storedRows = await query.getMany() as WaitlistEntryRecord[];
  const rows: WaitlistEntryRecord[] = [];
  for (const row of storedRows) {
    if (input.target.kind !== "ON_DEMAND") {
      rows.push(row);
      continue;
    }
    const candidate = targetFor(row);
    if (
      candidate.kind === "ON_DEMAND"
      && await onDemandTargetsOverlap(
        manager,
        actor.organizationId,
        candidate,
        input.target,
      )
    ) rows.push(row);
  }
  const now = await readDatabaseTime(manager);
  const repository = manager.getRepository<WaitlistEntryRecord>(
    waitlistEntryEntityName,
  );
  for (const row of rows) {
    if (row.quantity > input.availableQuantity) {
      if (row.eligibilityStatus === "ELIGIBLE") {
        await repository.update({
          organizationId: actor.organizationId,
          waitlistEntryId: row.waitlistEntryId,
          state: "WAITING",
          eligibilityStatus: "ELIGIBLE",
          promotionClaimId: IsNull(),
        }, {
          eligibilityStatus: "INELIGIBLE",
          eligibilityReason: "PARTY_SIZE_EXCEEDS_AVAILABLE_CAPACITY",
          updatedAt: now,
        });
      }
      continue;
    }
    if (releasedSeats !== undefined && row.quantity > releasedSeats) continue;
    let eligibleRow = row;
    if (row.eligibilityStatus === "INELIGIBLE") {
      const eligibilityUpdate = await repository.update({
        organizationId: actor.organizationId,
        waitlistEntryId: row.waitlistEntryId,
        state: "WAITING",
        eligibilityStatus: "INELIGIBLE",
        eligibilityReason: "PARTY_SIZE_EXCEEDS_AVAILABLE_CAPACITY",
        promotionClaimId: IsNull(),
      }, {
        eligibilityStatus: "ELIGIBLE",
        eligibilityReason: null,
        updatedAt: now,
      });
      if (eligibilityUpdate.affected !== 1) {
        continue;
      }
      eligibleRow = Object.freeze({
        ...row,
        eligibilityStatus: "ELIGIBLE" as const,
        eligibilityReason: null,
        updatedAt: now,
      });
    }
    const result = await repository.update({
      organizationId: actor.organizationId,
      waitlistEntryId: row.waitlistEntryId,
      state: "WAITING",
      eligibilityStatus: "ELIGIBLE",
      promotionClaimId: IsNull(),
    }, {
      promotionClaimId: input.claimId,
      promotionClaimedAt: now,
      updatedAt: now,
    });
    if (result.affected !== 1) {
      continue;
    }
    return claimWaitlistPromotion(entryFor(eligibleRow), {
      claimId: input.claimId,
      claimedAt: now.toISOString(),
    });
  }
  return null;
}

interface TypeOrmWaitlistRepository extends WaitlistRepository {
  claimNextAfterSeriesRelease(
    context: TrustedOrganizationContext,
    input: WaitlistPromotionClaimInput,
    releasedSeats: number,
  ): Promise<WaitlistPromotionClaimResult | null>;
}

export function createTypeOrmWaitlistRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): TypeOrmWaitlistRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const readManager = suppliedManager === undefined
    ? dataSource.manager
    : requireActiveTransactionManager(dataSource, suppliedManager);
  return Object.freeze<TypeOrmWaitlistRepository>({
    async insert(context, suppliedEntry) {
      const actor = requireActor(context);
      const entry = requireCreatedWaitlistEntry(suppliedEntry);
      if (
        entry.organizationId !== actor.organizationId
        || entry.createdByPrincipalId !== actor.principalId
      ) {
        throw tenantRecordNotFound();
      }
      return runWaitlistTransaction(dataSource, suppliedManager, async (manager) => {
        await requireStoredTarget(manager, actor.organizationId, entry.target);
        try {
          await manager.getRepository<WaitlistEntryRecord>(
            waitlistEntryEntityName,
          ).insert(
            recordFor(entry),
          );
        } catch (error) {
          normalizeForeignKeyFailure(error);
        }
        return entry;
      });
    },

    async findById(context, waitlistEntryId) {
      const actor = requireActor(context);
      const row = await readManager.getRepository<WaitlistEntryRecord>(
        waitlistEntryEntityName,
      )
        .findOneBy({
          organizationId: actor.organizationId,
          waitlistEntryId: requireIdentifier(waitlistEntryId),
        }) as WaitlistEntryRecord | null;
      return row === null ? null : entryFor(row);
    },

    async claimNext(context, suppliedInput) {
      const actor = requireActor(context);
      const input = validateClaimInput(suppliedInput);
      return runWaitlistTransaction(
        dataSource,
        suppliedManager,
        (manager) => claimCandidate(manager, actor, input, null),
      );
    },

    async claimNextAfterSeriesRelease(context, suppliedInput, releasedSeats) {
      const actor = requireActor(context);
      const input = validateClaimInput(suppliedInput);
      if (
        input.target.kind !== "FIXED_OCCURRENCE"
        || input.target.bookingSeriesId === null
        || !Number.isSafeInteger(releasedSeats)
        || releasedSeats < 1
      ) {
        throw new TypeError("Fixed-occurrence series release is invalid.");
      }
      return runWaitlistTransaction(
        dataSource,
        suppliedManager,
        (manager) => claimCandidate(manager, actor, input, null, releasedSeats),
      );
    },

    async claimById(context, suppliedInput: WaitlistPromotionClaimByIdInput) {
      const actor = requireActor(context);
      const input = requireCreatedWaitlistPromotionClaimByIdInput(suppliedInput);
      const waitlistEntryId = input.waitlistEntryId;
      return runWaitlistTransaction(
        dataSource,
        suppliedManager,
        (manager) => claimCandidate(
          manager,
          actor,
          input,
          waitlistEntryId,
        ),
      );
    },

    async completePromotion(
      context,
      suppliedInput: WaitlistPromotionCompleteInput,
    ) {
      const actor = requireActor(context);
      const input = requireCreatedWaitlistPromotionCompleteInput(suppliedInput);
      const entry = input.completedEntry;
      if (entry.organizationId !== actor.organizationId) {
        throw tenantRecordNotFound();
      }
      const result = await readManager.getRepository<WaitlistEntryRecord>(
        waitlistEntryEntityName,
      ).update({
        organizationId: actor.organizationId,
        waitlistEntryId: entry.waitlistEntryId,
        state: "WAITING",
        promotionClaimId: input.expectedClaimId,
      }, {
        state: entry.state,
        offerExpiresAt: entry.offerExpiresAt === null
          ? null
          : new Date(entry.offerExpiresAt),
        updatedAt: new Date(entry.updatedAt),
      });
      return result.affected === 1 ? entry : null;
    },

    async expirePromotion(
      context,
      suppliedInput: WaitlistPromotionExpireInput,
    ) {
      const actor = requireActor(context);
      const input = requireCreatedWaitlistPromotionExpireInput(suppliedInput);
      const entry = input.expiredEntry;
      if (entry.organizationId !== actor.organizationId) {
        throw tenantRecordNotFound();
      }
      const result = await readManager.getRepository<WaitlistEntryRecord>(
        waitlistEntryEntityName,
      ).update({
        organizationId: actor.organizationId,
        waitlistEntryId: entry.waitlistEntryId,
        state: "OFFERED",
        offerExpiresAt: new Date(input.expectedOfferExpiresAt),
      }, {
        state: "EXPIRED",
        offerExpiresAt: null,
        updatedAt: new Date(entry.updatedAt),
      });
      return result.affected === 1 ? entry : null;
    },

    async compareAndSetRemoved(
      context,
      suppliedInput: WaitlistLeaveCompareAndSetInput,
    ) {
      const actor = requireActor(context);
      const input = requireCreatedWaitlistLeaveCompareAndSetInput(suppliedInput);
      const entry = input.removedEntry;
      if (
        entry.organizationId !== actor.organizationId
        || entry.createdByPrincipalId !== actor.principalId
      ) {
        throw tenantRecordNotFound();
      }
      const result = await readManager.getRepository<WaitlistEntryRecord>(
        waitlistEntryEntityName,
      ).update({
        organizationId: actor.organizationId,
        waitlistEntryId: entry.waitlistEntryId,
        createdByPrincipalId: actor.principalId,
        state: input.expectedState,
        updatedAt: new Date(input.expectedUpdatedAt),
      }, {
        state: "REMOVED",
        offerExpiresAt: null,
        updatedAt: new Date(entry.updatedAt),
      });
      return result.affected === 1 ? entry : null;
    },
  });
}
