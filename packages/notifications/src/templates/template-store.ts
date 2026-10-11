import {
  requireNotificationTemplate,
  type NotificationAudienceEvent,
  type NotificationTemplate,
  type NotificationTemplateStore,
} from "@reserbase/core";
import { BOOKING_NOTIFICATION_EVENT_TYPES } from "../events/notification-event.js";

export const BUNDLED_NOTIFICATION_LOCALES = Object.freeze([
  "en",
  "ko",
  "ja",
  "de",
  "fr",
] as const);

type BundledLocale = (typeof BUNDLED_NOTIFICATION_LOCALES)[number];
type BundledTemplate = Omit<NotificationTemplate, "organizationId">;

const localeText: Readonly<Record<BundledLocale, Readonly<{
  subject: string;
  text: string;
}>>> = Object.freeze({
  en: Object.freeze({ subject: "Booking update {{aggregateId}}", text: "Your booking {{aggregateId}} was updated." }),
  ko: Object.freeze({ subject: "예약 업데이트 {{aggregateId}}", text: "예약 {{aggregateId}}이(가) 업데이트되었습니다." }),
  ja: Object.freeze({ subject: "予約の更新 {{aggregateId}}", text: "予約 {{aggregateId}} が更新されました。" }),
  de: Object.freeze({ subject: "Buchungsaktualisierung {{aggregateId}}", text: "Ihre Buchung {{aggregateId}} wurde aktualisiert." }),
  fr: Object.freeze({ subject: "Mise à jour de réservation {{aggregateId}}", text: "Votre réservation {{aggregateId}} a été mise à jour." }),
});

function catalog(locale: BundledLocale) {
  const templates: Record<string, BundledTemplate> = {};
  for (const eventType of BOOKING_NOTIFICATION_EVENT_TYPES) {
    templates[eventType] = Object.freeze({
      templateId: `bundled.${eventType}.${locale}`,
      eventType,
      locale,
      revision: 1,
      lifecycleState: "ACTIVE",
      subject: localeText[locale].subject,
      text: localeText[locale].text,
      html: null,
    });
  }
  return Object.freeze(templates);
}

export const BUNDLED_NOTIFICATION_CATALOGS = Object.freeze({
  en: catalog("en"),
  ko: catalog("ko"),
  ja: catalog("ja"),
  de: catalog("de"),
  fr: catalog("fr"),
});

function candidateLocales(
  userLocale: string | null,
  organizationLocale: string | null,
) {
  const candidates: string[] = [];
  const add = (value: string | null) => {
    if (value === null) return;
    const normalized = value.toLowerCase();
    if (!candidates.includes(normalized)) candidates.push(normalized);
    const separator = normalized.indexOf("-");
    if (separator !== -1) {
      const base = normalized.slice(0, separator);
      if (!candidates.includes(base)) candidates.push(base);
    }
  };
  add(userLocale);
  add(organizationLocale);
  if (!candidates.includes("en")) {
    candidates.push("en");
  }
  return candidates;
}

export async function resolveNotificationTemplate(input: Readonly<{
  event: NotificationAudienceEvent;
  userLocale: string | null;
  organizationLocale: string | null;
  store: NotificationTemplateStore;
}>): Promise<NotificationTemplate> {
  for (const locale of candidateLocales(
    input.userLocale,
    input.organizationLocale,
  )) {
    const stored = await input.store.findActive({
      organizationId: input.event.organizationId,
      eventType: input.event.eventType,
      locale,
    });
    if (stored !== null) {
      const template = requireNotificationTemplate(stored);
      if (
        template.organizationId !== input.event.organizationId
        || template.eventType !== input.event.eventType
        || template.locale !== locale
        || template.lifecycleState !== "ACTIVE"
      ) {
        throw new TypeError(
          "Notification template store crossed its requested boundary.",
        );
      }
      return template;
    }
    const bundled = BUNDLED_NOTIFICATION_CATALOGS[
      locale as BundledLocale
    ]?.[input.event.eventType];
    if (bundled !== undefined) {
      return requireNotificationTemplate({
        ...bundled,
        organizationId: input.event.organizationId,
      });
    }
  }
  throw new TypeError("No notification template is available for the event.");
}
