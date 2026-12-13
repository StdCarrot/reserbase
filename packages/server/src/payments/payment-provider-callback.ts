import { createHash } from "node:crypto";

import {
  StableError,
  requireIdentifier,
  requireOrganizationContext,
  type OutboxClaimedRecord,
  type OutboxRecord,
  type OutboxStore,
  type PaymentProvider,
  type PaymentProviderEvent,
  type PaymentProviderWebhookInput,
  type ReserbaseRequestContext,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import type { DataSource } from "typeorm";

import type {
  PublicAuthorizationService,
} from "../authorization/authorization-service.js";
import { JobPermanentError } from "../jobs/job-errors.js";
import type { RegisteredJob } from "../jobs/job-registry.js";
import {
  CORE_OPERATION_CATALOG,
  type PublicOperationDefinition,
} from "../operations/core-operation-catalog.js";
import { createPaymentSagaService } from "./payment-service.js";

export const PAYMENT_PROVIDER_CALLBACK_JOB_ID =
  "delivery.payment-provider-callback" as const;

const CALLBACK_EVENT_TYPE = "payment-provider.callback-received" as const;
const callbackDefinitions = new Map(CORE_OPERATION_CATALOG.map((definition) => (
  [definition.operationId, definition]
)));

export interface PaymentProviderCallbackIngress {
  accept(input: PaymentProviderWebhookInput): Promise<Readonly<OutboxRecord & {
    providerEventId: string;
  }>>;
}

function positiveSafeInteger(value: unknown, label: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value as number;
}

function paymentProviderEvent(value: unknown): PaymentProviderEvent {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new TypeError("Payment provider callback event is invalid.");
  }
  const event = value as Readonly<Record<string, unknown>>;
  const keys = [
    "amountMinor",
    "currency",
    "eventId",
    "intentKind",
    "kind",
    "organizationId",
    "providerReference",
    "providerSequence",
    "reserbaseIntentId",
  ] as const;
  if (
    Object.keys(event).length !== keys.length
    || Object.keys(event).some((key) => !keys.includes(key as never))
    || (event.intentKind !== "PAYMENT" && event.intentKind !== "REFUND")
    || typeof event.kind !== "string"
    || (
      event.intentKind === "PAYMENT"
        ? !["PENDING", "CAPTURED", "DECLINED", "CANCELLED", "FAILED"]
            .includes(event.kind)
        : !["PENDING", "SUCCEEDED", "FAILED"].includes(event.kind)
    )
    || typeof event.currency !== "string"
    || !/^[A-Z]{3}$/u.test(event.currency)
    || typeof event.providerReference !== "string"
    || event.providerReference.trim().length === 0
    || Array.from(event.providerReference).length > 255
  ) {
    throw new TypeError("Payment provider callback event is invalid.");
  }
  return Object.freeze({
    amountMinor: positiveSafeInteger(
      event.amountMinor,
      "Payment provider callback amount",
    ),
    currency: event.currency,
    eventId: requireIdentifier(event.eventId),
    intentKind: event.intentKind,
    kind: event.kind as PaymentProviderEvent["kind"],
    organizationId: requireIdentifier(event.organizationId),
    providerReference: event.providerReference,
    providerSequence: positiveSafeInteger(
      event.providerSequence,
      "Payment provider callback sequence",
    ),
    reserbaseIntentId: requireIdentifier(event.reserbaseIntentId),
  });
}

function callbackPayload(event: PaymentProviderEvent) {
  return Object.freeze({
    amountMinor: event.amountMinor,
    currency: event.currency,
    eventId: event.eventId,
    intentKind: event.intentKind,
    kind: event.kind,
    organizationId: event.organizationId,
    providerReference: event.providerReference,
    providerSequence: event.providerSequence,
    reserbaseIntentId: event.reserbaseIntentId,
  });
}

function callbackOutboxId(event: PaymentProviderEvent) {
  // An organization has one configured provider account in this payment boundary.
  return createHash("sha256").update(JSON.stringify([
    CALLBACK_EVENT_TYPE, event.organizationId, event.eventId,
  ])).digest("hex");
}

function operationDefinition(event: PaymentProviderEvent) {
  const operationId = event.intentKind === "PAYMENT"
    ? "paymentIntent.reconcile"
    : "refundIntent.reconcile";
  const definition = callbackDefinitions.get(operationId);
  if (definition === undefined) {
    throw new TypeError(`Payment callback operation ${operationId} is missing.`);
  }
  return definition;
}

function callbackContext(
  event: PaymentProviderEvent,
  servicePrincipalId: string,
): ReserbaseRequestContext {
  const permissionId = event.intentKind === "PAYMENT"
    ? "reserbase.payment.manage"
    : "reserbase.refund.manage";
  return Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId: servicePrincipalId,
    }),
    organizationId: event.organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([Object.freeze({ permissionId })]),
    requestId: `payment-callback:${event.eventId}`,
  });
}

