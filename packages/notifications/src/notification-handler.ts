import {
  createNotificationSafeFailureMetadata,
  requireCreatedNotificationAudiencePlan,
  type NotificationAudienceResolver,
  type NotificationAudienceEvent,
  type NotificationDelivery,
  type NotificationDeliveryIdentity,
  type NotificationDeliveryPlanInput,
  type NotificationDeliveryStore,
  type NotificationTemplateStore,
  type OutboxClaimedRecord,
} from "@reserbase/core";

import { createNotificationDeliveryIdentity } from "./delivery-identity.js";
import { selectNotificationEvent } from "./events/notification-event.js";
import { renderNotificationTemplate } from "./templates/render-template.js";
import { resolveNotificationTemplate } from "./templates/template-store.js";
import {
  SmtpTransportError,
  type SmtpMessage,
  type SmtpTransport,
} from "./transports/smtp.js";

export interface NotificationHandlerResult {
  readonly selected: boolean;
  readonly planned: number;
  readonly delivered: number;
  readonly skipped: number;
}

export interface NotificationHandler {
  handle(
    record: OutboxClaimedRecord,
    options?: Readonly<{ signal?: AbortSignal }>,
  ): Promise<NotificationHandlerResult>;
}

export interface NotificationHandlerConfig {
  readonly audienceResolver: NotificationAudienceResolver;
  readonly templateStore: NotificationTemplateStore;
  readonly deliveryStore: NotificationDeliveryStore;
  readonly transport: Pick<SmtpTransport, "send">;
}

function emptyResult(): NotificationHandlerResult {
  return Object.freeze({
    selected: false,
    planned: 0,
    delivered: 0,
    skipped: 0,
  });
}

function sameRendered(
  left: NotificationDelivery["rendered"],
  right: NotificationDelivery["rendered"],
) {
  return left.subject === right.subject
    && left.text === right.text
    && left.html === right.html;
}

function assertDeliveryBoundary(
  delivery: NotificationDelivery,
  planned: NotificationDeliveryPlanInput["deliveries"][number],
) {
  if (
    typeof delivery !== "object"
    || delivery === null
    || delivery.deliveryId !== planned.deliveryId
    || delivery.organizationId !== planned.organizationId
    || delivery.eventId !== planned.eventId
    || delivery.channel !== planned.channel
    || delivery.stableRecipientId !== planned.stableRecipientId
    || delivery.address !== planned.address
    || delivery.locale !== planned.locale
    || delivery.templateId !== planned.templateId
    || delivery.templateEventType !== planned.templateEventType
    || delivery.templateLocale !== planned.templateLocale
    || delivery.templateRevision !== planned.templateRevision
    || delivery.messageId !== planned.messageId
    || !sameRendered(delivery.rendered, planned.rendered)
    || !["PENDING", "DELIVERED"].includes(delivery.state)
    || !Number.isSafeInteger(delivery.attemptCount)
    || delivery.attemptCount < 0
  ) {
    throw new TypeError(
      "Notification delivery store crossed the prepared event boundary.",
    );
  }
  return delivery;
}

function validatePreparedPlan(
  prepared: readonly NotificationDelivery[],
  planned: NotificationDeliveryPlanInput["deliveries"],
) {
  if (!Array.isArray(prepared) || prepared.length !== planned.length) {
    throw new TypeError("Notification delivery store returned an incomplete plan.");
  }
  const plannedById = new Map(planned.map((entry) => [entry.deliveryId, entry]));
  const accepted = new Map<string, NotificationDelivery>();
  for (let index = 0; index < prepared.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(prepared, String(index));
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError("Notification delivery store returned an incomplete plan.");
    }
    const delivery = descriptor.value as NotificationDelivery;
    const expected = typeof delivery === "object" && delivery !== null
      ? plannedById.get(delivery.deliveryId)
      : undefined;
    if (expected === undefined || accepted.has(delivery.deliveryId)) {
      throw new TypeError("Notification delivery store returned a conflicting plan.");
    }
    accepted.set(delivery.deliveryId, assertDeliveryBoundary(delivery, expected));
  }
  return planned.map((entry) => accepted.get(entry.deliveryId)!);
}

function assertStoredDelivery(
  delivery: NotificationDelivery,
  event: NotificationAudienceEvent,
) {
  if (typeof delivery !== "object" || delivery === null) {
    throw new TypeError("Notification delivery store returned an invalid prepared plan.");
  }
  const expectedIdentity = createNotificationDeliveryIdentity({
    eventId: event.eventId,
    channel: "SMTP",
    stableRecipientId: delivery.stableRecipientId,
  });
  if (
    delivery.organizationId !== event.organizationId
    || delivery.eventId !== event.eventId
    || delivery.channel !== "SMTP"
    || delivery.deliveryId !== expectedIdentity.deliveryId
    || delivery.messageId !== expectedIdentity.messageId
    || delivery.templateEventType !== event.eventType
    || delivery.locale !== delivery.templateLocale
    || typeof delivery.address !== "string"
    || typeof delivery.templateId !== "string"
    || typeof delivery.rendered?.subject !== "string"
    || typeof delivery.rendered?.text !== "string"
    || (delivery.rendered.html !== null && typeof delivery.rendered.html !== "string")
    || !["PENDING", "DELIVERED"].includes(delivery.state)
    || !Number.isSafeInteger(delivery.attemptCount)
    || delivery.attemptCount < 0
  ) {
    throw new TypeError("Notification delivery store crossed the prepared event boundary.");
  }
  return delivery;
}

