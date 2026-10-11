import type { NotificationSafeFailureMetadata } from "./notification-failure.js";

export type NotificationChannel = "SMTP";
export type NotificationDeliveryState = "PENDING" | "DELIVERED";

export interface NotificationRenderedSnapshot {
  readonly subject: string;
  readonly text: string;
  readonly html: string | null;
}

export interface NotificationDelivery {
  readonly deliveryId: string;
  readonly organizationId: string;
  readonly eventId: string;
  readonly channel: NotificationChannel;
  readonly stableRecipientId: string;
  readonly address: string;
  readonly locale: string;
  readonly templateId: string;
  readonly templateEventType: string;
  readonly templateLocale: string;
  readonly templateRevision: number;
  readonly rendered: NotificationRenderedSnapshot;
  readonly messageId: string;
  readonly state: NotificationDeliveryState;
  readonly attemptCount: number;
  readonly deliveredAt: string | null;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NotificationDeliveryPlanInput {
  readonly organizationId: string;
  readonly eventId: string;
  readonly deliveries: readonly Omit<
    NotificationDelivery,
    | "state"
    | "attemptCount"
    | "deliveredAt"
    | "failureCode"
    | "failureMessage"
    | "createdAt"
    | "updatedAt"
  >[];
}

export interface NotificationDeliveryStore {
  findPreparedPlan(input: Readonly<{
    organizationId: string;
    eventId: string;
  }>): Promise<readonly NotificationDelivery[] | null>;
  preparePlan(
    input: NotificationDeliveryPlanInput,
  ): Promise<readonly NotificationDelivery[]>;
  beginAttempt(input: NotificationDeliveryIdentity): Promise<NotificationDelivery>;
  markDelivered(input: NotificationDeliveryIdentity): Promise<NotificationDelivery>;
  markFailed(
    input: NotificationDeliveryIdentity,
    failure: NotificationSafeFailureMetadata,
  ): Promise<NotificationDelivery>;
}

export interface NotificationDeliveryIdentity {
  readonly organizationId: string;
  readonly eventId: string;
  readonly deliveryId: string;
}
