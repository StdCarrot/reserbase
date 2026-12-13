import {
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";

import {
  requireIdentifier,
  type PaymentProvider,
  type PaymentProviderCancellationResult,
  type PaymentProviderCaptureResult,
  type PaymentProviderRefundResult,
} from "@reserbase/core";

import { createPaymentProviderInput } from "./payment-intent.js";
import {
  PaymentProviderContractError,
  PaymentProviderTimeoutError,
  requireProviderEvent,
  requireProviderReference,
  throwIfAborted,
  type ReferenceProviderScenario,
} from "./provider-contract.js";
import { createRefundProviderInput } from "./refund-intent.js";

type StoredPayment = Readonly<{
  fingerprint: string;
  creation: PaymentProviderCaptureResult;
  cancellation?: PaymentProviderCancellationResult;
}>;
type StoredRefund = Readonly<{
  fingerprint: string;
  paymentIntentId: string;
  result: PaymentProviderRefundResult;
}>;

function digest(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function intentKey(organizationId: string, intentId: string) {
  return `${organizationId.length}:${organizationId}${intentId.length}:${intentId}`;
}

function reference(prefix: string, organizationId: string, intentId: string) {
  return `${prefix}_${digest(intentKey(organizationId, intentId)).slice(0, 48)}`;
}

function fingerprint(value: object) {
  return digest(JSON.stringify(value));
}

function idempotencyConflict(): never {
  throw new PaymentProviderContractError(
    "PROVIDER_IDEMPOTENCY_CONFLICT",
    "The provider idempotency identifier was reused with different input.",
  );
}

function requireWebhookSecret(value: unknown) {
  if (
    typeof value !== "string"
    || value.length < 16
    || Buffer.byteLength(value, "utf8") > 512
  ) {
    throw new TypeError("Reference provider webhook secret is invalid.");
  }
  return value;
}

export function createReferencePaymentProvider(config: Readonly<{
  readonly scenarios?: Readonly<Record<string, ReferenceProviderScenario>>;
  readonly webhookSecret?: string;
}> = {}): PaymentProvider {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new TypeError("Reference payment provider configuration is invalid.");
  }
  const scenarios = Object.freeze({ ...(config.scenarios ?? {}) });
  for (const [intentId, scenario] of Object.entries(scenarios)) {
    requireIdentifier(intentId);
    if (!["CAPTURED", "DECLINED", "PENDING", "TIMEOUT_AFTER_CAPTURE"].includes(scenario)) {
      throw new TypeError("Reference provider scenario is invalid.");
    }
  }
  const webhookSecret = config.webhookSecret === undefined
    ? null
    : requireWebhookSecret(config.webhookSecret);
  const payments = new Map<string, StoredPayment>();
  const refunds = new Map<string, StoredRefund>();

  return Object.freeze<PaymentProvider>({
    async createIntent(supplied, options) {
      throwIfAborted(options.signal);
      const input = createPaymentProviderInput(supplied);
      const key = intentKey(input.organizationId, input.paymentIntentId);
      const inputFingerprint = fingerprint(input);
      const existing = payments.get(key);
      if (existing !== undefined) {
        if (existing.fingerprint !== inputFingerprint) idempotencyConflict();
        return existing.creation;
      }
      const scenario = scenarios[input.paymentIntentId] ?? "CAPTURED";
      const kind = scenario === "DECLINED"
        ? "DECLINED" as const
        : scenario === "PENDING" ? "PENDING" as const : "CAPTURED" as const;
      const result = Object.freeze({
        kind,
        providerReference: reference(
          "refpay",
          input.organizationId,
          input.paymentIntentId,
        ),
        providerSequence: 1,
        simulation: true,
      });
      payments.set(key, Object.freeze({
        fingerprint: inputFingerprint,
        creation: result,
      }));
      if (scenario === "TIMEOUT_AFTER_CAPTURE") {
        throw new PaymentProviderTimeoutError();
      }
      return result;
    },

    async cancel(input, options) {
      throwIfAborted(options.signal);
      const organizationId = requireIdentifier(input.organizationId);
      const paymentIntentId = requireIdentifier(input.paymentIntentId);
      const providerReference = requireProviderReference(input.providerReference);
      const key = intentKey(organizationId, paymentIntentId);
      const existing = payments.get(key);
      if (
        existing === undefined
        || existing.creation.providerReference !== providerReference
      ) {
        throw new PaymentProviderContractError(
          "PROVIDER_INTENT_NOT_FOUND",
          "The provider payment intent was not found.",
        );
      }
      if (existing.cancellation !== undefined) return existing.cancellation;
      const result: PaymentProviderCancellationResult = Object.freeze({
        kind: existing.creation.kind === "CAPTURED" ? "FAILED" : "CANCELLED",
        providerReference,
        providerSequence: existing.creation.providerSequence + 1,
        simulation: true,
      });
      payments.set(key, Object.freeze({ ...existing, cancellation: result }));
      return result;
    },

    async refund(supplied, options) {
      throwIfAborted(options.signal);
      const input = createRefundProviderInput(supplied);
      const payment = payments.get(
        intentKey(input.organizationId, input.paymentIntentId),
      );
      if (
        payment === undefined
        || payment.creation.kind !== "CAPTURED"
        || payment.creation.providerReference !== input.providerReference
      ) {
        throw new PaymentProviderContractError(
          "PROVIDER_INTENT_NOT_FOUND",
          "The captured provider payment intent was not found.",
        );
      }
      const key = intentKey(input.organizationId, input.refundIntentId);
      const inputFingerprint = fingerprint(input);
      const existing = refunds.get(key);
      if (existing !== undefined) {
        if (existing.fingerprint !== inputFingerprint) idempotencyConflict();
        return existing.result;
      }
      const result = Object.freeze({
        kind: "SUCCEEDED" as const,
        providerReference: reference(
          "refrefund",
          input.organizationId,
          input.refundIntentId,
        ),
        providerSequence: 1,
        simulation: true,
      });
      refunds.set(key, Object.freeze({
        fingerprint: inputFingerprint,
        paymentIntentId: input.paymentIntentId,
        result,
      }));
      return result;
    },

    async reconcilePayment(input, options) {
      throwIfAborted(options.signal);
      const key = intentKey(requireIdentifier(input.organizationId), requireIdentifier(input.paymentIntentId));
      const existing = payments.get(key);
      if (existing === undefined) {
        throw new PaymentProviderContractError(
          "PROVIDER_INTENT_NOT_FOUND",
          "The provider payment intent was not found.",
        );
      }
      if (
        input.providerReference !== null
        && requireProviderReference(input.providerReference)
          !== existing.creation.providerReference
      ) {
        throw new PaymentProviderContractError(
          "PROVIDER_INTENT_NOT_FOUND",
          "The provider payment intent was not found.",
        );
      }
      return existing.cancellation?.kind === "CANCELLED" ? existing.cancellation : existing.creation;
    },

    async reconcileRefund(input, options) {
      throwIfAborted(options.signal);
      const key = intentKey(requireIdentifier(input.organizationId), requireIdentifier(input.refundIntentId));
      const paymentIntentId = requireIdentifier(input.paymentIntentId);
      const existing = refunds.get(key);
      if (
        existing === undefined
        || existing.paymentIntentId !== paymentIntentId
        || (input.providerReference !== null
          && requireProviderReference(input.providerReference) !== existing.result.providerReference)
      ) {
        throw new PaymentProviderContractError(
          "PROVIDER_INTENT_NOT_FOUND",
          "The provider refund intent was not found.",
        );
      }
      return existing.result;
    },

    async verifyWebhook(input) {
      if (webhookSecret === null) {
        throw new PaymentProviderContractError(
          "PROVIDER_WEBHOOK_INVALID",
          "The reference provider webhook verifier is not configured.",
        );
      }
      if (
        !(input.body instanceof Uint8Array)
        || typeof input.signature !== "string"
        || !/^[a-f0-9]{64}$/u.test(input.signature)
      ) {
        throw new PaymentProviderContractError(
          "PROVIDER_WEBHOOK_INVALID",
          "The payment provider webhook is invalid.",
        );
      }
      const expected = createHmac("sha256", webhookSecret)
        .update(input.body)
        .digest();
      const actual = Buffer.from(input.signature, "hex");
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        throw new PaymentProviderContractError(
          "PROVIDER_WEBHOOK_INVALID",
          "The payment provider webhook is invalid.",
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(input.body).toString("utf8"));
      } catch {
        throw new PaymentProviderContractError(
          "PROVIDER_WEBHOOK_INVALID",
          "The payment provider webhook is invalid.",
        );
      }
      return requireProviderEvent(parsed);
    },
  });
}
