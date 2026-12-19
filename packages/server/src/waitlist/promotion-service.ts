import { createHash } from "node:crypto";

import {
  StableError,
  completeWaitlistPromotion,
  createAuditAppendInput,
  createOrganizationOperationScope,
  createWaitlistPromotionClaimByIdInput,
  createWaitlistPromotionClaimInput,
  createWaitlistPromotionCompleteInput,
  requireCreatedWaitlistTarget,
  requireIdentifier,
  releaseBookingHold,
  requireOrganizationContext,
  startBooking,
  type ApplicationResult,
  type BookingCommandSourceSnapshot,
  type JsonCompatibleValue,
  type TrustedOrganizationContext,
  type WaitlistEntry,
  type WaitlistTarget,
} from "@reserbase/core";
import {
  createTypeOrmAuditRepository,
  createTypeOrmBookingCommandSourceRepository,
  createTypeOrmBookingTransitionRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmOutboxRepository,
  createTypeOrmWaitlistRepository,
  expireFixedOccurrenceHoldsInTransaction,
  readDatabaseTime,
  requireLiveBookingParticipant,
  requireScopedOperationPermission,
  retryInventoryTransaction,
  runTypeOrmBookingTransitionTransaction,
  waitlistOfferBookingId,
} from "@reserbase/typeorm";
import type { DataSource, EntityManager } from "typeorm";

import {
  preparePublicBookingExtension,
  preparePublicBookingStartInput,
  type PublicBookingCreationPreparation,
} from "../bookings/booking-service.js";
import { recordMetric } from "../diagnostics/metrics.js";
import { createIdempotencyService } from "../idempotency/idempotency-service.js";
import { createPublicBookingCreateCommand } from "../operations/commands/booking-command.js";
import type { PublicResourceSelection } from "../operations/commands/booking-command.js";
import { createPublicMutationExecutor } from "../operations/public-mutation-executor.js";
import { appendWaitlistPromotionTargetRequest } from "./promotion-outbox.js";

export const WAITLIST_PROMOTION_HOLD_MINUTES = 15 as const;

export interface WaitlistPromoteInput {
  readonly idempotencyKey: string;
  readonly target?: WaitlistTarget;
  readonly waitlistEntryId?: string;
}

export interface WaitlistAcceptInput {
  readonly waitlistEntryId: string;
  readonly idempotencyKey: string;
}

export interface WaitlistPromotionService {
  accept(context: TrustedOrganizationContext, input: WaitlistAcceptInput): Promise<ApplicationResult>;
  promote(
    context: TrustedOrganizationContext,
    input: WaitlistPromoteInput,
    releasedSeats?: number,
    releasedResources?: number,
  ): Promise<ApplicationResult>;
}

function stableId(label: string, ...parts: readonly string[]) {
  const hash = createHash("sha256");
  hash.update(`${label.length}:${label}`);
  for (const part of parts) hash.update(`${part.length}:${part}`);
  return hash.digest("hex");
}

function idempotencyKey(value: unknown) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > 512
  ) {
    throw new TypeError("Waitlist mutation requires an idempotency key.");
  }
  return value.normalize("NFC").trim();
}

function promotionInput(value: WaitlistPromoteInput) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Waitlist promotion input is invalid.");
  }
  const keys = Object.keys(value);
  if (
    keys.some((key) => !["idempotencyKey", "target", "waitlistEntryId"].includes(key))
    || (value.target === undefined) === (value.waitlistEntryId === undefined)
  ) {
    throw new TypeError(
      "Waitlist promotion requires exactly one target or entry identifier.",
    );
  }
  return Object.freeze({
    idempotencyKey: idempotencyKey(value.idempotencyKey),
    ...(value.target === undefined
      ? { waitlistEntryId: requireIdentifier(value.waitlistEntryId) }
      : { target: requireCreatedWaitlistTarget(value.target) }),
  });
}

function entryContext(
  context: TrustedOrganizationContext,
  entry: WaitlistEntry,
) {
  return requireOrganizationContext({
    principal: {
      kind: "principal",
      principalId: entry.createdByPrincipalId,
    },
    organizationId: context.organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `waitlist-promotion:${entry.waitlistEntryId}`,
  });
}

function requestedResourceIds(target: WaitlistTarget) {
  return Object.freeze(target.kind === "ON_DEMAND"
    ? target.resourcePreferences.flatMap((preference) => (
        preference.targetKind === "RESOURCE" ? [preference.targetId] : []
      ))
    : []);
}

