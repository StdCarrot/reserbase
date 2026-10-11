export interface NotificationAudienceEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly organizationId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly occurredAt: string;
}

export interface NotificationAudienceRecipient {
  readonly organizationId: string;
  readonly stableRecipientId: string;
  readonly address: string;
  readonly userLocale: string | null;
  readonly organizationLocale: string | null;
  readonly values: Readonly<Record<string, string>>;
}

const notificationAudiencePlanBrand = Symbol(
  "reserbase.notificationAudiencePlan",
);
const createdNotificationAudiencePlans = new WeakSet<object>();

export interface NotificationAudiencePlan {
  readonly [notificationAudiencePlanBrand]: true;
  readonly eventId: string;
  readonly organizationId: string;
  readonly recipients: readonly NotificationAudienceRecipient[];
}

export interface NotificationAudienceResolver {
  resolve(event: NotificationAudienceEvent): Promise<NotificationAudiencePlan>;
}

function boundedText(value: unknown, label: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximum
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function locale(value: unknown, label: string) {
  if (value === null) return null;
  const accepted = boundedText(value, label, 35);
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(accepted)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return accepted.toLowerCase();
}

function renderingValues(value: unknown) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new TypeError("Notification rendering values are invalid.");
  }
  const entries = Object.entries(value);
  if (entries.length > 32) {
    throw new TypeError("Notification rendering values are invalid.");
  }
  const copy: Record<string, string> = {};
  for (const [key, entry] of entries) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined
      || !("value" in descriptor)
      || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(key)
      || typeof entry !== "string"
      || Array.from(entry).length > 16_384
    ) {
      throw new TypeError("Notification rendering values are invalid.");
    }
    copy[key] = entry;
  }
  if (Buffer.byteLength(JSON.stringify(copy), "utf8") > 32_768) {
    throw new TypeError("Notification rendering values are invalid.");
  }
  return Object.freeze(copy);
}

export function createNotificationAudiencePlan(input: Readonly<{
  eventId: string;
  organizationId: string;
  recipients: readonly Readonly<{
    organizationId: string;
    stableRecipientId: string;
    address: string;
    userLocale?: string | null;
    organizationLocale?: string | null;
    values: Readonly<Record<string, string>>;
  }>[];
}>): NotificationAudiencePlan {
  if (
    typeof input !== "object"
    || input === null
    || !Array.isArray(input.recipients)
    || input.recipients.length > 100
  ) {
    throw new TypeError("Notification audience plan is invalid.");
  }
  const eventId = boundedText(input.eventId, "Notification event identifier", 64);
  const organizationId = boundedText(
    input.organizationId,
    "Notification organization identifier",
    64,
  );
  const recipientIds = new Set<string>();
  const recipients = input.recipients.map((supplied) => {
    if (typeof supplied !== "object" || supplied === null) {
      throw new TypeError("Notification audience recipient is invalid.");
    }
    const recipientOrganizationId = boundedText(
      supplied.organizationId,
      "Notification recipient organization",
      64,
    );
    if (recipientOrganizationId !== organizationId) {
      throw new TypeError(
        "Notification audience recipient must belong to the event organization.",
      );
    }
    const stableRecipientId = boundedText(
      supplied.stableRecipientId,
      "Notification stable recipient identifier",
      128,
    );
    if (recipientIds.has(stableRecipientId)) {
      throw new TypeError("Notification stable recipient identifier is duplicated.");
    }
    recipientIds.add(stableRecipientId);
    const address = boundedText(supplied.address, "Notification address", 320);
    if (
      /[\r\n]/u.test(address)
      || !/^[\x21-\x7e]+$/u.test(address)
      || !/^[^\s<>@]+@[^\s<>@]+$/u.test(address)
    ) {
      throw new TypeError("Notification address is invalid.");
    }
    return Object.freeze({
      organizationId: recipientOrganizationId,
      stableRecipientId,
      address,
      userLocale: locale(
        supplied.userLocale ?? null,
        "Notification user locale",
      ),
      organizationLocale: locale(
        supplied.organizationLocale ?? null,
        "Notification organization locale",
      ),
      values: renderingValues(supplied.values),
    });
  });
  const plan: NotificationAudiencePlan = Object.freeze({
    [notificationAudiencePlanBrand]: true as const,
    eventId,
    organizationId,
    recipients: Object.freeze(recipients),
  });
  createdNotificationAudiencePlans.add(plan);
  return plan;
}

export function requireCreatedNotificationAudiencePlan(
  value: unknown,
  event: NotificationAudienceEvent,
) {
  if (
    typeof value !== "object"
    || value === null
    || !createdNotificationAudiencePlans.has(value)
  ) {
    throw new TypeError(
      "Notification delivery requires a library-created audience plan.",
    );
  }
  const plan = value as NotificationAudiencePlan;
  if (
    plan.eventId !== event.eventId
    || plan.organizationId !== event.organizationId
  ) {
    throw new TypeError(
      "Notification audience plan does not match the trusted event organization.",
    );
  }
  return plan;
}
