import {
  WebhookDeliveryFailureError,
  type OutboxClaimedRecord,
} from "@reserbase/core";

import { recordMetric } from "../../diagnostics/metrics.js";
import { JobPermanentError, JobTransientError } from "../job-errors.js";
import type { JobExecutionContext, RegisteredJob } from "../job-registry.js";

export const BOOKING_DOMAIN_DELIVERY_JOB_ID =
  "delivery.booking-domain-event" as const;

export interface BookingDomainDeliveryEffect {
  readonly effectId: string;
  deliver(
    event: OutboxClaimedRecord,
    context: JobExecutionContext,
  ): Promise<void>;
}

export interface BookingNotificationHandler {
  handle(
    event: OutboxClaimedRecord,
    options: Readonly<{ signal: AbortSignal }>,
  ): Promise<unknown>;
}

export interface BookingWebhookHandler {
  handle(
    event: OutboxClaimedRecord,
    options: Readonly<{ signal: AbortSignal }>,
  ): Promise<unknown>;
}

export function createSmtpNotificationDeliveryEffect(
  handler: BookingNotificationHandler,
): BookingDomainDeliveryEffect {
  if (
    typeof handler !== "object"
    || handler === null
    || typeof handler.handle !== "function"
  ) {
    throw new TypeError("SMTP notification handler is invalid.");
  }
  return Object.freeze({
    effectId: "notifications.smtp",
    async deliver(event: OutboxClaimedRecord, context: JobExecutionContext) {
      try {
        await handler.handle(event, { signal: context.signal });
      } catch (error) {
        recordMetric({
          name: "notification.failure", value: 1, unit: "count",
          attributes: { channel: "SMTP" },
        });
        throw error;
      }
    },
  });
}

export function createWebhookDeliveryEffect(
  handler: BookingWebhookHandler,
): BookingDomainDeliveryEffect {
  if (
    typeof handler !== "object"
    || handler === null
    || typeof handler.handle !== "function"
  ) {
    throw new TypeError("Webhook notification handler is invalid.");
  }
  return Object.freeze({
    effectId: "notifications.webhook",
    async deliver(event: OutboxClaimedRecord, context: JobExecutionContext) {
      try {
        await handler.handle(event, { signal: context.signal });
      } catch (error) {
        recordMetric({
          name: "notification.failure", value: 1, unit: "count",
          attributes: { channel: "WEBHOOK" },
        });
        if (!(error instanceof WebhookDeliveryFailureError)) throw error;
        const { classification, code, message } = error.failure;
        if (classification === "PERMANENT") {
          throw new JobPermanentError(code, message);
        }
        throw new JobTransientError(code, message);
      }
    },
  });
}

function effectId(value: unknown) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > 128
  ) {
    throw new TypeError("Booking domain delivery effect identifier is invalid.");
  }
  return value;
}

export function createBookingDomainDeliveryHandler(config: Readonly<{
  effects: readonly BookingDomainDeliveryEffect[];
}>): RegisteredJob {
  if (
    typeof config !== "object"
    || config === null
    || !Array.isArray(config.effects)
    || config.effects.length > 16
  ) {
    throw new TypeError("Booking domain delivery configuration is invalid.");
  }
  const seen = new Set<string>();
  const effects = config.effects.map((supplied) => {
    if (
      typeof supplied !== "object"
      || supplied === null
      || typeof supplied.deliver !== "function"
    ) {
      throw new TypeError("Booking domain delivery effect is invalid.");
    }
    const identifier = effectId(supplied.effectId);
    if (seen.has(identifier)) {
      throw new TypeError(
        `Booking domain delivery effect ${identifier} is registered more than once.`,
      );
    }
    seen.add(identifier);
    return Object.freeze({ effectId: identifier, deliver: supplied.deliver });
  });
  Object.freeze(effects);

  return Object.freeze({
    jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
    async run(event: OutboxClaimedRecord, context: JobExecutionContext) {
      if (event.jobId !== BOOKING_DOMAIN_DELIVERY_JOB_ID) {
        throw new TypeError("Booking domain delivery received a different job.");
      }
      for (const effect of effects) {
        if (context.signal.aborted) {
          throw new JobTransientError(
            "JOB_DEADLINE_EXCEEDED",
            "The total job execution deadline was exceeded.",
          );
        }
        await effect.deliver(event, context);
      }
    },
  });
}