function resourceSelections(
  target: WaitlistTarget,
  source: BookingCommandSourceSnapshot,
): readonly PublicResourceSelection[] {
  if (target.kind !== "ON_DEMAND") return Object.freeze([]);
  return Object.freeze(source.resourceRequirements.flatMap<PublicResourceSelection>(
    (requirement) => {
    const resource = target.resourcePreferences.find((preference) => (
      preference.targetKind === "RESOURCE"
      && (
        (requirement.targetKind === "RESOURCE"
          && requirement.targetId === preference.targetId)
        || requirement.eligibleResourceIds.includes(preference.targetId)
      )
    ));
    if (resource !== undefined) {
      return [{
        requirementId: requirement.resourceRequirementId,
        targetKind: "RESOURCE" as const,
        targetId: resource.targetId,
      }];
    }
    const pool = target.resourcePreferences.find((preference) => (
      preference.targetKind === "RESOURCE_POOL"
      && requirement.targetKind === "RESOURCE_POOL"
      && requirement.targetId === preference.targetId
    ));
    return pool === undefined ? [] : [{
      requirementId: requirement.resourceRequirementId,
      targetKind: "RESOURCE_POOL" as const,
      targetId: pool.targetId,
    }];
    },
  ));
}

async function availableQuantity(
  manager: EntityManager,
  organizationId: string,
  target: WaitlistTarget,
) {
  if (target.kind === "ON_DEMAND") return Number.MAX_SAFE_INTEGER;
  const occurrence = await manager.getRepository("ReserbaseOccurrence")
    .findOneBy({ organizationId, occurrenceId: target.occurrenceId }) as Readonly<{
      capacity: number | null;
      capacityState: string;
      organizationId: string;
      reservedQuantity: number | null;
    }> | null;
  if (
    occurrence === null
    || occurrence.capacityState !== "FINITE"
    || occurrence.capacity === null
    || occurrence.reservedQuantity === null
  ) return 0;
  return Math.max(0, occurrence.capacity - occurrence.reservedQuantity);
}

function publicPayload(input: Readonly<{
  bookingId: string;
  bookingStatus: string;
  entry: WaitlistEntry;
}>): JsonCompatibleValue {
  return Object.freeze({
    bookingId: input.bookingId,
    bookingStatus: input.bookingStatus,
    state: input.entry.state,
    waitlistEntryId: input.entry.waitlistEntryId,
    offerExpiresAt: input.entry.offerExpiresAt,
  });
}

async function reserveCandidate(
  dataSource: DataSource,
  manager: EntityManager,
  context: TrustedOrganizationContext,
  entry: WaitlistEntry,
  requestKey: string,
  prepare: PublicBookingCreationPreparation | undefined,
) {
  const target = entry.target;
  const customerContext = entryContext(context, entry);
  const customerScope = createOrganizationOperationScope(customerContext);
  await requireLiveBookingParticipant(manager, customerScope);
  const source = await createTypeOrmBookingCommandSourceRepository(
    dataSource,
    manager,
  ).load(customerScope, {
    serviceOfferingId: target.serviceOfferingId,
    occurrenceId: target.kind === "FIXED_OCCURRENCE"
      ? target.occurrenceId
      : null,
    requestedResourceIds: requestedResourceIds(target),
  });
  const selections = resourceSelections(target, source);
  const command = createPublicBookingCreateCommand({
    serviceOfferingId: target.serviceOfferingId,
    requestedTime: target.kind === "FIXED_OCCURRENCE"
      ? { kind: "FIXED_OCCURRENCE", occurrenceId: target.occurrenceId }
      : {
          kind: "ON_DEMAND",
          startInstant: target.startInstant,
          endInstant: target.endInstant,
          timeZone: target.timeZone,
        },
    partySize: entry.quantity,
    participantIds: [],
    resourceSelections: selections,
    idempotencyKey: requestKey,
  });
  const bookingId = waitlistOfferBookingId(context.organizationId, entry.waitlistEntryId);
  const extension = await preparePublicBookingExtension({
    prepare,
    context: customerContext,
    manager,
    offering: source.offering,
    extensionData: command.extensionData,
  });
  const prepared = preparePublicBookingStartInput(
    customerContext,
    command,
    source,
    bookingId,
  );
  const shouldOffer = entry.promotionPolicy === "FIFO_HOLD"
    || prepared.unmetRequirements.length > 0;
  const completedAt = source.databaseTime;
  const offerExpiresAt = shouldOffer
    ? new Date(
        new Date(completedAt).getTime()
        + WAITLIST_PROMOTION_HOLD_MINUTES * 60_000,
      ).toISOString()
    : null;
  const booking = await createTypeOrmBookingTransitionRepository(
    dataSource,
    manager,
  ).apply(customerContext, startBooking({
    ...prepared,
    externalIdentifiers: extension?.externalIdentifiers ?? prepared.externalIdentifiers,
    holdExpiresInstant: offerExpiresAt,
    metadata: {
      waitlistEntryId: entry.waitlistEntryId,
    },
  }), { deriveResourceTimeZones: true, retryFixedHoldReclamation: target.kind === "FIXED_OCCURRENCE" });
  await extension?.persist(booking.bookingId);
  return { booking, bookingId, completedAt, offerExpiresAt };
}

