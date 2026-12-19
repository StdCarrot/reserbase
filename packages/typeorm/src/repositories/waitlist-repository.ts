import { createHash } from "node:crypto";

import {
  StableError,
  claimWaitlistPromotion,
  createFixedOccurrenceWaitlistTarget,
  createOrganizationOperationScope,
  createOnDemandWaitlistTarget,
  createWaitlistEntry,
  expireBookingHold,
  requireCreatedWaitlistEntry,
  requireCreatedWaitlistLeaveCompareAndSetInput,
  requireCreatedWaitlistPromotionClaimByIdInput,
  requireCreatedWaitlistPromotionClaimInput,
  requireCreatedWaitlistPromotionCompleteInput,
  requireCreatedWaitlistPromotionExpireInput,
  requireIdentifier,
  requireTrustedOrganizationId,
  withdrawBookingHold,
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
import { createTypeOrmBookingCommandSourceRepository } from "./booking-command-source-repository.js";
import { createTypeOrmBookingTransitionRepository } from "./booking-transition-repository.js";
import { createTypeOrmAuditRepository } from "./audit-repository.js";
import { readDatabaseTime } from "./database-time.js";
import { expiredHoldsCanCoverShortage } from "./fixed-hold-capacity.js";
import { FixedHoldReclamationRace } from "./inventory-retry.js";
import { appendWaitlistPromotionForReleasedBooking } from "./waitlist-inventory-release.js";
import { createTypeOrmOutboxRepository } from "./outbox-repository.js";
import { applyWaitlistResourceReleaseWhere } from "./waitlist-resource-partitions.js";
import { waitlistEntryIdForBooking, waitlistOfferBookingId } from "./waitlist-offer-booking.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import {
  requireActiveTransactionManager,
  runDatabaseOperation,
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

type WaitlistCandidateCursor = Pick<WaitlistEntry, "createdAt" | "waitlistEntryId">;
type FixedWaitlistTarget = Extract<WaitlistTarget, { kind: "FIXED_OCCURRENCE" }>;

const candidateConflictReasons = new Set([
  "INVENTORY_CAPACITY_CONFLICT",
  "OCCURRENCE_NOT_ELIGIBLE",
  "RESOURCE_ASSIGNMENT_CONFLICT",
  "SCHEDULE_NOT_AVAILABLE",
  "TENANT_RECORD_NOT_FOUND",
]);
const permanentCandidateIneligibility = "WAITLIST_PARTICIPANT_INELIGIBLE";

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
  query.andWhere("entry.targetKind = :targetKind", { targetKind: target.kind });
  query.andWhere("entry.serviceOfferingId = :serviceOfferingId", { serviceOfferingId: target.serviceOfferingId })
    .andWhere("entry.scopeNodeId = :scopeNodeId", { scopeNodeId: target.scopeNodeId });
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
    query.andWhere("entry.startAt < :endAt", {
      endAt: new Date(target.endInstant),
    }).andWhere("entry.endAt > :startAt", {
      startAt: new Date(target.startInstant),
    });
  }
  return query;
}

