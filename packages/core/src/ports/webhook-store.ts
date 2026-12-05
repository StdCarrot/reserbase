import type { OrganizationOperationScope } from "./operation-scope.js";

export const WEBHOOK_PUBLIC_EVENT_TYPES = Object.freeze([
  "booking.created",
  "booking.hold.confirmed",
  "booking.approved",
  "booking.rejected",
  "booking.assigned",
  "booking.reassigned",
  "booking.rescheduled",
  "booking.party_size.changed",
  "booking.cancelled",
  "booking.completed",
  "booking.no_show.marked",
  "booking_series.created",
  "booking_series.occurrence.edited",
  "booking_series.forward.edited",
  "booking_series.whole.edited",
] as const);

export type WebhookSubscriptionState = "ACTIVE" | "DISABLED";
export type WebhookDeliveryState = "PENDING" | "DELIVERED";

export interface WebhookSecretReference {
  readonly reference: string;
  readonly keyId: string;
  readonly version: number;
}

export interface WebhookSubscription {
  readonly organizationId: string;
  readonly subscriptionId: string;
  readonly endpointUrl: string;
  readonly eventTypes: readonly string[];
  readonly state: WebhookSubscriptionState;
  readonly currentSecret: WebhookSecretReference;
  readonly previousSecret: WebhookSecretReference | null;
  readonly previousSecretValidUntil: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly disabledAt: string | null;
}

export interface WebhookSubscriptionView {
  readonly organizationId: string;
  readonly subscriptionId: string;
  readonly endpointUrl: string;
  readonly eventTypes: readonly string[];
  readonly state: WebhookSubscriptionState;
  readonly signingVersion: number;
  readonly previousSigningValidUntil: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly disabledAt: string | null;
}

export interface WebhookSubscriptionSelection {
  readonly organizationId: string;
  readonly eventType: string;
  readonly subscriptionId?: string;
}

export interface WebhookSubscriptionPage {
  readonly items: readonly WebhookSubscription[];
  readonly nextAfterSubscriptionId: string | null;
}

export interface WebhookSubscriptionStore {
  findActiveForEvent(input: WebhookSubscriptionSelection): Promise<readonly WebhookSubscription[]>;
  findActiveForEventPage?(input: WebhookSubscriptionSelection & Readonly<{
    afterSubscriptionId?: string;
  }>): Promise<WebhookSubscriptionPage>;
  findUnattemptedForEventPage?(input: WebhookSubscriptionSelection & Readonly<{
    eventId: string;
    afterSubscriptionId?: string;
  }>): Promise<WebhookSubscriptionPage>;
}

export interface WebhookSubscriptionManagementStore
  extends WebhookSubscriptionStore {
  create(
    scope: OrganizationOperationScope,
    input: Readonly<{
      subscriptionId: string;
      endpointUrl: string;
      eventTypes: readonly string[];
      currentSecret: WebhookSecretReference;
    }>,
  ): Promise<WebhookSubscription>;
  findById(
    scope: OrganizationOperationScope,
    subscriptionId: string,
  ): Promise<WebhookSubscription | null>;
  update(
    scope: OrganizationOperationScope,
    input: Readonly<{
      subscriptionId: string;
      endpointUrl: string;
      eventTypes: readonly string[];
    }>,
  ): Promise<WebhookSubscription>;
  disable(
    scope: OrganizationOperationScope,
    subscriptionId: string,
  ): Promise<WebhookSubscription>;
  rotateSecret(
    scope: OrganizationOperationScope,
    input: Readonly<{
      subscriptionId: string;
      secret: WebhookSecretReference;
      previousSecretValidUntil: string;
    }>,
  ): Promise<WebhookSubscription>;
  inspect(
    scope: OrganizationOperationScope,
    subscriptionId: string,
  ): Promise<readonly WebhookDelivery[]>;
}

