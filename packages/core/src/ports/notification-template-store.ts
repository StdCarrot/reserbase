import type {
  PublicCursorQuery,
  PublicPage,
} from "./public-operation-repositories.js";

export type NotificationTemplateLifecycleState = "ACTIVE" | "INACTIVE";

export interface NotificationTemplate {
  readonly organizationId: string;
  readonly templateId: string;
  readonly eventType: string;
  readonly locale: string;
  readonly revision: number;
  readonly lifecycleState: NotificationTemplateLifecycleState;
  readonly subject: string;
  readonly text: string;
  readonly html: string | null;
}

export interface NotificationTemplateStore {
  findActive(input: Readonly<{
    organizationId: string;
    eventType: string;
    locale: string;
  }>): Promise<NotificationTemplate | null>;
}

export interface NotificationTemplateAdministrationStore
  extends NotificationTemplateStore {
  list(
    organizationId: string,
    query: PublicCursorQuery,
  ): Promise<PublicPage<NotificationTemplate>>;
  findById(
    organizationId: string,
    templateId: string,
  ): Promise<NotificationTemplate | null>;
  putTemplate(template: NotificationTemplate): Promise<NotificationTemplate>;
  disableTemplate(input: Readonly<{
    organizationId: string;
    templateId: string;
  }>): Promise<NotificationTemplate | null>;
}

function text(value: unknown, label: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Buffer.byteLength(value, "utf8") > maximum
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function identifier(value: unknown, label: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximum
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function locale(value: unknown) {
  const accepted = text(value, "Notification template locale", 35);
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(accepted)) {
    throw new TypeError("Notification template locale is invalid.");
  }
  return accepted.toLowerCase();
}

export function requireNotificationTemplate(
  value: unknown,
): NotificationTemplate {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Notification template is invalid.");
  }
  const supplied = value as NotificationTemplate;
  if (
    !Number.isSafeInteger(supplied.revision)
    || supplied.revision < 1
    || (supplied.lifecycleState !== "ACTIVE"
      && supplied.lifecycleState !== "INACTIVE")
    || (supplied.html !== null && typeof supplied.html !== "string")
  ) {
    throw new TypeError("Notification template is invalid.");
  }
  return Object.freeze({
    organizationId: identifier(
      supplied.organizationId,
      "Notification template organization",
      64,
    ),
    templateId: text(
      supplied.templateId,
      "Notification template identifier",
      64,
    ),
    eventType: text(supplied.eventType, "Notification template event type", 128),
    locale: locale(supplied.locale),
    revision: supplied.revision,
    lifecycleState: supplied.lifecycleState,
    subject: text(supplied.subject, "Notification template subject", 1_024),
    text: text(supplied.text, "Notification template text", 32_768),
    html: supplied.html === null
      ? null
      : text(supplied.html, "Notification template HTML", 65_536),
  });
}
