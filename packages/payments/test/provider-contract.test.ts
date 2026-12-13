import { createHmac } from "node:crypto";

import { describe, expect, test } from "vitest";

import {
  PaymentProviderTimeoutError,
  createReferencePaymentProvider,
} from "../src/index.js";

const paymentInput = Object.freeze({
  organizationId: "org-payment-contract",
  paymentIntentId: "payment-contract-1",
  amountMinor: 12_500,
  currency: "USD",
});

describe("reference payment provider contract", () => {
  test("creates one deterministic simulated capture for equivalent retries", async () => {
    const provider = createReferencePaymentProvider();

    const first = await provider.createIntent(paymentInput, {});
    const replay = await provider.createIntent({ ...paymentInput }, {});

    expect(replay).toEqual(first);
    expect(first).toMatchObject({
      kind: "CAPTURED",
      providerSequence: 1,
      simulation: true,
    });
    expect(first.providerReference).toMatch(/^refpay_[a-f0-9]{48}$/u);
    await expect(provider.createIntent({
      ...paymentInput,
      amountMinor: paymentInput.amountMinor + 1,
    }, {})).rejects.toMatchObject({ code: "PROVIDER_IDEMPOTENCY_CONFLICT" });
  });

  test("keeps identifier pairs distinct in payment and refund lookups", async () => {
    const provider = createReferencePaymentProvider();
    const firstInput = { ...paymentInput, organizationId: "org:part", paymentIntentId: "intent" };
    const secondInput = { ...paymentInput, organizationId: "org", paymentIntentId: "part:intent" };
    const first = await provider.createIntent(firstInput, {});
    await expect(provider.reconcilePayment({ ...secondInput, providerReference: null }, {}))
      .rejects.toMatchObject({ code: "PROVIDER_INTENT_NOT_FOUND" });
    const second = await provider.createIntent(secondInput, {});
    expect(first.providerReference).not.toBe(second.providerReference);

    const firstRefund = await provider.refund({
      ...firstInput, providerReference: first.providerReference, refundIntentId: "refund", mode: "FULL",
    }, {});
    const secondRefundInput = {
      ...secondInput, providerReference: second.providerReference, refundIntentId: "part:refund", mode: "FULL" as const,
    };
    await expect(provider.reconcileRefund({ ...secondRefundInput, providerReference: null }, {}))
      .rejects.toMatchObject({ code: "PROVIDER_INTENT_NOT_FOUND" });
    const secondRefund = await provider.refund(secondRefundInput, {});
    expect(firstRefund.providerReference).not.toBe(secondRefund.providerReference);
  });

  test("reconciles a refund against its original payment only", async () => {
    const provider = createReferencePaymentProvider();
    const captured = await provider.createIntent(paymentInput, {});
    const refunded = await provider.refund({
      ...paymentInput, providerReference: captured.providerReference, refundIntentId: "refund", mode: "FULL",
    }, {});
    const lookup = {
      organizationId: paymentInput.organizationId,
      paymentIntentId: paymentInput.paymentIntentId,
      refundIntentId: "refund",
      providerReference: refunded.providerReference,
    };
    await expect(provider.reconcileRefund({ ...lookup, paymentIntentId: "another-payment" }, {}))
      .rejects.toMatchObject({ code: "PROVIDER_INTENT_NOT_FOUND" });
    await expect(provider.reconcileRefund(lookup, {})).resolves.toEqual(refunded);
  });

  test("retains an ambiguous capture for reconciliation after timeout", async () => {
    const provider = createReferencePaymentProvider({
      scenarios: { [paymentInput.paymentIntentId]: "TIMEOUT_AFTER_CAPTURE" },
    });

    await expect(provider.createIntent(paymentInput, {})).rejects
      .toBeInstanceOf(PaymentProviderTimeoutError);

    await expect(provider.reconcilePayment({
      organizationId: paymentInput.organizationId,
      paymentIntentId: paymentInput.paymentIntentId,
      providerReference: null,
    }, {})).resolves.toMatchObject({
      kind: "CAPTURED",
      providerSequence: 1,
      simulation: true,
    });
  });

  test("supports definite pending cancellation without claiming fund movement", async () => {
    const provider = createReferencePaymentProvider({
      scenarios: { [paymentInput.paymentIntentId]: "PENDING" },
    });
    const pending = await provider.createIntent(paymentInput, {});
    const cancelInput = {
      organizationId: paymentInput.organizationId,
      paymentIntentId: paymentInput.paymentIntentId,
      providerReference: pending.providerReference,
    };
    const cancelled = await provider.cancel(cancelInput, {});

    expect(cancelled).toMatchObject({
      kind: "CANCELLED",
      providerSequence: 2,
      simulation: true,
    });
    expect(cancelled).not.toHaveProperty("fundsMoved");
    await expect(provider.cancel(cancelInput, {})).resolves.toEqual(cancelled);
    await expect(provider.createIntent(paymentInput, {})).resolves.toEqual(pending);
    await expect(provider.reconcilePayment(cancelInput, {})).resolves.toEqual(cancelled);
  });

  test("applies full and partial refunds idempotently", async () => {
    const provider = createReferencePaymentProvider();
    const captured = await provider.createIntent(paymentInput, {});
    const partialInput = Object.freeze({
      organizationId: paymentInput.organizationId,
      paymentIntentId: paymentInput.paymentIntentId,
      providerReference: captured.providerReference,
      refundIntentId: "refund-contract-partial",
      amountMinor: 2_500,
      currency: paymentInput.currency,
      mode: "PARTIAL" as const,
    });
    const partial = await provider.refund(partialInput, {});
    expect(await provider.refund({ ...partialInput }, {})).toEqual(partial);
    expect(partial).toMatchObject({
      kind: "SUCCEEDED",
      providerSequence: 1,
      simulation: true,
    });
    expect(partial.providerReference).toMatch(/^refrefund_[a-f0-9]{48}$/u);

    await expect(provider.refund({
      ...partialInput,
      amountMinor: 2_501,
    }, {})).rejects.toMatchObject({ code: "PROVIDER_IDEMPOTENCY_CONFLICT" });
  });

  test("verifies exact callback bytes and returns bounded provider events", async () => {
    const secret = "reference-provider-contract-secret";
    const provider = createReferencePaymentProvider({ webhookSecret: secret });
    const body = Buffer.from(JSON.stringify({
      amountMinor: paymentInput.amountMinor,
      currency: paymentInput.currency,
      eventId: "provider-event-1",
      intentKind: "PAYMENT",
      kind: "CAPTURED",
      organizationId: paymentInput.organizationId,
      providerReference: "refpay_callback",
      providerSequence: 2,
      reserbaseIntentId: paymentInput.paymentIntentId,
    }), "utf8");
    const signature = createHmac("sha256", secret).update(body).digest("hex");

    await expect(provider.verifyWebhook({ body, signature })).resolves
      .toMatchObject({
        eventId: "provider-event-1",
        intentKind: "PAYMENT",
        kind: "CAPTURED",
        providerSequence: 2,
        reserbaseIntentId: paymentInput.paymentIntentId,
      });
    const changed = Buffer.from(body);
    changed[0] = changed[0]! ^ 1;
    await expect(provider.verifyWebhook({ body: changed, signature }))
      .rejects.toMatchObject({ code: "PROVIDER_WEBHOOK_INVALID" });

    for (const invalidEvent of [
      { intentKind: "PAYMENT", kind: "SUCCEEDED", providerSequence: 3 },
      { intentKind: "REFUND", kind: "CAPTURED", providerSequence: 3 },
      { intentKind: "PAYMENT", kind: "CAPTURED", providerSequence: 0 },
      { intentKind: "PAYMENT", kind: ["CAPTURED"], providerSequence: 3 },
    ] as const) {
      const invalidBody = Buffer.from(JSON.stringify({
        amountMinor: paymentInput.amountMinor,
        currency: paymentInput.currency,
        eventId: `provider-event-invalid-${invalidEvent.kind}-${invalidEvent.providerSequence}`,
        organizationId: paymentInput.organizationId,
        providerReference: "refpay_callback",
        reserbaseIntentId: paymentInput.paymentIntentId,
        ...invalidEvent,
      }), "utf8");
      const invalidSignature = createHmac("sha256", secret)
        .update(invalidBody)
        .digest("hex");
      await expect(provider.verifyWebhook({
        body: invalidBody,
        signature: invalidSignature,
      })).rejects.toMatchObject({ code: "PROVIDER_WEBHOOK_INVALID" });
    }
  });
});