export interface WebhookSecretStore {
  /** Allocate a distinct reference for each issuance, including concurrent requests for the same version. */
  store(input: Readonly<{
    organizationId: string;
    subscriptionId: string;
    version: number;
    secret: string;
  }>, options?: Readonly<{ signal?: AbortSignal }>): Promise<WebhookSecretReference>;
  resolve(input: Readonly<{
    organizationId: string;
    reference: string;
    keyId: string;
  }>, options?: Readonly<{ signal?: AbortSignal }>): Promise<string>;
  /** Remove an allocation idempotently, including if it is already absent. */
  remove(input: Readonly<{
    organizationId: string;
    reference: string;
    keyId: string;
  }>, options?: Readonly<{ signal?: AbortSignal }>): Promise<void>;
}

export function normalizeWebhookResponseContentType(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 8_192 || /[\r\n]/u.test(value)) return null;
  const mediaType = value.split(";", 1)[0]!.trim().toLowerCase();
  return mediaType.length <= 255
    && /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/u.test(mediaType)
    ? mediaType
    : null;
}

export interface WebhookResponseMetadata {
  readonly responseStatus: number;
  readonly responseContentType: string | null;
  readonly responseBytes: number;
  readonly durationMilliseconds: number;
}

export interface WebhookDelivery {
  readonly deliveryId: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly subscriptionId: string;
  readonly endpointUrl: string;
  readonly eventType: string;
  readonly eventCreatedAt: string;
  readonly state: WebhookDeliveryState;
  readonly attemptCount: number;
  readonly responseStatus: number | null;
  readonly responseContentType: string | null;
  readonly responseBytes: number | null;
  readonly durationMilliseconds: number | null;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deliveredAt: string | null;
}

export type WebhookDeliveryPrepareInput = Omit<
  WebhookDelivery,
  | "state"
  | "attemptCount"
  | "responseStatus"
  | "responseContentType"
  | "responseBytes"
  | "durationMilliseconds"
  | "failureCode"
  | "failureMessage"
  | "createdAt"
  | "updatedAt"
  | "deliveredAt"
>;

export interface WebhookDeliveryIdentity {
  readonly deliveryId: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly subscriptionId: string;
}

export type WebhookFailureClassification = "TRANSIENT" | "PERMANENT";
export type WebhookFailureCode =
  | "WEBHOOK_ABORTED"
  | "WEBHOOK_TIMEOUT"
  | "WEBHOOK_DNS_FAILED"
  | "WEBHOOK_CONNECTION_FAILED"
  | "WEBHOOK_SECRET_UNAVAILABLE"
  | "WEBHOOK_RESPONSE_RETRYABLE"
  | "WEBHOOK_RESPONSE_REJECTED"
  | "WEBHOOK_REDIRECT_REJECTED"
  | "WEBHOOK_TARGET_INVALID"
  | "WEBHOOK_TARGET_RESTRICTED";

const webhookFailureMetadataBrand = Symbol("reserbase.webhookFailureMetadata");
const createdWebhookFailures = new WeakSet<object>();

