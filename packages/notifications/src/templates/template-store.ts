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

const waitlistOfferText = Object.freeze({
  en: {
    subject: "A place is available for your booking",
    text: "We are holding a place for booking {{bookingId}}. Accept the waitlist offer before it expires and complete any remaining booking requirements.",
  },
  ko: {
    subject: "예약 가능한 자리가 생겼습니다",
    text: "예약 {{bookingId}}에 자리를 임시로 확보했습니다. 제안이 만료되기 전에 대기자 명단에서 제안을 수락하고 남은 예약 절차를 완료해 주세요.",
  },
  ja: {
    subject: "予約に空きが出ました",
    text: "予約 {{bookingId}} の枠を仮押さえしました。期限までにウェイティングリストからの案内を承諾し、残りの予約手続きを完了してください。",
  },
  de: {
    subject: "Ein Platz für Ihre Buchung ist frei",
    text: "Wir halten einen Platz für Ihre Buchung {{bookingId}} frei. Nehmen Sie das Wartelistenangebot vor Ablauf an und schließen Sie die weiteren Buchungsschritte ab.",
  },
  fr: {
    subject: "Une place est disponible pour votre réservation",
    text: "Nous retenons une place pour votre réservation {{bookingId}}. Acceptez l’offre de la liste d’attente avant son expiration et terminez les démarches restantes.",
  },
});

function catalog(locale: BundledLocale) {
  const templates: Record<string, BundledTemplate> = {};
  for (const eventType of BOOKING_NOTIFICATION_EVENT_TYPES) {
    const content = eventType === "waitlist.offered" ? waitlistOfferText[locale] : localeText[locale];
    templates[eventType] = Object.freeze({
      templateId: `bundled.${eventType}.${locale}`,
      eventType,
      locale,
      revision: 1,
      lifecycleState: "ACTIVE",
      subject: content.subject,
      text: content.text,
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
