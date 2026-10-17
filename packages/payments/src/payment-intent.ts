import {
  requireIdentifier,
  type PaymentProviderCreateInput,
} from "@reserbase/core";

import { requireAmountMinor, requireCurrency } from "./provider-contract.js";

export function createPaymentProviderInput(
  input: PaymentProviderCreateInput,
): PaymentProviderCreateInput {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("Payment provider input is invalid.");
  }
  return Object.freeze({
    organizationId: requireIdentifier(input.organizationId),
    paymentIntentId: requireIdentifier(input.paymentIntentId),
    amountMinor: requireAmountMinor(input.amountMinor),
    currency: requireCurrency(input.currency),
  });
}