const WEBHOOK_FAILURE_POLICY = Object.freeze({
  WEBHOOK_ABORTED: Object.freeze({
    classification: "TRANSIENT" as const,
    message: "Webhook delivery was aborted.",
  }),
  WEBHOOK_TIMEOUT: Object.freeze({
    classification: "TRANSIENT" as const,
    message: "Webhook delivery exceeded its deadline.",
  }),
  WEBHOOK_DNS_FAILED: Object.freeze({
    classification: "TRANSIENT" as const,
    message: "Webhook target resolution failed.",
  }),
  WEBHOOK_CONNECTION_FAILED: Object.freeze({
    classification: "TRANSIENT" as const,
    message: "Webhook connection failed.",
  }),
  WEBHOOK_SECRET_UNAVAILABLE: Object.freeze({
    classification: "TRANSIENT" as const,
    message: "Webhook signing secret is unavailable.",
  }),
  WEBHOOK_RESPONSE_RETRYABLE: Object.freeze({
    classification: "TRANSIENT" as const,
    message: "Webhook endpoint returned a retryable response.",
  }),
  WEBHOOK_RESPONSE_REJECTED: Object.freeze({
    classification: "PERMANENT" as const,
    message: "Webhook endpoint rejected the delivery.",
  }),
  WEBHOOK_REDIRECT_REJECTED: Object.freeze({
    classification: "PERMANENT" as const,
    message: "Webhook endpoint returned a redirect.",
  }),
  WEBHOOK_TARGET_INVALID: Object.freeze({
    classification: "PERMANENT" as const,
    message: "Webhook target is invalid.",
  }),
  WEBHOOK_TARGET_RESTRICTED: Object.freeze({
    classification: "PERMANENT" as const,
    message: "Webhook target is restricted by outbound network policy.",
  }),
} satisfies Readonly<Record<WebhookFailureCode, Readonly<{
  classification: WebhookFailureClassification;
  message: string;
}>>>);

export interface WebhookFailureMetadata {
  readonly [webhookFailureMetadataBrand]: true;
  readonly classification: WebhookFailureClassification;
  readonly code: WebhookFailureCode;
  readonly message: string;
}

export function createWebhookFailureMetadata(
  code: WebhookFailureCode,
): WebhookFailureMetadata {
  const policy = WEBHOOK_FAILURE_POLICY[code];
  if (policy === undefined) {
    throw new TypeError("Webhook failure code is invalid.");
  }
  const failure: WebhookFailureMetadata = Object.freeze({
    [webhookFailureMetadataBrand]: true as const,
    code,
    classification: policy.classification,
    message: policy.message,
  });
  createdWebhookFailures.add(failure);
  return failure;
}

export function findWebhookFailureMetadata(code: string | null): WebhookFailureMetadata | null {
  return code !== null && Object.hasOwn(WEBHOOK_FAILURE_POLICY, code)
    ? createWebhookFailureMetadata(code as WebhookFailureCode)
    : null;
}

export function requireCreatedWebhookFailureMetadata(
  value: unknown,
): WebhookFailureMetadata {
  if (
    typeof value !== "object"
    || value === null
    || !createdWebhookFailures.has(value)
  ) {
    throw new TypeError(
      "Webhook failure persistence requires library-created metadata.",
    );
  }
  const failure = value as WebhookFailureMetadata;
  const policy = WEBHOOK_FAILURE_POLICY[failure.code];
  if (
    policy === undefined
    || failure.classification !== policy.classification
    || failure.message !== policy.message
  ) {
    throw new TypeError(
      "Webhook failure persistence requires library-created metadata.",
    );
  }
  return failure;
}

export class WebhookDeliveryFailureError extends Error {
  readonly failure: WebhookFailureMetadata;

  constructor(failure: WebhookFailureMetadata) {
    const accepted = requireCreatedWebhookFailureMetadata(failure);
    super(accepted.message);
    this.failure = accepted;
  }
}

export interface WebhookDeliveryStore {
  find(input: Readonly<{
    organizationId: string;
    eventId: string;
    subscriptionId: string;
  }>): Promise<WebhookDelivery | null>;
  prepare(input: WebhookDeliveryPrepareInput): Promise<WebhookDelivery>;
  beginAttempt(input: WebhookDeliveryIdentity): Promise<WebhookDelivery>;
  beginActiveAttempt?(input: WebhookDeliveryIdentity): Promise<Readonly<{
    delivery: WebhookDelivery;
    subscription: WebhookSubscription;
  }> | null>;
  markDelivered(
    input: WebhookDeliveryIdentity,
    response: WebhookResponseMetadata,
  ): Promise<WebhookDelivery>;
  markFailed(
    input: WebhookDeliveryIdentity,
    failure: WebhookFailureMetadata,
    response?: WebhookResponseMetadata,
  ): Promise<WebhookDelivery>;
}
