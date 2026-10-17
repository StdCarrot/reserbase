export type PaymentProviderCaptureKind = "PENDING" | "CAPTURED" | "DECLINED";
export type PaymentProviderCancellationKind = "PENDING" | "CANCELLED" | "FAILED";
export type PaymentProviderRefundKind = "PENDING" | "SUCCEEDED" | "FAILED";
export type PaymentProviderIntentKind = "PAYMENT" | "REFUND";

export interface PaymentProviderExecutionOptions {
  readonly signal?: AbortSignal;
}

export interface PaymentProviderCreateInput {
  readonly organizationId: string;
  readonly paymentIntentId: string;
  readonly amountMinor: number;
  readonly currency: string;
}

export interface PaymentProviderCancelInput {
  readonly organizationId: string;
  readonly paymentIntentId: string;
  readonly providerReference: string;
}

export interface PaymentProviderReconcileInput {
  readonly organizationId: string;
  readonly paymentIntentId: string;
  readonly providerReference: string | null;
}

export interface PaymentProviderRefundInput {
  readonly organizationId: string;
  readonly paymentIntentId: string;
  readonly providerReference: string;
  readonly refundIntentId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly mode: "FULL" | "PARTIAL";
}

export interface PaymentProviderRefundReconcileInput {
  readonly organizationId: string;
  readonly paymentIntentId: string;
  readonly refundIntentId: string;
  readonly providerReference: string | null;
}

export interface PaymentProviderCaptureResult {
  readonly kind: PaymentProviderCaptureKind;
  readonly providerReference: string;
  readonly providerSequence: number;
  readonly simulation: boolean;
}

export interface PaymentProviderCancellationResult {
  readonly kind: PaymentProviderCancellationKind;
  readonly providerReference: string;
  readonly providerSequence: number;
  readonly simulation: boolean;
}

export interface PaymentProviderRefundResult {
  readonly kind: PaymentProviderRefundKind;
  readonly providerReference: string;
  readonly providerSequence: number;
  readonly simulation: boolean;
}

export interface PaymentProviderWebhookInput {
  readonly body: Uint8Array;
  readonly signature: string;
}

export interface PaymentProviderEvent {
  readonly amountMinor: number;
  readonly currency: string;
  readonly eventId: string;
  readonly intentKind: PaymentProviderIntentKind;
  readonly kind:
    | PaymentProviderCaptureKind
    | PaymentProviderCancellationKind
    | PaymentProviderRefundKind;
  readonly organizationId: string;
  readonly providerReference: string;
  readonly providerSequence: number;
  readonly reserbaseIntentId: string;
}

export interface PaymentProvider {
  createIntent(
    input: PaymentProviderCreateInput,
    options: PaymentProviderExecutionOptions,
  ): Promise<PaymentProviderCaptureResult>;
  cancel(
    input: PaymentProviderCancelInput,
    options: PaymentProviderExecutionOptions,
  ): Promise<PaymentProviderCancellationResult>;
  refund(
    input: PaymentProviderRefundInput,
    options: PaymentProviderExecutionOptions,
  ): Promise<PaymentProviderRefundResult>;
  reconcilePayment(
    input: PaymentProviderReconcileInput,
    options: PaymentProviderExecutionOptions,
  ): Promise<PaymentProviderCaptureResult | PaymentProviderCancellationResult>;
  reconcileRefund(
    input: PaymentProviderRefundReconcileInput,
    options: PaymentProviderExecutionOptions,
  ): Promise<PaymentProviderRefundResult>;
  verifyWebhook(input: PaymentProviderWebhookInput): Promise<PaymentProviderEvent>;
}

export type PaymentIntentState =
  | "DISPATCH_PENDING"
  | "RECONCILING"
  | "CAPTURED"
  | "CANCEL_PENDING"
  | "CANCELLED"
  | "FAILED";
export type RefundIntentState =
  | "DISPATCH_PENDING"
  | "RECONCILING"
  | "SUCCEEDED"
  | "FAILED";
export type RefundPolicy = "NONE" | "FULL_ONLY" | "FULL_OR_PARTIAL";

export interface PaymentIntent {
  readonly organizationId: string;
  readonly paymentIntentId: string;
  readonly bookingId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly paymentRequirementId: string;
  readonly refundPolicy: RefundPolicy;
  readonly state: PaymentIntentState;
  readonly providerReference: string | null;
  readonly lastProviderSequence: number;
  readonly lastProviderEventId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly capturedAt: string | null;
  readonly cancelledAt: string | null;
  readonly failedAt: string | null;
}

export interface RefundIntent {
  readonly organizationId: string;
  readonly refundIntentId: string;
  readonly paymentIntentId: string;
  readonly bookingId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly mode: "FULL" | "PARTIAL";
  readonly state: RefundIntentState;
  readonly providerReference: string | null;
  readonly lastProviderSequence: number;
  readonly lastProviderEventId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly succeededAt: string | null;
  readonly failedAt: string | null;
}
