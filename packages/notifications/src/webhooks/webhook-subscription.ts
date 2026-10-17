import { randomBytes } from "node:crypto";

import {
  WEBHOOK_PUBLIC_EVENT_TYPES,
  type WebhookSubscription,
  type WebhookSubscriptionView,
} from "@reserbase/core";

export { WEBHOOK_PUBLIC_EVENT_TYPES } from "@reserbase/core";

const publicEvents = new Set<string>(WEBHOOK_PUBLIC_EVENT_TYPES);

export function createWebhookSigningSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function requireWebhookEventTypes(
  value: unknown,
): readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) {
    throw new TypeError("Webhook event selection is invalid.");
  }
  const accepted = value.map((entry) => {
    if (typeof entry !== "string" || !publicEvents.has(entry)) {
      throw new TypeError("Webhook event selection contains a non-public event.");
    }
    return entry;
  });
  if (new Set(accepted).size !== accepted.length) {
    throw new TypeError("Webhook event selection contains a duplicate event.");
  }
  return Object.freeze([...accepted].sort());
}

export function webhookSubscriptionView(
  subscription: WebhookSubscription,
): WebhookSubscriptionView {
  return Object.freeze({
    organizationId: subscription.organizationId,
    subscriptionId: subscription.subscriptionId,
    endpointUrl: subscription.endpointUrl,
    eventTypes: Object.freeze([...subscription.eventTypes]),
    state: subscription.state,
    signingVersion: subscription.currentSecret.version,
    previousSigningValidUntil: subscription.previousSecretValidUntil,
    createdAt: subscription.createdAt,
    updatedAt: subscription.updatedAt,
    disabledAt: subscription.disabledAt,
  });
}
