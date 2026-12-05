import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";

import type {
  PaymentProvider,
  WebhookSecretStore,
} from "@reserbase/core";
import type { PublicBookingCreationPreparation } from "../bookings/booking-service.js";
import {
  createNodeWebhookHttpTransport,
  createWebhookHandler,
  createWebhookNetworkPolicy,
} from "@reserbase/notifications";
import { createReferencePaymentProvider } from "@reserbase/payments";
import {
  createTypeOrmOutboxRepository,
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmWebhookRepository,
  createTypeOrmBookingDeliveryProgressRepository,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";

import {
  createPublicAuthorizationService,
} from "../authorization/authorization-service.js";
import {
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  createBookingDomainDeliveryHandler,
  createWebhookDeliveryEffect,
} from "../jobs/handlers/booking-domain-delivery.js";
import {
  createJobRegistry,
  type JobRegistry,
} from "../jobs/job-registry.js";
import type { ProviderStateView } from "../operations/delivery-administration-service.js";
import {
  PAYMENT_PROVIDER_CALLBACK_JOB_ID,
  createPaymentProviderCallbackIngress,
  createPaymentProviderCallbackReconciliationHandler,
} from "../payments/payment-provider-callback.js";
import {
  PAYMENT_PROVIDER_JOB_ID,
  createPaymentProviderDispatchHandler,
  createRejectedBookingRefundRecoveryEffect,
} from "../payments/payment-service.js";
import { createWaitlistPromotionJob } from "../waitlist/promotion-job.js";
import { WAITLIST_PROMOTION_JOB_ID } from "../waitlist/promotion-outbox.js";

export const REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID =
  "reference-delivery-service" as const;

const DELIVERY_JOB_IDS = Object.freeze([
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  PAYMENT_PROVIDER_JOB_ID,
  PAYMENT_PROVIDER_CALLBACK_JOB_ID,
  WAITLIST_PROMOTION_JOB_ID,
] as const);

export interface ReferenceDeliveryRuntime {
  readonly callbackIngress: ReturnType<
    typeof createPaymentProviderCallbackIngress
  >;
  readonly paymentProvider: PaymentProvider;
  readonly providerStates: readonly ProviderStateView[];
  readonly registry: JobRegistry;
}

export interface ReferenceDeliveryComposition {
  readonly registry: JobRegistry;
  resolveRuntime(): Promise<ReferenceDeliveryRuntime>;
}

function retryableSingleFlight<T>(initialize: () => Promise<T>) {
  let current: Promise<T> | undefined;
  return () => {
    if (current !== undefined) return current;
    const pending = Promise.resolve().then(initialize);
    current = pending;
    void pending.catch(() => {
      if (current === pending) current = undefined;
    });
    return pending;
  };
}

function providerState(
  providerId: string,
  kind: ProviderStateView["kind"],
  capability: unknown,
  errorCode: string,
): ProviderStateView {
  const configured = typeof capability === "function";
  return Object.freeze({
    providerId,
    kind,
    required: false,
    state: configured ? "AVAILABLE" : "UNCONFIGURED",
    errorCode: configured ? null : errorCode,
  });
}

export function createReferencePaymentWebhookSecret(key: Uint8Array) {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) {
    throw new TypeError("Reference payment webhook key is invalid.");
  }
  return createHmac("sha256", key)
    .update("reserbase-reference-payment-webhook-v1")
    .digest("base64url");
}

export function createReferenceDeliveryComposition(config: Readonly<{
  credentialProtectionKey: Uint8Array;
  dataSource: DataSource;
  initializeDataSource(): Promise<DataSource>;
  preparePublicCreation?: PublicBookingCreationPreparation;
  webhookSecrets: WebhookSecretStore;
}>): ReferenceDeliveryComposition {
  if (
    typeof config !== "object"
    || config === null
    || !(config.credentialProtectionKey instanceof Uint8Array)
    || typeof config.dataSource !== "object"
    || config.dataSource === null
    || typeof config.initializeDataSource !== "function"
    || typeof config.webhookSecrets?.resolve !== "function"
  ) {
    throw new TypeError("Reference delivery composition is invalid.");
  }
  const resolveRuntime = retryableSingleFlight(async () => {
    const dataSource = await config.initializeDataSource();
    if (dataSource !== config.dataSource || !dataSource.isInitialized) {
      throw new TypeError(
        "Reference delivery composition requires its initialized DataSource.",
      );
    }
    const authorization = createPublicAuthorizationService({
      state: createTypeOrmPublicAuthorizationStateRepository(dataSource),
    });
    const paymentProvider = createReferencePaymentProvider({
      webhookSecret: createReferencePaymentWebhookSecret(
        config.credentialProtectionKey,
      ),
    });
    const webhookRepository = createTypeOrmWebhookRepository(dataSource);
    const webhookHandler = createWebhookHandler({
      subscriptions: webhookRepository,
      deliveries: webhookRepository,
      secrets: config.webhookSecrets,
      networkPolicy: createWebhookNetworkPolicy({
        async resolve(hostname) {
          const addresses = await lookup(hostname, {
            all: true,
            verbatim: true,
          });
          return Object.freeze(addresses.map(({ address, family }) => (
            Object.freeze({ address, family: family as 4 | 6 })
          )));
        },
      }),
      http: createNodeWebhookHttpTransport(),
    });
    const registry = createJobRegistry([
      createBookingDomainDeliveryHandler({
        progress: createTypeOrmBookingDeliveryProgressRepository(dataSource),
        effects: [
          // Rejected bookings queued before the transactional refund hook still need recovery.
          createRejectedBookingRefundRecoveryEffect({
            actorPrincipalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
            dataSource,
          }),
          createWebhookDeliveryEffect(webhookHandler),
        ],
      }),
      createPaymentProviderDispatchHandler({
        actorPrincipalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
        dataSource,
        provider: paymentProvider,
      }),
      createPaymentProviderCallbackReconciliationHandler({
        authorization,
        dataSource,
        servicePrincipalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      }),
      createWaitlistPromotionJob({
        actorPrincipalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
        dataSource,
        preparePublicCreation: config.preparePublicCreation,
      }),
    ]);
    const callbackIngress = createPaymentProviderCallbackIngress({
      attemptLimit: 8,
      authorization,
      outbox: createTypeOrmOutboxRepository(dataSource),
      provider: paymentProvider,
      servicePrincipalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    });
    const providerStates = Object.freeze([
      providerState(
        "payment.reference",
        "PAYMENT",
        paymentProvider.verifyWebhook,
        "PAYMENT_REFERENCE_NOT_CONFIGURED",
      ),
      providerState("smtp", "NOTIFICATION", undefined, "SMTP_NOT_CONFIGURED"),
      providerState(
        "webhook",
        "WEBHOOK",
        webhookHandler.handle,
        "WEBHOOK_NOT_CONFIGURED",
      ),
    ]);
    return Object.freeze({
      callbackIngress,
      paymentProvider,
      providerStates,
      registry,
    });
  });
  const registry = createJobRegistry(DELIVERY_JOB_IDS.map((jobId) => ({
    jobId,
    async run(event, context) {
      const handler = (await resolveRuntime()).registry.resolve(jobId);
      if (handler === null) {
        throw new TypeError(`Reference delivery job ${jobId} is missing.`);
      }
      await handler.run(event, context);
    },
  })));
  return Object.freeze({ registry, resolveRuntime });
}
