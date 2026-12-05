import {
  createFixedOccurrenceWaitlistTarget,
  createOnDemandWaitlistTarget,
  requireIdentifier,
  requireOrganizationContext,
  type JsonCompatibleValue,
  type OutboxClaimedRecord,
  type WaitlistTarget,
} from "@reserbase/core";
import type { DataSource } from "typeorm";

import { JobPermanentError } from "../jobs/job-errors.js";
import type { RegisteredJob } from "../jobs/job-registry.js";
import type { PublicBookingCreationPreparation } from "../bookings/booking-service.js";
import { createWaitlistPromotionService } from "./promotion-service.js";
import {
  WAITLIST_PROMOTION_JOB_ID,
  WAITLIST_PROMOTION_REQUESTED_EVENT_TYPE,
} from "./promotion-outbox.js";

function invalidEvent(): never {
  throw new JobPermanentError(
    "WAITLIST_PROMOTION_EVENT_INVALID",
    "The waitlist promotion event is invalid.",
  );
}

function record(value: JsonCompatibleValue): Readonly<Record<string, JsonCompatibleValue>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalidEvent();
  }
  return value as Readonly<Record<string, JsonCompatibleValue>>;
}

function hasExactKeys(
  value: Readonly<Record<string, JsonCompatibleValue>>,
  keys: readonly string[],
) {
  const actual = Object.keys(value);
  return actual.length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function identifier(value: JsonCompatibleValue) {
  try {
    return requireIdentifier(value);
  } catch {
    return invalidEvent();
  }
}

function target(value: JsonCompatibleValue): WaitlistTarget {
  const input = record(value);
  try {
    if (input.kind === "FIXED_OCCURRENCE") {
      if (!hasExactKeys(input, [
        "kind",
        "serviceOfferingId",
        "scopeNodeId",
        "occurrenceId",
        "bookingSeriesId",
        "recurrenceId",
        "capacityState",
      ])) return invalidEvent();
      return createFixedOccurrenceWaitlistTarget({
        kind: "FIXED_OCCURRENCE",
        serviceOfferingId: input.serviceOfferingId as string,
        scopeNodeId: input.scopeNodeId as string,
        occurrenceId: input.occurrenceId as string,
        bookingSeriesId: input.bookingSeriesId as string | null,
        recurrenceId: input.recurrenceId as string | null,
        capacityState: input.capacityState as "FINITE",
      });
    }
    if (input.kind === "ON_DEMAND") {
      if (!hasExactKeys(input, [
        "kind",
        "serviceOfferingId",
        "scopeNodeId",
        "startInstant",
        "endInstant",
        "timeZone",
        "resourcePreferences",
      ])) return invalidEvent();
      return createOnDemandWaitlistTarget({
        kind: "ON_DEMAND",
        serviceOfferingId: input.serviceOfferingId as string,
        scopeNodeId: input.scopeNodeId as string,
        startInstant: input.startInstant as string,
        endInstant: input.endInstant as string,
        timeZone: input.timeZone as string,
        resourcePreferences: input.resourcePreferences as never,
      });
    }
  } catch {
    return invalidEvent();
  }
  return invalidEvent();
}

function requestTarget(event: OutboxClaimedRecord) {
  if (
    event.schemaVersion !== 1
    || event.jobId !== WAITLIST_PROMOTION_JOB_ID
    || event.eventType !== WAITLIST_PROMOTION_REQUESTED_EVENT_TYPE
    || event.scope.kind !== "ORGANIZATION"
    || event.scope.organizationId === null
    || event.aggregate.type !== "booking"
  ) return invalidEvent();
  const payload = record(event.payload);
  const seriesRelease = payload.seriesRelease === true;
  if (
    !hasExactKeys(payload, seriesRelease
      ? ["releasedQuantity", "sourceEventId", "target", "seriesRelease"]
      : ["releasedQuantity", "sourceEventId", "target"])
    || !Number.isSafeInteger(payload.releasedQuantity)
    || (payload.releasedQuantity as number) < 1
  ) return invalidEvent();
  identifier(event.aggregate.id);
  identifier(event.scope.organizationId);
  identifier(payload.sourceEventId);
  const promotionTarget = target(payload.target as JsonCompatibleValue);
  if (seriesRelease && (
    promotionTarget.kind !== "FIXED_OCCURRENCE" || promotionTarget.bookingSeriesId === null
  )) return invalidEvent();
  return {
    target: promotionTarget,
    releasedSeats: seriesRelease ? payload.releasedQuantity as number : undefined,
    releasedResources: promotionTarget.kind === "ON_DEMAND" && promotionTarget.resourcePreferences.length > 0
      ? payload.releasedQuantity as number : undefined,
  };
}

export function createWaitlistPromotionJob(config: Readonly<{
  actorPrincipalId: string;
  dataSource: DataSource;
  preparePublicCreation?: PublicBookingCreationPreparation;
}>): RegisteredJob {
  if (
    typeof config !== "object"
    || config === null
    || !config.dataSource?.isInitialized
  ) {
    throw new TypeError("Waitlist promotion job configuration is invalid.");
  }
  const actorPrincipalId = requireIdentifier(config.actorPrincipalId);
  const service = createWaitlistPromotionService({
    dataSource: config.dataSource,
    preparePublicCreation: config.preparePublicCreation,
  });
  return Object.freeze<RegisteredJob>({
    jobId: WAITLIST_PROMOTION_JOB_ID,
    async run(event: OutboxClaimedRecord) {
      const request = requestTarget(event);
      const organizationId = event.scope.organizationId as string;
      const context = requireOrganizationContext({
        principal: { kind: "principal", principalId: actorPrincipalId },
        organizationId,
        locale: "en",
        timeZone: "UTC",
        permissions: [],
        requestId: `waitlist-promotion-job:${event.eventId}`,
      });
      await service.promote(context, {
        target: request.target,
        idempotencyKey: event.eventId,
      }, request.releasedSeats, request.releasedResources);
    },
  });
}
