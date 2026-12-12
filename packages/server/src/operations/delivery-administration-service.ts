import {
  StableError,
  createPublicCursorQuery,
  requireIdentifier,
  requirePublishableNotificationTemplate,
  type NotificationTemplateAdministrationStore,
  type OutboxAdministrationStore,
  type OutboxAttempt,
  type OutboxRecord,
  type PublicCursorQuery,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { BOOKING_NOTIFICATION_EVENT_TYPES } from "@reserbase/notifications";

import {
  operationResult,
  organizationScope,
  tenantRecordNotFound,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

export type ProviderSupportState = "AVAILABLE" | "DEGRADED" | "UNCONFIGURED";

export interface ProviderStateView {
  readonly providerId: string;
  readonly kind: "NOTIFICATION" | "WEBHOOK" | "PAYMENT";
  readonly required: boolean;
  readonly state: ProviderSupportState;
  readonly errorCode: string | null;
}

function validation(message: string): never {
  throw new StableError("VALIDATION_FAILED", message);
}

function record(value: unknown, label: string) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return validation(`${label} is invalid.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function idempotencyKey(value: unknown) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > 512
  ) return validation("The idempotency key is invalid.");
  return value.normalize("NFC").trim();
}

function identifier(value: unknown, label: string) {
  try {
    return requireIdentifier(value);
  } catch {
    return validation(`${label} is invalid.`);
  }
}

function template(
  context: TrustedOrganizationContext,
  input: Readonly<Record<string, unknown>>,
  extraFields?: (eventType: string) => readonly string[],
) {
  try {
    const eventType = input.eventType;
    if (typeof eventType !== "string" || !BOOKING_NOTIFICATION_EVENT_TYPES.some((event) => event === eventType)) {
      throw new TypeError("Unsupported notification event.");
    }
    const bookingEvent = eventType.startsWith("booking.") || eventType === "waitlist.offered";
    const supportedFields = new Set([
      "aggregateId",
      ...(bookingEvent ? ["bookingId"] : []),
      ...(extraFields?.(eventType) ?? []),
    ]);
    return requirePublishableNotificationTemplate({
      organizationId: context.organizationId,
      templateId: input.templateId,
      eventType,
      locale: input.locale,
      revision: input.revision,
      lifecycleState: input.lifecycleState,
      subject: input.subject,
      text: input.text,
      html: input.html,
    }, supportedFields);
  } catch {
    return validation("The notification template is invalid.");
  }
}

function providerState(value: ProviderStateView): ProviderStateView {
  const providerId = identifier(value.providerId, "Provider identifier");
  if (
    (value.kind !== "NOTIFICATION"
      && value.kind !== "WEBHOOK"
      && value.kind !== "PAYMENT")
    || (value.state !== "AVAILABLE"
      && value.state !== "DEGRADED"
      && value.state !== "UNCONFIGURED")
    || typeof value.required !== "boolean"
    || (value.errorCode !== null
      && (
        typeof value.errorCode !== "string"
        || !/^[A-Z][A-Z0-9_]{0,127}$/u.test(value.errorCode)
      ))
    || (value.state === "AVAILABLE" && value.errorCode !== null)
  ) {
    throw new TypeError("Provider state configuration is invalid.");
  }
  return Object.freeze({
    providerId,
    kind: value.kind,
    required: value.required,
    state: value.state,
    errorCode: value.errorCode,
  });
}

function cursorIdentifier(query: PublicCursorQuery) {
  if (query.cursor === null) return null;
  const decoded = Buffer.from(query.cursor, "base64url").toString("utf8");
  if (Buffer.from(decoded, "utf8").toString("base64url") !== query.cursor) {
    return validation("The provider-state cursor is invalid.");
  }
  return identifier(decoded, "Provider-state cursor");
}

function deadLetterView(record: OutboxRecord) {
  return Object.freeze({
    schemaVersion: record.schemaVersion,
    eventId: record.eventId,
    eventType: record.eventType,
    scope: record.scope,
    aggregate: record.aggregate,
    jobId: record.jobId,
    occurredAt: record.occurredAt,
    availableAt: record.availableAt,
    state: record.state,
    attemptLimit: record.attemptLimit,
    attemptCount: record.attemptCount,
  });
}

function attemptView(attempt: OutboxAttempt) {
  return Object.freeze({
    attemptNumber: attempt.attemptNumber,
    startedAt: attempt.startedAt,
    completedAt: attempt.completedAt,
    outcome: attempt.outcome,
    classification: attempt.classification,
    errorCode: attempt.errorCode,
    errorMessage: attempt.errorMessage,
  });
}

export function createDeliveryAdministrationOperationServices(config: Readonly<{
  mutations: OrganizationMutationSupport;
  notifications: NotificationTemplateAdministrationStore;
  outbox: OutboxAdministrationStore;
  providerStates: readonly ProviderStateView[];
  additionalTemplateFields?: (eventType: string) => readonly string[];
}>) {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.mutations?.execute !== "function"
    || typeof config.notifications?.list !== "function"
    || typeof config.notifications?.findById !== "function"
    || typeof config.notifications?.putTemplate !== "function"
    || typeof config.notifications?.disableTemplate !== "function"
    || typeof config.outbox?.listDeadLetters !== "function"
    || typeof config.outbox?.findDeadLetter !== "function"
    || typeof config.outbox?.listAttempts !== "function"
    || typeof config.outbox?.replayDeadLetter !== "function"
    || !Array.isArray(config.providerStates)
    || (config.additionalTemplateFields !== undefined && typeof config.additionalTemplateFields !== "function")
  ) throw new TypeError("Delivery administration configuration is invalid.");
  const states = Object.freeze(config.providerStates.map(providerState).sort(
    (left, right) => left.providerId.localeCompare(right.providerId),
  ));
  if (new Set(states.map(({ providerId }) => providerId)).size !== states.length) {
    throw new TypeError("Provider state configuration contains a duplicate.");
  }

  return Object.freeze({
    notificationTemplate: Object.freeze({
      async list(context: TrustedOrganizationContext, query: PublicCursorQuery) {
        return operationResult(
          "VALUE",
          await config.notifications.list(context.organizationId, query),
        );
      },
      async read(context: TrustedOrganizationContext, templateId: string) {
        const value = await config.notifications.findById(
          context.organizationId,
          identifier(templateId, "Notification template identifier"),
        );
        if (value === null) throw tenantRecordNotFound();
        return operationResult("VALUE", value);
      },
      async put(context: TrustedOrganizationContext, supplied: unknown) {
        const input = record(supplied, "Notification template input");
        const accepted = template(context, input, config.additionalTemplateFields);
        return config.mutations.execute(context, {
          operationId: "notificationTemplate.put",
          idempotencyKey: idempotencyKey(input.idempotencyKey),
          requestValue: input,
          action: "notification_template.put",
          target: { type: "notification-template", id: accepted.templateId },
          category: "VALUE",
          run: () => config.notifications.putTemplate(accepted),
        });
      },
      async disable(context: TrustedOrganizationContext, supplied: unknown) {
        const input = record(supplied, "Notification template disable input");
        const templateId = identifier(
          input.templateId,
          "Notification template identifier",
        );
        return config.mutations.execute(context, {
          operationId: "notificationTemplate.disable",
          idempotencyKey: idempotencyKey(input.idempotencyKey),
          requestValue: input,
          action: "notification_template.disabled",
          target: { type: "notification-template", id: templateId },
          category: "EMPTY",
          async run() {
            const disabled = await config.notifications.disableTemplate({
              organizationId: context.organizationId,
              templateId,
            });
            if (disabled === null) throw tenantRecordNotFound();
            return disabled;
          },
        });
      },
    }),
    providerState: Object.freeze({
      async list(
        _context: TrustedOrganizationContext,
        suppliedQuery: PublicCursorQuery,
      ) {
        const query = createPublicCursorQuery(suppliedQuery);
        const cursor = cursorIdentifier(query);
        const remaining = cursor === null
          ? states
          : states.filter(({ providerId }) => providerId > cursor);
        const items = remaining.slice(0, query.limit);
        return operationResult("VALUE", Object.freeze({
          items,
          nextCursor: remaining.length > query.limit
            ? Buffer.from(items.at(-1)!.providerId, "utf8").toString("base64url")
            : null,
        }));
      },
    }),
    deadLetter: Object.freeze({
      async list(context: TrustedOrganizationContext, query: PublicCursorQuery) {
        const page = await config.outbox.listDeadLetters(
          organizationScope(context),
          query,
        );
        return operationResult("VALUE", Object.freeze({
          items: Object.freeze(page.items.map(deadLetterView)),
          nextCursor: page.nextCursor,
        }));
      },
      async read(context: TrustedOrganizationContext, eventId: string) {
        const acceptedEventId = identifier(eventId, "Dead-letter event identifier");
        const value = await config.outbox.findDeadLetter(
          organizationScope(context),
          acceptedEventId,
        );
        if (value === null) {
          throw new StableError(
            "OUTBOX_DEAD_LETTER_NOT_FOUND",
            "The dead-letter outbox event was not found.",
          );
        }
        return operationResult("VALUE", Object.freeze({
          record: deadLetterView(value),
          attempts: Object.freeze((await config.outbox.listAttempts(
            acceptedEventId,
          )).map(attemptView)),
          nextRetryAt: null,
        }));
      },
      async replay(context: TrustedOrganizationContext, supplied: unknown) {
        const input = record(supplied, "Dead-letter replay input");
        const eventId = identifier(input.eventId, "Dead-letter event identifier");
        return config.mutations.execute(context, {
          operationId: "deadLetter.replay",
          idempotencyKey: idempotencyKey(input.idempotencyKey),
          requestValue: input,
          action: "dead_letter.replayed",
          target: { type: "outbox-event", id: eventId },
          category: "ACCEPTED",
          async run() {
            return deadLetterView(await config.outbox.replayDeadLetter(
              organizationScope(context),
              eventId,
              async (scope, outboxRecord) => (
                scope.kind === "ORGANIZATION"
                && outboxRecord.scope.kind === "ORGANIZATION"
                && scope.organizationId === outboxRecord.scope.organizationId
              ),
            ));
          },
        });
      },
    }),
  });
}
