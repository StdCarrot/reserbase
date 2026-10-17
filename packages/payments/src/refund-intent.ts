import {
  requireIdentifier,
  type PaymentProviderRefundInput,
} from "@reserbase/core";

import {
  requireAmountMinor,
  requireCurrency,
  requireProviderReference,
} from "./provider-contract.js";

export function createRefundProviderInput(
  input: PaymentProviderRefundInput,
): PaymentProviderRefundInput {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("Refund provider input is invalid.");
  }
  if (input.mode !== "FULL" && input.mode !== "PARTIAL") {
    throw new TypeError("Refund mode is invalid.");
  }
  return Object.freeze({
    organizationId: requireIdentifier(input.organizationId),
    paymentIntentId: requireIdentifier(input.paymentIntentId),
    providerReference: requireProviderReference(input.providerReference),
    refundIntentId: requireIdentifier(input.refundIntentId),
    amountMinor: requireAmountMinor(input.amountMinor),
    currency: requireCurrency(input.currency),
    mode: input.mode,
  });
}