async function authorizeCallback(
  authorization: PublicAuthorizationService,
  servicePrincipalId: string,
  event: PaymentProviderEvent,
): Promise<TrustedOrganizationContext> {
  const context = callbackContext(event, servicePrincipalId);
  const scope = await authorization.authorize(
    context,
    operationDefinition(event) as PublicOperationDefinition,
    Object.freeze({
      recordScopeTarget: {
        kind: event.intentKind === "PAYMENT" ? "PAYMENT_INTENT" as const : "REFUND_INTENT" as const,
        id: event.reserbaseIntentId,
      },
    }),
  );
  if (scope.kind !== "ORGANIZATION") {
    throw new StableError(
      "AUTHORIZATION_DENIED",
      "The payment provider callback requires organization authorization.",
    );
  }
  return requireOrganizationContext(context);
}

function servicePrincipalId(value: unknown) {
  return requireIdentifier(value);
}

function attemptLimit(value: unknown) {
  const accepted = positiveSafeInteger(
    value,
    "Payment provider callback attempt limit",
  );
  if (accepted > 100) {
    throw new TypeError("Payment provider callback attempt limit is invalid.");
  }
  return accepted;
}

export function createPaymentProviderCallbackIngress(config: Readonly<{
  attemptLimit: number;
  authorization: PublicAuthorizationService;
  outbox: OutboxStore;
  provider: PaymentProvider;
  servicePrincipalId: string;
}>): PaymentProviderCallbackIngress {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.authorization?.authorize !== "function"
    || typeof config.outbox?.append !== "function"
    || typeof config.provider?.verifyWebhook !== "function"
  ) {
    throw new TypeError("Payment provider callback ingress is invalid.");
  }
  const actor = servicePrincipalId(config.servicePrincipalId);
  const limit = attemptLimit(config.attemptLimit);
  return Object.freeze({
    async accept(input: PaymentProviderWebhookInput) {
      if (
        typeof input !== "object"
        || input === null
        || !(input.body instanceof Uint8Array)
        || typeof input.signature !== "string"
        || input.signature.length === 0
      ) {
        throw new TypeError("Payment provider callback input is invalid.");
      }
      const event = paymentProviderEvent(await config.provider.verifyWebhook({
        body: input.body,
        signature: input.signature,
      }));
      await authorizeCallback(config.authorization, actor, event);
      const accepted = await config.outbox.append({
        schemaVersion: 1,
        eventId: callbackOutboxId(event),
        eventType: CALLBACK_EVENT_TYPE,
        scope: {
          kind: "ORGANIZATION",
          organizationId: event.organizationId,
        },
        aggregate: {
          type: event.intentKind === "PAYMENT"
            ? "payment-intent"
            : "refund-intent",
          id: event.reserbaseIntentId,
        },
        payload: callbackPayload(event),
        jobId: PAYMENT_PROVIDER_CALLBACK_JOB_ID,
        attemptLimit: limit,
      });
      return Object.freeze({ ...accepted, providerEventId: event.eventId });
    },
  });
}

function eventFromOutbox(record: OutboxClaimedRecord) {
  if (
    record.jobId !== PAYMENT_PROVIDER_CALLBACK_JOB_ID
    || record.eventType !== CALLBACK_EVENT_TYPE
    || record.scope.kind !== "ORGANIZATION"
  ) {
    throw new JobPermanentError(
      "PAYMENT_PROVIDER_CALLBACK_INVALID",
      "The payment provider callback job record is invalid.",
    );
  }
  let event: PaymentProviderEvent;
  try {
    event = paymentProviderEvent(record.payload);
  } catch (error) {
    throw new JobPermanentError(
      "PAYMENT_PROVIDER_CALLBACK_INVALID",
      "The payment provider callback job payload is invalid.",
    );
  }
  const expectedAggregateType = event.intentKind === "PAYMENT"
    ? "payment-intent"
    : "refund-intent";
  if (
    (record.eventId !== callbackOutboxId(event) && record.eventId !== event.eventId)
    || record.scope.organizationId !== event.organizationId
    || record.aggregate.type !== expectedAggregateType
    || record.aggregate.id !== event.reserbaseIntentId
  ) {
    throw new JobPermanentError(
      "PAYMENT_PROVIDER_CALLBACK_INVALID",
      "The payment provider callback job crossed its trusted boundary.",
    );
  }
  return event;
}

export function createPaymentProviderCallbackReconciliationHandler(
  config: Readonly<{
    authorization: PublicAuthorizationService;
    dataSource: DataSource;
    servicePrincipalId: string;
  }>,
): RegisteredJob {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.authorization?.authorize !== "function"
    || !config.dataSource?.isInitialized
  ) {
    throw new TypeError(
      "Payment provider callback reconciliation configuration is invalid.",
    );
  }
  const actor = servicePrincipalId(config.servicePrincipalId);
  const saga = createPaymentSagaService({ dataSource: config.dataSource });
  return Object.freeze({
    jobId: PAYMENT_PROVIDER_CALLBACK_JOB_ID,
    async run(record: OutboxClaimedRecord) {
      const event = eventFromOutbox(record);
      try {
        const context = await authorizeCallback(
          config.authorization,
          actor,
          event,
        );
        await saga.reconcileProviderEvent(context, event);
      } catch (error) {
        if (error instanceof StableError) {
          throw new JobPermanentError(error.code, error.message);
        }
        throw error;
      }
    },
  });
}
