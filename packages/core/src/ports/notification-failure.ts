export type NotificationSafeFailureCode =
  | "SMTP_ABORTED"
  | "SMTP_TIMEOUT"
  | "SMTP_CONNECTION_FAILED"
  | "SMTP_PROTOCOL_FAILED"
  | "SMTP_AUTHENTICATION_FAILED"
  | "SMTP_DELIVERY_REJECTED"
  | "SMTP_TEMPLATE_INVALID";

const notificationFailureBrand = Symbol("reserbase.notificationFailure");
const createdNotificationFailures = new WeakSet<object>();

const FAILURE_POLICY = Object.freeze({
  SMTP_ABORTED: "SMTP delivery was aborted.",
  SMTP_TIMEOUT: "SMTP delivery exceeded its deadline.",
  SMTP_CONNECTION_FAILED: "SMTP connection failed.",
  SMTP_PROTOCOL_FAILED: "SMTP protocol negotiation failed.",
  SMTP_AUTHENTICATION_FAILED: "SMTP authentication failed.",
  SMTP_DELIVERY_REJECTED: "SMTP delivery was rejected.",
  SMTP_TEMPLATE_INVALID: "Notification template could not be rendered for this recipient.",
} satisfies Readonly<Record<NotificationSafeFailureCode, string>>);

export interface NotificationSafeFailureMetadata {
  readonly [notificationFailureBrand]: true;
  readonly code: NotificationSafeFailureCode;
  readonly message: string;
}

export function createNotificationSafeFailureMetadata(
  code: NotificationSafeFailureCode,
): NotificationSafeFailureMetadata {
  const message = FAILURE_POLICY[code];
  if (message === undefined) {
    throw new TypeError("Notification failure code is invalid.");
  }
  const failure: NotificationSafeFailureMetadata = Object.freeze({
    [notificationFailureBrand]: true as const,
    code,
    message,
  });
  createdNotificationFailures.add(failure);
  return failure;
}

export function requireCreatedNotificationSafeFailureMetadata(
  value: unknown,
) {
  if (
    typeof value !== "object"
    || value === null
    || !createdNotificationFailures.has(value)
  ) {
    throw new TypeError(
      "Notification failure persistence requires library-created metadata.",
    );
  }
  const failure = value as NotificationSafeFailureMetadata;
  if (FAILURE_POLICY[failure.code] !== failure.message) {
    throw new TypeError(
      "Notification failure persistence requires library-created metadata.",
    );
  }
  return failure;
}