export function createWaitlistPromotionService(config: Readonly<{
  dataSource: DataSource;
  preparePublicCreation?: PublicBookingCreationPreparation;
}>): WaitlistPromotionService {
  if (
    typeof config !== "object"
    || config === null
    || !config.dataSource?.isInitialized
  ) {
    throw new TypeError("Waitlist promotion service configuration is invalid.");
  }
  const dataSource = config.dataSource;
  return Object.freeze<WaitlistPromotionService>({
    accept(context, supplied) {
      const input = Object.freeze({
        waitlistEntryId: requireIdentifier(supplied.waitlistEntryId),
        idempotencyKey: idempotencyKey(supplied.idempotencyKey),
      });
      return retryInventoryTransaction(() => runTypeOrmBookingTransitionTransaction(
        dataSource,
        async (manager) => {
          const scope = createOrganizationOperationScope(context);
          const executor = createPublicMutationExecutor({
            idempotency: createIdempotencyService({
              store: createTypeOrmIdempotencyRepository(dataSource, manager),
            }),
          });
          return executor.execute(scope, {
            operationId: "waitlist.accept",
            idempotencyKey: input.idempotencyKey,
            requestValue: input,
            async run() {
              const waitlist = createTypeOrmWaitlistRepository(dataSource, manager);
              const entry = await waitlist.findById(context, input.waitlistEntryId);
              if (entry === null || scope.principal.kind !== "principal"
                || entry.createdByPrincipalId !== scope.principal.principalId) {
                throw new StableError("TENANT_RECORD_NOT_FOUND", "The requested record was not found.");
              }
              const bookingId = waitlistOfferBookingId(context.organizationId, entry.waitlistEntryId);
              const bookings = createTypeOrmBookingTransitionRepository(dataSource, manager);
              const booking = await bookings.findById(context, bookingId);
              // Booking and inventory locks precede the offer lock, as in expiry and withdrawal.
              const offer = await waitlist.findById(context, entry.waitlistEntryId, { lockForUpdate: true });
              const now = (await readDatabaseTime(manager, { wallClock: true })).toISOString();
              if (offer?.state !== "OFFERED" || offer.offerExpiresAt === null
                || offer.createdByPrincipalId !== entry.createdByPrincipalId
                || booking?.status !== "HOLD" || booking.createdByPrincipalId !== entry.createdByPrincipalId
                || booking.holdExpiresInstant !== offer.offerExpiresAt || now >= offer.offerExpiresAt
                || !await waitlist.acceptOffer(context, offer.waitlistEntryId, offer.offerExpiresAt, now)) {
                throw new StableError("WAITLIST_PROMOTION_CONFLICT", "The waitlist offer is unavailable.");
              }
              const accepted = await bookings.apply(context, releaseBookingHold(booking, now));
              const eventId = stableId("waitlist-accepted", context.organizationId, entry.waitlistEntryId);
              const payload = {
                bookingId,
                bookingStatus: accepted.status,
                state: "PROMOTED",
                waitlistEntryId: entry.waitlistEntryId,
                offerExpiresAt: null,
              } as const;
              await createTypeOrmAuditRepository(dataSource, manager).append(context, createAuditAppendInput({
                auditEntryId: eventId,
                action: "waitlist.promoted",
                target: { type: "waitlist-entry", id: entry.waitlistEntryId },
                changeSummary: payload,
              }));
              await createTypeOrmOutboxRepository(dataSource, manager).append({
                schemaVersion: 1,
                eventId,
                eventType: "waitlist.promoted",
                scope: { kind: "ORGANIZATION", organizationId: context.organizationId },
                aggregate: { type: "booking", id: bookingId },
                payload,
                jobId: "delivery.booking-domain-event",
                attemptLimit: 8,
              });
              return { category: "VALUE", payload };
            },
          });
        },
      ));
    },
    promote(context, supplied, releasedSeats, releasedResources) {
      const input = promotionInput(supplied);
      if (releasedResources !== undefined && (!("target" in input) || input.target?.kind !== "ON_DEMAND"
        || releasedSeats !== undefined || !Number.isSafeInteger(releasedResources) || releasedResources < 1)) {
        throw new TypeError("On-demand resource release is invalid.");
      }
      if (releasedSeats !== undefined && (!("target" in input)
        || input.target?.kind !== "FIXED_OCCURRENCE"
        || input.target.bookingSeriesId === null
        || !Number.isSafeInteger(releasedSeats)
        || releasedSeats < 1)) {
        throw new TypeError("Fixed-occurrence series release is invalid.");
      }
      return retryInventoryTransaction(() => (
        runTypeOrmBookingTransitionTransaction(dataSource, async (manager) => {
          let outcome: "NO_CANDIDATE" | "OFFERED" | "PROMOTED" | undefined;
          const operationScope = createOrganizationOperationScope(context);
          const executor = createPublicMutationExecutor({
            idempotency: createIdempotencyService({
              store: createTypeOrmIdempotencyRepository(dataSource, manager),
            }),
          });
          const executed = await executor.execute(operationScope, {
            operationId: "waitlist.promote",
            idempotencyKey: input.idempotencyKey,
            requestValue: releasedSeats === undefined ? input : { ...input, releasedSeats },
            async run() {
              const waitlist = createTypeOrmWaitlistRepository(dataSource, manager, { retryFixedHoldReclamation: true });
              const selected = "waitlistEntryId" in input
                ? await waitlist.findById(context, input.waitlistEntryId)
                : null;
              if ("waitlistEntryId" in input && selected === null) {
                throw new StableError(
                  "WAITLIST_ENTRY_NOT_FOUND",
                  "The waitlist entry was not found.",
                );
              }
              const requestedTarget = "target" in input
                ? input.target
                : (selected as WaitlistEntry).target;
              if (selected !== null) {
                await requireScopedOperationPermission(manager, operationScope, "reserbase.waitlist.manage", [requestedTarget.scopeNodeId]);
              }
              if (requestedTarget.kind === "FIXED_OCCURRENCE" && operationScope.principal.kind === "principal") {
                // Reclaim before claiming a waitlist row. Expiry can itself
                // update the row that owns the previous offer.
                await expireFixedOccurrenceHoldsInTransaction(dataSource, manager, {
                  organizationId: context.organizationId,
                  serviceOfferingId: requestedTarget.serviceOfferingId,
                  occurrenceId: requestedTarget.occurrenceId,
                  actorPrincipalId: operationScope.principal.principalId,
                  now: await readDatabaseTime(manager, { wallClock: true }),
                  requestId: context.requestId,
                });
              }
              const capacity = await availableQuantity(
                manager,
                context.organizationId,
                requestedTarget,
              );
              if (capacity < 1) {
                if (requestedTarget.kind === "FIXED_OCCURRENCE" && operationScope.principal.kind === "principal"
                  && (selected === null || (selected.state === "WAITING" && selected.promotionPolicy === "MANUAL"))) {
                  await waitlist.retryFixedPromotionIfReclaimable(context, requestedTarget, selected?.quantity ?? 1);
                }
                outcome = "NO_CANDIDATE";
                return { category: "ACCEPTED" as const, payload: { state: "NO_CANDIDATE" } };
              }
              const claimId = stableId(
                "waitlist-promotion-claim",
                context.organizationId,
                input.idempotencyKey,
              );
              const claimInput = createWaitlistPromotionClaimInput({
                target: requestedTarget,
                availableQuantity: capacity,
                claimId,
              });
              let previousCandidate: WaitlistEntry | undefined;
              for (;;) {
                const claim = "waitlistEntryId" in input
                  ? await waitlist.claimById(context, createWaitlistPromotionClaimByIdInput({
                      target: requestedTarget,
                      waitlistEntryId: input.waitlistEntryId,
                      availableQuantity: capacity,
                      claimId,
                    }))
                  : releasedResources !== undefined
                    ? await waitlist.claimNextAfterResourceRelease(context, claimInput, previousCandidate)
                    : releasedSeats === undefined
                    ? await waitlist.claimNext(context, claimInput, previousCandidate)
                    : await waitlist.claimNextAfterSeriesRelease(context, claimInput, releasedSeats, previousCandidate);
                if (claim === null) {
                  outcome = "NO_CANDIDATE";
                  return { category: "ACCEPTED" as const, payload: { state: "NO_CANDIDATE" } };
                }
                const target = claim.entry.target;
                const result = await manager.transaction(async (candidateManager) => {
                  return reserveCandidate(dataSource, candidateManager, context, claim.entry,
                    input.idempotencyKey, config.preparePublicCreation);
                }).catch(async (error: unknown) => {
                  if (!await waitlist.recordIneligibleClaim(context, claim.entry.waitlistEntryId, claimId, error)) {
                    throw error;
                  }
                  return null;
                });
                if (result === null) {
                  if ("waitlistEntryId" in input) {
                    outcome = "NO_CANDIDATE";
                    return { category: "ACCEPTED" as const, payload: { state: "NO_CANDIDATE" } };
                  }
                  previousCandidate = claim.entry;
                  continue;
                }
                const { booking, bookingId, completedAt, offerExpiresAt } = result;
                const completedEntry = completeWaitlistPromotion(claim.entry, {
                  completedAt,
                  offerExpiresAt,
                });
                if (await waitlist.completePromotion(
                  context,
                  createWaitlistPromotionCompleteInput({
                    expectedClaimId: claimId,
                    completedEntry,
                  }),
                ) === null) {
                  throw new StableError(
                    "WAITLIST_PROMOTION_CONFLICT",
                    "The waitlist promotion state changed concurrently.",
                  );
                }
                const eventId = stableId(
                  "waitlist-promotion-event",
                  context.organizationId,
                  claim.entry.waitlistEntryId,
                  input.idempotencyKey,
                );
                await createTypeOrmAuditRepository(dataSource, manager).append(
                  context,
                  createAuditAppendInput({
                    auditEntryId: eventId,
                    action: booking.status === "HOLD"
                      ? "waitlist.offered"
                      : "waitlist.promoted",
                    target: {
                      type: "waitlist-entry",
                      id: claim.entry.waitlistEntryId,
                    },
                    changeSummary: {
                      bookingId,
                      bookingStatus: booking.status,
                      state: completedEntry.state,
                    },
                  }),
                );
                await createTypeOrmOutboxRepository(dataSource, manager).append({
                  schemaVersion: 1,
                  eventId,
                  eventType: booking.status === "HOLD"
                    ? "waitlist.offered"
                    : "waitlist.promoted",
                  scope: {
                    kind: "ORGANIZATION",
                    organizationId: context.organizationId,
                  },
                  aggregate: { type: "booking", id: bookingId },
                  payload: publicPayload({
                    bookingId,
                    bookingStatus: booking.status,
                    entry: completedEntry,
                  }),
                  jobId: "delivery.booking-domain-event",
                  attemptLimit: 8,
                });
                if (releasedResources !== undefined) {
                  await appendWaitlistPromotionTargetRequest(dataSource, manager, {
                    aggregateId: bookingId,
                    organizationId: context.organizationId,
                    releasedQuantity: releasedResources,
                    sourceEventId: eventId,
                    target: requestedTarget,
                  });
                } else if (target.kind === "FIXED_OCCURRENCE") {
                  const available = await availableQuantity(
                    manager,
                    context.organizationId,
                    target,
                  );
                  const remainingQuantity = releasedSeats === undefined
                    ? available
                    : Math.min(available, releasedSeats - claim.entry.quantity);
                  if (remainingQuantity > 0) {
                    await appendWaitlistPromotionTargetRequest(
                      dataSource,
                      manager,
                      {
                        aggregateId: bookingId,
                        organizationId: context.organizationId,
                        releasedQuantity: remainingQuantity,
                        sourceEventId: eventId,
                        target: releasedSeats === undefined ? target : requestedTarget,
                        seriesRelease: releasedSeats === undefined ? undefined : true,
                      },
                    );
                  }
                }
                outcome = booking.status === "HOLD" ? "OFFERED" : "PROMOTED";
                return {
                  category: "ACCEPTED" as const,
                  payload: publicPayload({
                    bookingId,
                    bookingStatus: booking.status,
                    entry: completedEntry,
                  }),
                };
              }
            },
          });
          return { executed, outcome };
        })
      )).then(({ executed, outcome }) => {
        if (outcome !== undefined) {
          recordMetric({
            name: "waitlist.promotion_outcome",
            value: 1,
            unit: "count",
            attributes: { outcome },
          });
        }
        return executed;
      });
    },
  });
}