function validatePreviouslyPreparedPlan(
  prepared: readonly NotificationDelivery[],
  event: NotificationAudienceEvent,
) {
  if (!Array.isArray(prepared) || prepared.length === 0 || prepared.length > 100) {
    throw new TypeError("Notification delivery store returned an invalid prepared plan.");
  }
  const deliveryIds = new Set<string>();
  const recipientIds = new Set<string>();
  const accepted: NotificationDelivery[] = [];
  for (let index = 0; index < prepared.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(prepared, String(index));
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError("Notification delivery store returned an incomplete plan.");
    }
    const delivery = assertStoredDelivery(
      descriptor.value as NotificationDelivery,
      event,
    );
    if (
      deliveryIds.has(delivery.deliveryId)
      || recipientIds.has(delivery.stableRecipientId)
    ) {
      throw new TypeError("Notification delivery store returned a conflicting plan.");
    }
    deliveryIds.add(delivery.deliveryId);
    recipientIds.add(delivery.stableRecipientId);
    accepted.push(delivery);
  }
  return Object.freeze(accepted);
}

function identity(delivery: NotificationDelivery): NotificationDeliveryIdentity {
  return Object.freeze({
    organizationId: delivery.organizationId,
    eventId: delivery.eventId,
    deliveryId: delivery.deliveryId,
  });
}

function transportFailure(error: unknown) {
  if (error instanceof SmtpTransportError) {
    return Object.freeze({ error, failure: error.failure });
  }
  const failure = createNotificationSafeFailureMetadata(
    "SMTP_CONNECTION_FAILED",
  );
  return Object.freeze({
    error: new SmtpTransportError(failure.code),
    failure,
  });
}

function assertConfig(config: NotificationHandlerConfig) {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.audienceResolver?.resolve !== "function"
    || typeof config.templateStore?.findActive !== "function"
    || typeof config.deliveryStore?.findPreparedPlan !== "function"
    || typeof config.deliveryStore?.preparePlan !== "function"
    || typeof config.deliveryStore?.beginAttempt !== "function"
    || typeof config.deliveryStore?.markDelivered !== "function"
    || typeof config.deliveryStore?.markFailed !== "function"
    || typeof config.transport?.send !== "function"
  ) {
    throw new TypeError("Notification handler configuration is invalid.");
  }
}

export function createNotificationHandler(
  config: NotificationHandlerConfig,
): NotificationHandler {
  assertConfig(config);
  return Object.freeze({
    async handle(
      record: OutboxClaimedRecord,
      options?: Readonly<{ signal?: AbortSignal }>,
    ) {
      const event = selectNotificationEvent(record);
      if (event === null) return emptyResult();
      const existing = await config.deliveryStore.findPreparedPlan({
        organizationId: event.organizationId,
        eventId: event.eventId,
      });
      const prepared = existing === null
        ? await (async () => {
          const audience = requireCreatedNotificationAudiencePlan(
            await config.audienceResolver.resolve(event),
            event,
          );
          const planned = await Promise.all(audience.recipients.map(async (recipient) => {
            const template = await resolveNotificationTemplate({
              event,
              userLocale: recipient.userLocale,
              organizationLocale: recipient.organizationLocale,
              store: config.templateStore,
            });
            const rendered = renderNotificationTemplate(template, recipient.values);
            const deliveryIdentity = createNotificationDeliveryIdentity({
              eventId: event.eventId,
              channel: "SMTP",
              stableRecipientId: recipient.stableRecipientId,
            });
            return Object.freeze({
              ...deliveryIdentity,
              organizationId: event.organizationId,
              eventId: event.eventId,
              channel: "SMTP" as const,
              stableRecipientId: recipient.stableRecipientId,
              address: recipient.address,
              locale: template.locale,
              templateId: template.templateId,
              templateEventType: template.eventType,
              templateLocale: template.locale,
              templateRevision: template.revision,
              rendered,
            });
          }));
          return validatePreparedPlan(
            await config.deliveryStore.preparePlan(Object.freeze({
              organizationId: event.organizationId,
              eventId: event.eventId,
              deliveries: Object.freeze(planned),
            })),
            planned,
          );
        })()
        : validatePreviouslyPreparedPlan(existing, event);
      let delivered = 0;
      let skipped = 0;
      let failed: SmtpTransportError | undefined;
      for (const stored of prepared) {
        if (stored.state === "DELIVERED") {
          skipped += 1;
          continue;
        }
        if (options?.signal?.aborted === true) {
          throw new SmtpTransportError("SMTP_ABORTED");
        }
        const deliveryIdentity = identity(stored);
        const begun = assertDeliveryBoundary(
          await config.deliveryStore.beginAttempt(deliveryIdentity),
          stored,
        );
        if (begun.state === "DELIVERED") {
          skipped += 1;
          continue;
        }
        const message: SmtpMessage = Object.freeze({
          deliveryId: begun.deliveryId,
          messageId: begun.messageId,
          to: begun.address,
          subject: begun.rendered.subject,
          text: begun.rendered.text,
          html: begun.rendered.html,
        });
        try {
          const result = await config.transport.send(message, {
            signal: options?.signal,
          });
          if (
            typeof result !== "object"
            || result === null
            || result.accepted !== true
          ) {
            throw new SmtpTransportError("SMTP_PROTOCOL_FAILED");
          }
        } catch (error) {
          const safe = transportFailure(error);
          await config.deliveryStore.markFailed(deliveryIdentity, safe.failure);
          failed ??= safe.error;
          continue;
        }
        const completed = assertDeliveryBoundary(
          await config.deliveryStore.markDelivered(deliveryIdentity),
          stored,
        );
        if (completed.state !== "DELIVERED") {
          throw new TypeError("Notification delivery store did not mark delivery complete.");
        }
        delivered += 1;
      }
      if (failed !== undefined) throw failed;
      return Object.freeze({
        selected: true,
        planned: prepared.length,
        delivered,
        skipped,
      });
    },
  });
}
