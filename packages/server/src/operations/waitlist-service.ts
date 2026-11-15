import { randomUUID } from "node:crypto";

import {
  createFixedOccurrenceWaitlistTarget,
  createOnDemandWaitlistTarget,
  createWaitlistEntry,
  createWaitlistLeaveCompareAndSetInput,
  leaveWaitlistEntry,
  requireIdentifier,
  type PublicCursorQuery,
  type PublicWaitlistQueryRepository,
  type TrustedOrganizationContext,
  type WaitlistPromotionPolicy,
  type WaitlistRepository,
  type WaitlistTarget,
} from "@reserbase/core";

import {
  operationResult,
  organizationScope,
  tenantRecordNotFound,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";
import type {
  WaitlistPromoteInput,
  WaitlistPromotionService,
} from "../waitlist/promotion-service.js";

export interface WaitlistJoinCommand {
  readonly target: WaitlistTarget;
  readonly quantity: number;
  readonly promotionPolicy: WaitlistPromotionPolicy;
  readonly idempotencyKey?: string;
}

export interface WaitlistLeaveCommand {
  readonly waitlistEntryId: string;
  readonly idempotencyKey?: string;
}

export interface WaitlistService {
  join(context: TrustedOrganizationContext, input: WaitlistJoinCommand): Promise<ReturnType<typeof operationResult>>;
  readOwn(context: TrustedOrganizationContext, waitlistEntryId: string): Promise<ReturnType<typeof operationResult>>;
  leave(context: TrustedOrganizationContext, input: WaitlistLeaveCommand): Promise<ReturnType<typeof operationResult>>;
  listManaged(context: TrustedOrganizationContext, query: PublicCursorQuery): Promise<ReturnType<typeof operationResult>>;
  promote(context: TrustedOrganizationContext, input: WaitlistPromoteInput): ReturnType<WaitlistPromotionService["promote"]>;
}

function actor(context: TrustedOrganizationContext): string {
  if (context.principal.kind !== "principal") throw tenantRecordNotFound();
  return requireIdentifier(context.principal.principalId);
}

export function createWaitlistService(config: Readonly<{
  queries: PublicWaitlistQueryRepository;
  mutations: WaitlistRepository;
  databaseTime: () => Promise<string>;
  mutationSupport: OrganizationMutationSupport;
  promotion: WaitlistPromotionService;
}>): WaitlistService {
  return Object.freeze<WaitlistService>({
    join(context, input) {
      const waitlistEntryId = randomUUID();
      const target = input.target?.kind === "FIXED_OCCURRENCE"
        ? createFixedOccurrenceWaitlistTarget(input.target)
        : input.target?.kind === "ON_DEMAND"
          ? createOnDemandWaitlistTarget(input.target)
          : undefined;
      if (target === undefined) throw new TypeError("Waitlist target is invalid.");
      return config.mutationSupport.execute(context, {
        operationId: "waitlist.join",
        idempotencyKey: input.idempotencyKey,
        requestValue: {
          target,
          quantity: input.quantity,
          promotionPolicy: input.promotionPolicy,
        },
        action: "waitlist.joined",
        target: { type: "waitlist_entry", id: waitlistEntryId },
        category: "CREATED",
        run: async () => {
          const now = await config.databaseTime();
          const entry = createWaitlistEntry({
            organizationId: organizationScope(context).organizationId,
            waitlistEntryId,
            createdByPrincipalId: actor(context),
            target,
            quantity: input.quantity,
            promotionPolicy: input.promotionPolicy,
            state: "WAITING",
            eligibility: { status: "ELIGIBLE" },
            offerExpiresAt: null,
            promotionClaim: null,
            createdAt: now,
            updatedAt: now,
          });
          return config.mutations.insert(context, entry);
        },
      });
    },
    async readOwn(context, waitlistEntryId) {
      const value = await config.queries.findById(
        organizationScope(context),
        waitlistEntryId,
      );
      if (value === null || value.createdByPrincipalId !== actor(context)) {
        throw tenantRecordNotFound();
      }
      return operationResult("VALUE", value);
    },
    leave(context, input) {
      return config.mutationSupport.execute(context, {
        operationId: "waitlist.leave",
        idempotencyKey: input.idempotencyKey,
        requestValue: { waitlistEntryId: input.waitlistEntryId },
        action: "waitlist.left",
        target: { type: "waitlist_entry", id: input.waitlistEntryId },
        category: "EMPTY",
        run: async () => {
          const current = await config.queries.findById(
            organizationScope(context),
            input.waitlistEntryId,
          );
          if (current === null || current.createdByPrincipalId !== actor(context)) {
            throw tenantRecordNotFound();
          }
          const removed = leaveWaitlistEntry(current, {
            removedAt: await config.databaseTime(),
          });
          const persisted = await config.mutations.compareAndSetRemoved(
            context,
            createWaitlistLeaveCompareAndSetInput({
              expectedState: current.state as "WAITING" | "OFFERED",
              expectedUpdatedAt: current.updatedAt,
              removedEntry: removed,
            }),
          );
          if (persisted === null) throw tenantRecordNotFound();
          return persisted;
        },
      });
    },
    async listManaged(context, query) {
      return operationResult(
        "VALUE",
        await config.queries.listManaged(organizationScope(context), query),
      );
    },
    promote(context, input) {
      return config.promotion.promote(context, input);
    },
  });
}
