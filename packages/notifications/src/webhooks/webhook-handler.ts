import { createHash } from "node:crypto";

import {
  createWebhookFailureMetadata,
  findWebhookFailureMetadata,
  normalizeWebhookResponseContentType,
  requireCreatedWebhookFailureMetadata,
  WebhookDeliveryFailureError,
  type OutboxClaimedRecord,
  type WebhookDelivery,
  type WebhookDeliveryIdentity,
  type WebhookDeliveryStore,
  type WebhookFailureMetadata,
  type WebhookResponseMetadata,
  type WebhookSecretStore,
  type WebhookSubscription,
  type WebhookSubscriptionStore,
} from "@reserbase/core";

import {
  dispatchDestinationBatches,
  withDestinationDeadline,
  type DeliveryHandlerOptions,
} from "../delivery-batches.js";
import type { WebhookNetworkPolicy } from "./network-policy.js";
import { createWebhookSignatureHeader } from "./signature.js";
import { WEBHOOK_PUBLIC_EVENT_TYPES } from "./webhook-subscription.js";

const selectedEventTypes = new Set<string>(WEBHOOK_PUBLIC_EVENT_TYPES);
const WEBHOOK_TEST_EVENT_TYPE = "webhook.test";

export interface WebhookHttpRequest {
  readonly url: string;
  readonly hostname: string;
  readonly address: string;
  readonly family: 4 | 6;
  readonly port: number;
  readonly method: "POST";
  readonly followRedirects: false;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly signal?: AbortSignal;
}

export interface WebhookHttpResponse {
  readonly status: number;
  readonly contentType: string | null;
  readonly bodyBytes: number;
  readonly durationMilliseconds: number;
}

export interface WebhookHttpTransport {
  post(request: WebhookHttpRequest): Promise<WebhookHttpResponse>;
}

export interface WebhookHandlerResult {
  readonly selected: boolean;
  readonly planned: number;
  readonly delivered: number;
  readonly skipped: number;
}

export interface WebhookHandler {
  handle(
    event: OutboxClaimedRecord,
    options?: DeliveryHandlerOptions,
  ): Promise<WebhookHandlerResult>;
}

export class WebhookDeliveryError extends WebhookDeliveryFailureError {}

function deliveryId(eventId: string, subscriptionId: string) {
  return createHash("sha256")
    .update(eventId, "utf8")
    .update("\0", "utf8")
    .update(subscriptionId, "utf8")
    .digest("hex");
}

function identity(delivery: WebhookDelivery): WebhookDeliveryIdentity {
  return Object.freeze({
    deliveryId: delivery.deliveryId,
    organizationId: delivery.organizationId,
    eventId: delivery.eventId,
    subscriptionId: delivery.subscriptionId,
  });
}

function asError(failure: WebhookFailureMetadata): WebhookDeliveryError {
  return new WebhookDeliveryError(failure);
}

function throwIfWebhookAborted(signal?: AbortSignal) {
  if (signal?.aborted === true) throw asError(createWebhookFailureMetadata("WEBHOOK_ABORTED"));
}

function safeFailure(error: unknown, signal?: AbortSignal) {
  if (error instanceof WebhookDeliveryFailureError) {
    return requireCreatedWebhookFailureMetadata(error.failure);
  }
  return createWebhookFailureMetadata(
    signal?.aborted === true ? "WEBHOOK_ABORTED" : "WEBHOOK_CONNECTION_FAILED",
  );
}

function responseMetadata(value: WebhookHttpResponse): WebhookResponseMetadata {
  if (
    typeof value !== "object"
    || value === null
    || !Number.isInteger(value.status)
    || value.status < 100
    || value.status > 599
    || !Number.isSafeInteger(value.bodyBytes)
    || value.bodyBytes < 0
    || !Number.isSafeInteger(value.durationMilliseconds)
    || value.durationMilliseconds < 0
    || value.durationMilliseconds > 60_000
  ) {
    throw asError(createWebhookFailureMetadata("WEBHOOK_CONNECTION_FAILED"));
  }
  return Object.freeze({
    responseStatus: value.status,
    responseContentType: normalizeWebhookResponseContentType(value.contentType),
    responseBytes: value.bodyBytes,
    durationMilliseconds: value.durationMilliseconds,
  });
}