async function waitlistResourcePreferencesOverlap(
  manager: EntityManager,
  organizationId: string,
  candidate: Extract<WaitlistTarget, { kind: "ON_DEMAND" }>["resourcePreferences"],
  released: Extract<WaitlistTarget, { kind: "ON_DEMAND" }>["resourcePreferences"],
) {
  if (candidate.length === 0 || released.length === 0) {
    return true;
  }
  for (const left of candidate) {
    for (const right of released) {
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

async function* candidateRows(
  query: SelectQueryBuilder<WaitlistEntryRecord>,
  after: WaitlistCandidateCursor | undefined,
) {
  const pageSize = 100;
  let cursor = after;
  for (;;) {
    const batch = query.clone().take(pageSize);
    if (cursor !== undefined) {
      batch.andWhere("(entry.createdAt > :afterDate OR (entry.createdAt = :afterDate AND entry.waitlistEntryId > :afterId))", {
        afterDate: new Date(cursor.createdAt), afterId: cursor.waitlistEntryId,
      });
    }
    const rows = await batch.getMany();
    yield* rows;
    if (rows.length < pageSize) return;
    const last = rows.at(-1)!;
    cursor = { createdAt: last.createdAt.toISOString(), waitlistEntryId: last.waitlistEntryId };
  }
}

async function retryFixedPromotionIfReclaimable(
  manager: EntityManager,
  organizationId: string,
  target: FixedWaitlistTarget,
  quantity: number,
): Promise<void> {
  const occurrence = await manager.getRepository<OccurrenceRecord>(occurrenceEntityName).findOneBy({
    organizationId,
    occurrenceId: target.occurrenceId,
    serviceOfferingId: target.serviceOfferingId,
    scopeNodeId: target.scopeNodeId,
    capacityState: "FINITE",
    state: "PUBLISHED",
  });
  if (occurrence !== null && await expiredHoldsCanCoverShortage(manager, occurrence, quantity)) {
    throw new FixedHoldReclamationRace();
  }
}

async function claimCandidate(
  manager: EntityManager,
  actor: Actor,
  input: ReturnType<typeof validateClaimInput>,
  waitlistEntryId: string | null,
  retryFixedHoldReclamation: boolean,
  releasedSeats?: number,
  after?: WaitlistCandidateCursor,
  resourceRelease = false,
): Promise<WaitlistPromotionClaimResult | null> {
  if (!resourceRelease) await requireStoredTarget(manager, actor.organizationId, input.target, releasedSeats !== undefined);
  let query = manager.getRepository<WaitlistEntryRecord>(waitlistEntryEntityName)
    .createQueryBuilder("entry")
    .where("entry.organizationId = :organizationId", {
      organizationId: actor.organizationId,
    })
    .andWhere("entry.state = 'WAITING'")
    .andWhere("entry.promotionClaimId IS NULL")
    .andWhere("(entry.eligibilityStatus = 'ELIGIBLE' OR ("
      + "entry.eligibilityStatus = 'INELIGIBLE' AND "
      + "entry.eligibilityReason IN (:...recheckReasons)))", {
      recheckReasons: ["PARTY_SIZE_EXCEEDS_AVAILABLE_CAPACITY", ...candidateConflictReasons],
    });
  query = resourceRelease && input.target.kind === "ON_DEMAND"
    ? applyWaitlistResourceReleaseWhere(query, input.target)
    : applyTargetWhere(query, input.target, releasedSeats !== undefined);
  if (waitlistEntryId === null) {
    query.andWhere("entry.promotionPolicy <> 'MANUAL'");
  } else {
    query.andWhere("entry.waitlistEntryId = :waitlistEntryId", {
      waitlistEntryId,
    }).andWhere("entry.promotionPolicy = 'MANUAL'");
  }
  query.orderBy("entry.createdAt", "ASC")
    .addOrderBy("entry.waitlistEntryId", "ASC");
  const now = await readDatabaseTime(manager);
  const repository = manager.getRepository<WaitlistEntryRecord>(
    waitlistEntryEntityName,
  );
  for await (const row of candidateRows(query, after)) {
    if (input.target.kind === "ON_DEMAND") {
      const candidate = targetFor(row);
      if (candidate.kind !== "ON_DEMAND" || !await waitlistResourcePreferencesOverlap(
        manager, actor.organizationId, candidate.resourcePreferences, input.target.resourcePreferences,
      )) continue;
    }
    if (row.quantity > input.availableQuantity) {
      if (row.eligibilityStatus === "ELIGIBLE") {
        const update = await repository.update({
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
        if (update.affected !== 1) continue;
      }
      if (retryFixedHoldReclamation && input.target.kind === "FIXED_OCCURRENCE"
        && (releasedSeats === undefined || row.quantity <= releasedSeats)) {
        await retryFixedPromotionIfReclaimable(manager, actor.organizationId, input.target, row.quantity);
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
        eligibilityReason: row.eligibilityReason ?? IsNull(),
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
  insertConfigured(context: TrustedOrganizationContext, entry: WaitlistEntry): Promise<WaitlistEntry>;
  findById(
    context: TrustedOrganizationContext,
    waitlistEntryId: string,
    options?: Readonly<{ lockForUpdate?: boolean }>,
  ): Promise<WaitlistEntry | null>;
  acceptOffer(
    context: TrustedOrganizationContext,
    waitlistEntryId: string,
    expectedExpiry: string,
    acceptedAt: string,
  ): Promise<boolean>;
  claimNext(
    context: TrustedOrganizationContext,
    input: WaitlistPromotionClaimInput,
    after?: WaitlistCandidateCursor,
  ): Promise<WaitlistPromotionClaimResult | null>;
  retryFixedPromotionIfReclaimable(
    context: TrustedOrganizationContext,
    target: FixedWaitlistTarget,
    quantity: number,
  ): Promise<void>;
  recordIneligibleClaim(
    context: TrustedOrganizationContext,
    waitlistEntryId: string,
    claimId: string,
    error: unknown,
  ): Promise<boolean>;
  claimNextAfterSeriesRelease(
    context: TrustedOrganizationContext,
    input: WaitlistPromotionClaimInput,
    releasedSeats: number,
    after?: WaitlistCandidateCursor,
  ): Promise<WaitlistPromotionClaimResult | null>;
  claimNextAfterResourceRelease(
    context: TrustedOrganizationContext,
    input: WaitlistPromotionClaimInput,
    after?: WaitlistCandidateCursor,
  ): Promise<WaitlistPromotionClaimResult | null>;
}

export function createTypeOrmWaitlistRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
  options: Readonly<{ retryFixedHoldReclamation?: boolean }> = {},
): TypeOrmWaitlistRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const readManager = suppliedManager === undefined
    ? dataSource.manager
    : requireActiveTransactionManager(dataSource, suppliedManager);
  const retryFixedHoldReclamation = options.retryFixedHoldReclamation === true;
  const write = <T>(operation: (manager: EntityManager) => Promise<T>) => (
    suppliedManager === undefined
      ? runDatabaseOperation(dataSource, () => operation(dataSource.manager))
      : operation(requireActiveTransactionManager(dataSource, suppliedManager))
  );
  function insertEntry(
    context: TrustedOrganizationContext,
    suppliedEntry: WaitlistEntry,
    useOfferingPolicy: boolean,
  ) {
    const actor = requireActor(context);
    const entry = requireCreatedWaitlistEntry(suppliedEntry);
    if (entry.organizationId !== actor.organizationId || entry.createdByPrincipalId !== actor.principalId) {
      throw tenantRecordNotFound();
    }
    return runWaitlistTransaction(dataSource, suppliedManager, async (manager) => {
      await requireStoredTarget(manager, actor.organizationId, entry.target);
      let persisted = entry;
      if (useOfferingPolicy) {
        const source = await createTypeOrmBookingCommandSourceRepository(dataSource, manager).load(
          createOrganizationOperationScope(context),
          {
            serviceOfferingId: entry.target.serviceOfferingId,
            occurrenceId: entry.target.kind === "FIXED_OCCURRENCE" ? entry.target.occurrenceId : null,
            requestedResourceIds: [],
          },
        );
        const policy = source.resolvedPolicies.find(({ policyKey }) => policyKey === "waitlist");
        const mode = policy?.state === "VALUE" ? policy.value : "FIFO_HOLD";
        if (policy?.state === "DISABLED" || (mode !== "FIFO_HOLD" && mode !== "AUTO_CONFIRM" && mode !== "MANUAL")) {
          throw waitlistNotAvailable();
        }
        persisted = createWaitlistEntry({ ...entry, promotionPolicy: mode });
      }
      try {
        await manager.getRepository<WaitlistEntryRecord>(waitlistEntryEntityName).insert(recordFor(persisted));
      } catch (error) {
        normalizeForeignKeyFailure(error);
      }
      return persisted;
    });
  }
  return Object.freeze<TypeOrmWaitlistRepository>({
    async insert(context, entry) {
      return insertEntry(context, entry, false);
    },

    async insertConfigured(context, entry) {
      return insertEntry(context, entry, true);
    },

    async findById(context, waitlistEntryId, options) {
      const actor = requireActor(context);
      const manager = options?.lockForUpdate
        ? requireActiveTransactionManager(dataSource, readManager)
        : readManager;
      const row = await manager.getRepository<WaitlistEntryRecord>(
        waitlistEntryEntityName,
      )
        .findOne({
          where: {
            organizationId: actor.organizationId,
            waitlistEntryId: requireIdentifier(waitlistEntryId),
          },
          lock: options?.lockForUpdate && locksRows(manager)
            ? { mode: "pessimistic_write" }
            : undefined,
        });
      return row === null ? null : entryFor(row);
    },

    async claimNext(context, suppliedInput, after) {
      const actor = requireActor(context);
      const input = validateClaimInput(suppliedInput);
      return runWaitlistTransaction(
        dataSource,
        suppliedManager,
        (manager) => claimCandidate(manager, actor, input, null, retryFixedHoldReclamation, undefined, after),
      );
    },

    async retryFixedPromotionIfReclaimable(context, target, quantity) {
      const actor = requireActor(context);
      const manager = requireActiveTransactionManager(dataSource, readManager);
      await retryFixedPromotionIfReclaimable(manager, actor.organizationId, target, quantity);
    },

    async claimNextAfterSeriesRelease(context, suppliedInput, releasedSeats, after) {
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
        (manager) => claimCandidate(manager, actor, input, null, retryFixedHoldReclamation, releasedSeats, after),
      );
    },

    async claimNextAfterResourceRelease(context, suppliedInput, after) {
      const actor = requireActor(context);
      const input = validateClaimInput(suppliedInput);
      if (input.target.kind !== "ON_DEMAND" || input.target.resourcePreferences.length === 0) {
        throw new TypeError("On-demand resource release is invalid.");
      }
      return runWaitlistTransaction(dataSource, suppliedManager, (manager) => (
        claimCandidate(manager, actor, input, null, false, undefined, after, true)
      ));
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
          retryFixedHoldReclamation,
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
      const result = await write((manager) => manager.getRepository<WaitlistEntryRecord>(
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
      }));
      return result.affected === 1 ? entry : null;
    },

    async recordIneligibleClaim(context, waitlistEntryId, claimId, error) {
      if (!(error instanceof StableError)
        || (error.code !== permanentCandidateIneligibility && !candidateConflictReasons.has(error.code))) return false;
      const actor = requireActor(context);
      const manager = requireActiveTransactionManager(dataSource, readManager);
      const result = await manager.getRepository<WaitlistEntryRecord>(waitlistEntryEntityName).update({
        organizationId: actor.organizationId,
        waitlistEntryId,
        state: "WAITING",
        promotionClaimId: claimId,
      }, {
        eligibilityStatus: "INELIGIBLE",
        eligibilityReason: error.code,
        promotionClaimId: null,
        promotionClaimedAt: null,
        updatedAt: await readDatabaseTime(manager),
      });
      return result.affected === 1;
    },

    async acceptOffer(context, waitlistEntryId, expectedExpiry, acceptedAt) {
      const actor = requireActor(context);
      const manager = requireActiveTransactionManager(dataSource, readManager);
      const result = await manager.getRepository<WaitlistEntryRecord>(
        waitlistEntryEntityName,
      ).update({
        organizationId: actor.organizationId,
        waitlistEntryId: requireIdentifier(waitlistEntryId),
        createdByPrincipalId: actor.principalId,
        state: "OFFERED",
        offerExpiresAt: new Date(expectedExpiry),
      }, {
        state: "PROMOTED",
        offerExpiresAt: null,
        updatedAt: new Date(acceptedAt),
      });
      return result.affected === 1;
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
      const result = await write((manager) => manager.getRepository<WaitlistEntryRecord>(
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
      }));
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
      return runWaitlistTransaction(dataSource, suppliedManager, async (manager) => {
        const bookings = createTypeOrmBookingTransitionRepository(dataSource, manager);
        const bookingId = waitlistOfferBookingId(actor.organizationId, entry.waitlistEntryId);
        const current = input.expectedState === "OFFERED" ? await bookings.findById(context, bookingId) : null;
        const result = await manager.getRepository<WaitlistEntryRecord>(waitlistEntryEntityName).update({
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
        if (result.affected !== 1) return null;
        if (current?.status === "HOLD" && current.holdExpiresInstant !== null
          && current.createdByPrincipalId === actor.principalId && waitlistEntryIdForBooking(current) === entry.waitlistEntryId) {
          const now = (await readDatabaseTime(manager, { wallClock: true })).toISOString();
          const expired = now >= current.holdExpiresInstant;
          const closed = await bookings.apply(context, expired ? expireBookingHold(current, now)
            : withdrawBookingHold(current, actor.principalId, now));
          const eventType = expired ? "booking.hold.expired" : "booking.cancelled";
          const eventId = createHash("sha256").update(`waitlist-withdrawal:${bookingId}`).digest("hex");
          const payload = { previousStatus: current.status, status: closed.status };
          await createTypeOrmAuditRepository(dataSource, manager).append(context, {
            auditEntryId: eventId, action: eventType, target: { type: "booking", id: bookingId }, changeSummary: payload,
          });
          await createTypeOrmOutboxRepository(dataSource, manager).append({
            schemaVersion: 1, eventId, eventType,
            scope: { kind: "ORGANIZATION", organizationId: actor.organizationId },
            aggregate: { type: "booking", id: bookingId }, payload,
            jobId: "delivery.booking-domain-event", attemptLimit: 8,
          });
          await appendWaitlistPromotionForReleasedBooking(dataSource, manager, current, eventId);
        }
        return entry;
      });
    },
  });
}
