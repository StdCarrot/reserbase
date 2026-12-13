import {
  requireIdentifier,
  type PaymentProviderEvent,
} from "@reserbase/core";

export type ReferenceProviderScenario =
  | "CAPTURED"
  | "DECLINED"
  | "PENDING"
  | "TIMEOUT_AFTER_CAPTURE";

export class PaymentProviderContractError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PaymentProviderContractError";
    this.code = code;
  }
}

export class PaymentProviderTimeoutError extends PaymentProviderContractError {
  constructor() {
    super(
      "PROVIDER_TIMEOUT",
      "The payment provider result is ambiguous and requires reconciliation.",
    );
    this.name = "PaymentProviderTimeoutError";
  }
}

export function requireAmountMinor(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new TypeError("Payment amount must be a positive safe integer.");
  }
  return value as number;
}

export function requireCurrency(value: unknown) {
  if (typeof value !== "string" || !/^[A-Z]{3}$/u.test(value)) {
    throw new TypeError("Payment currency must be a three-letter uppercase code.");
  }
  return value;
}

export function requireProviderReference(value: unknown) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > 255
  ) {
    throw new TypeError("Payment provider reference is invalid.");
  }
  return value;
}

export function requireProviderSequence(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError("Payment provider sequence is invalid.");
  }
  return value as number;
}

export function requireProviderEvent(value: unknown): PaymentProviderEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PaymentProviderContractError(
      "PROVIDER_WEBHOOK_INVALID",
      "The payment provider webhook is invalid.",
    );
  }
  const event = value as Readonly<Record<string, unknown>>;
  const keys = [
    "amountMinor", "currency", "eventId", "intentKind", "kind",
    "organizationId", "providerReference", "providerSequence",
    "reserbaseIntentId",
  ];
  if (
    Object.keys(event).length !== keys.length
    || Object.keys(event).some((key) => !keys.includes(key))
    || (event.intentKind !== "PAYMENT" && event.intentKind !== "REFUND")
    || typeof event.kind !== "string"
    || (
      event.intentKind === "PAYMENT"
        ? !["PENDING", "CAPTURED", "DECLINED", "CANCELLED", "FAILED"]
            .includes(event.kind)
        : !["PENDING", "SUCCEEDED", "FAILED"].includes(event.kind)
    )
  ) {
    throw new PaymentProviderContractError(
      "PROVIDER_WEBHOOK_INVALID",
      "The payment provider webhook is invalid.",
    );
  }
  try {
    return Object.freeze({
      amountMinor: requireAmountMinor(event.amountMinor),
      currency: requireCurrency(event.currency),
      eventId: requireIdentifier(event.eventId),
      intentKind: event.intentKind as PaymentProviderEvent["intentKind"],
      kind: event.kind as PaymentProviderEvent["kind"],
      organizationId: requireIdentifier(event.organizationId),
      providerReference: requireProviderReference(event.providerReference),
      providerSequence: requireProviderSequence(event.providerSequence),
      reserbaseIntentId: requireIdentifier(event.reserbaseIntentId),
    });
  } catch (error) {
    throw new PaymentProviderContractError(
      "PROVIDER_WEBHOOK_INVALID",
      "The payment provider webhook is invalid.",
    );
  }
}

export function throwIfAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) {
    throw new PaymentProviderTimeoutError();
  }
}