function responseFailure(status: number): WebhookFailureMetadata | null {
  if (status >= 200 && status < 300) return null;
  if (status >= 300 && status < 400) {
    return createWebhookFailureMetadata("WEBHOOK_REDIRECT_REJECTED");
  }
  if ([408, 409, 425, 429].includes(status) || status >= 500) {
    return createWebhookFailureMetadata("WEBHOOK_RESPONSE_RETRYABLE");
  }
  return createWebhookFailureMetadata("WEBHOOK_RESPONSE_REJECTED");
}

async function signingSecrets(
  store: WebhookSecretStore,
  subscription: WebhookSubscription,
  now: Date,
  signal?: AbortSignal,
) {
  const references = [subscription.currentSecret];
  if (
    subscription.previousSecret !== null
    && subscription.previousSecretValidUntil !== null
    && new Date(subscription.previousSecretValidUntil).getTime() > now.getTime()
  ) references.push(subscription.previousSecret);
  try {
    const values = await Promise.all(references.map((reference) => store.resolve({
      organizationId: subscription.organizationId,
      reference: reference.reference,
      keyId: reference.keyId,
    }, { signal })));
    return Object.freeze(values);
  } catch {
    throw asError(createWebhookFailureMetadata("WEBHOOK_SECRET_UNAVAILABLE"));
  }
}

function exactBody(event: OutboxClaimedRecord, attempt: number) {
  const serialized = JSON.stringify({
    id: event.eventId,
    type: event.eventType,
    createdAt: event.occurredAt,
    attempt,
    data: {
      aggregate: event.aggregate,
      payload: event.payload,
    },
  });
  const bytes = Buffer.from(serialized, "utf8");
  if (bytes.byteLength > 16_384) {
    throw asError(createWebhookFailureMetadata("WEBHOOK_RESPONSE_REJECTED"));
  }
  return bytes;
}

function assertConfig(config: Readonly<{
  subscriptions: WebhookSubscriptionStore;
  deliveries: WebhookDeliveryStore;
  secrets: WebhookSecretStore;
  networkPolicy: WebhookNetworkPolicy;
  http: WebhookHttpTransport;
  clock?: () => Date;
}>) {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.subscriptions?.findActiveForEvent !== "function"
    || typeof config.deliveries?.find !== "function"
    || typeof config.deliveries?.prepare !== "function"
    || typeof config.deliveries?.beginAttempt !== "function"
    || typeof config.deliveries?.markDelivered !== "function"
    || typeof config.deliveries?.markFailed !== "function"
    || typeof config.secrets?.resolve !== "function"
    || typeof config.networkPolicy?.resolve !== "function"
    || typeof config.http?.post !== "function"
    || (config.clock !== undefined && typeof config.clock !== "function")
  ) throw new TypeError("Webhook handler configuration is invalid.");
}

async function* activeSubscriptions(
  store: WebhookSubscriptionStore,
  input: Parameters<WebhookSubscriptionStore["findActiveForEvent"]>[0],
  signal?: AbortSignal,
  unattemptedEventId?: string,
) {
  let afterSubscriptionId: string | undefined;
  do {
    throwIfWebhookAborted(signal);
    const selection = { ...input, afterSubscriptionId };
    const page = unattemptedEventId !== undefined && store.findUnattemptedForEventPage !== undefined
      ? await store.findUnattemptedForEventPage({ ...selection, eventId: unattemptedEventId })
      : store.findActiveForEventPage === undefined
        ? { items: await store.findActiveForEvent(input), nextAfterSubscriptionId: null }
        : await store.findActiveForEventPage(selection);
    if (!Array.isArray(page.items) || page.items.length > 100) {
      throw new TypeError("Webhook subscription store returned an invalid selection.");
    }
    if (page.nextAfterSubscriptionId !== null && (
      page.nextAfterSubscriptionId === afterSubscriptionId
      || page.nextAfterSubscriptionId !== page.items.at(-1)?.subscriptionId
    )) throw new TypeError("Webhook subscription store returned an invalid cursor.");
    yield page.items;
    afterSubscriptionId = page.nextAfterSubscriptionId ?? undefined;
  } while (afterSubscriptionId !== undefined);
}

export function createWebhookHandler(config: Readonly<{
  subscriptions: WebhookSubscriptionStore;
  deliveries: WebhookDeliveryStore;
  secrets: WebhookSecretStore;
  networkPolicy: WebhookNetworkPolicy;
  http: WebhookHttpTransport;
  clock?: () => Date;
}>): WebhookHandler {
  assertConfig(config);
  const clock = config.clock ?? (() => new Date());
  return Object.freeze<WebhookHandler>({
    async handle(
      event: OutboxClaimedRecord,
      options?: DeliveryHandlerOptions,
    ) {
      if (typeof event !== "object" || event === null) {
        throw new TypeError("Webhook outbox event is invalid.");
      }
      const suppliedTestSubscriptionId = typeof event.payload === "object"
        && event.payload !== null
        && !Array.isArray(event.payload)
        ? Reflect.get(event.payload, "subscriptionId")
        : null;
      const testSubscriptionId = event.eventType === WEBHOOK_TEST_EVENT_TYPE
        && event.aggregate.type === "webhook-subscription"
        && typeof suppliedTestSubscriptionId === "string"
        && suppliedTestSubscriptionId === event.aggregate.id
        ? suppliedTestSubscriptionId
        : null;
      if (!selectedEventTypes.has(event.eventType) && testSubscriptionId === null) {
        return Object.freeze({ selected: false, planned: 0, delivered: 0, skipped: 0 });
      }
      if (
        event.jobId !== "delivery.booking-domain-event"
        || event.scope.kind !== "ORGANIZATION"
      ) throw new TypeError("Webhook event requires a trusted organization scope.");
      const selection = {
        organizationId: event.scope.organizationId,
        eventType: event.eventType,
        ...(testSubscriptionId === null
          ? {}
          : { subscriptionId: testSubscriptionId }),
      };
      let planned = 0;
      let delivered = 0;
      let skipped = 0;
      let failed: WebhookFailureMetadata | undefined;
      const deliver = async (subscription: WebhookSubscription, deadlineAt?: number) => {
        planned += 1;
        throwIfWebhookAborted(options?.signal);
        if (
          subscription.organizationId !== event.scope.organizationId
          || subscription.state !== "ACTIVE"
          || (
            testSubscriptionId === null
            && !subscription.eventTypes.includes(event.eventType)
          )
          || (
            testSubscriptionId !== null
            && subscription.subscriptionId !== testSubscriptionId
          )
        ) throw new TypeError("Webhook subscription crossed its event boundary.");
        const stableDeliveryId = deliveryId(event.eventId, subscription.subscriptionId);
        const prepared = await config.deliveries.find({
          organizationId: subscription.organizationId,
          eventId: event.eventId,
          subscriptionId: subscription.subscriptionId,
        }) ?? await config.deliveries.prepare({
          deliveryId: stableDeliveryId,
          organizationId: subscription.organizationId,
          eventId: event.eventId,
          subscriptionId: subscription.subscriptionId,
          endpointUrl: subscription.endpointUrl,
          eventType: event.eventType,
          eventCreatedAt: event.occurredAt,
        });
        if (
          prepared.deliveryId !== stableDeliveryId
          || prepared.organizationId !== subscription.organizationId
          || prepared.eventId !== event.eventId
          || prepared.subscriptionId !== subscription.subscriptionId
          || prepared.eventType !== event.eventType
          || prepared.eventCreatedAt !== event.occurredAt
        ) throw new TypeError("Webhook delivery store crossed its event boundary.");
        if (prepared.state === "DELIVERED") {
          skipped += 1;
          return;
        }
        const previousFailure = findWebhookFailureMetadata(prepared.failureCode);
        if (
          event.cycleAttemptCount > 1
          && previousFailure?.classification === "PERMANENT"
          && prepared.endpointUrl === subscription.endpointUrl
        ) {
          failed ??= previousFailure;
          skipped += 1;
          return;
        }
        const admitted = config.deliveries.beginActiveAttempt === undefined
          ? {
            delivery: await config.deliveries.beginAttempt(identity(prepared)),
            subscription,
          }
          : await config.deliveries.beginActiveAttempt(identity(prepared));
        if (admitted === null || admitted.delivery.state === "DELIVERED") {
          skipped += 1;
          return;
        }
        const { delivery: begun, subscription: activeSubscription } = admitted;
        if (
          begun.deliveryId !== prepared.deliveryId
          || begun.organizationId !== subscription.organizationId
          || begun.subscriptionId !== subscription.subscriptionId
          || begun.eventId !== event.eventId
          || activeSubscription.organizationId !== subscription.organizationId
          || activeSubscription.subscriptionId !== subscription.subscriptionId
          || activeSubscription.state !== "ACTIVE"
          || (testSubscriptionId === null && !activeSubscription.eventTypes.includes(event.eventType))
        ) throw new TypeError("Webhook delivery attempt crossed its subscription boundary.");
        const deliveryIdentity = identity(begun);
        let response: WebhookResponseMetadata | undefined;
        try {
          throwIfWebhookAborted(options?.signal);
          const now = clock();
          if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
            throw new TypeError("Webhook clock returned an invalid time.");
          }
          response = await withDestinationDeadline(
            deadlineAt,
            options?.signal,
            (aborted) => asError(createWebhookFailureMetadata(aborted ? "WEBHOOK_ABORTED" : "WEBHOOK_TIMEOUT")),
            async (signal) => {
              const resolved = await config.networkPolicy.resolve(
                activeSubscription.endpointUrl,
                { signal },
              );
              throwIfWebhookAborted(signal);
              const secrets = await signingSecrets(
                config.secrets,
                activeSubscription,
                now,
                signal,
              );
              throwIfWebhookAborted(signal);
              const body = exactBody(event, begun.attemptCount);
              const timestamp = String(Math.floor(now.getTime() / 1_000));
              return responseMetadata(await config.http.post(Object.freeze({
                url: resolved.url,
                hostname: resolved.hostname,
                address: resolved.address,
                family: resolved.family,
                port: resolved.port,
                method: "POST" as const,
                followRedirects: false as const,
                headers: Object.freeze({
                  "content-type": "application/json",
                  "reserbase-webhook-id": event.eventId,
                  "reserbase-webhook-type": event.eventType,
                  "reserbase-webhook-timestamp": timestamp,
                  "reserbase-webhook-attempt": String(begun.attemptCount),
                  "reserbase-webhook-signature": createWebhookSignatureHeader({
                    timestamp,
                    body,
                    secrets,
                  }),
                }),
                body,
                ...(signal === undefined ? {} : { signal }),
              })));
            },
          );
          const rejected = responseFailure(response.responseStatus);
          if (rejected !== null) throw asError(rejected);
        } catch (error) {
          const failure = safeFailure(error, options?.signal);
          await config.deliveries.markFailed(deliveryIdentity, failure, response);
          if (failed === undefined || failure.classification === "TRANSIENT") failed = failure;
          if (failure.code === "WEBHOOK_ABORTED") throw asError(failure);
          return;
        }
        const completed = await config.deliveries.markDelivered(
          deliveryIdentity,
          response,
        );
        if (completed.state !== "DELIVERED") {
          throw new TypeError("Webhook delivery store did not complete delivery.");
        }
        delivered += 1;
      };
      let selectionError: unknown;
      let failedSelection = false;
      const prioritizeUnattempted = event.cycleAttemptCount > 1
        && config.subscriptions.findUnattemptedForEventPage !== undefined;
      const seen = new Set<string>();
      const passes = prioritizeUnattempted ? [event.eventId, undefined] : [undefined];
      for (const unattemptedEventId of passes) {
        for await (const page of activeSubscriptions(
          config.subscriptions, selection, options?.signal, unattemptedEventId,
        )) {
          const current = page.filter(({ subscriptionId }) => {
            if (seen.has(subscriptionId)) return false;
            seen.add(subscriptionId);
            return true;
          });
          try {
            await dispatchDestinationBatches(current, options, deliver);
          } catch (error) {
            failedSelection = true;
            selectionError ??= error;
          }
        }
      }
      throwIfWebhookAborted(options?.signal);
      if (failedSelection) throw selectionError;
      if (failed !== undefined) throw asError(failed);
      return Object.freeze({
        selected: true,
        planned,
        delivered,
        skipped,
      });
    },
  });
}
