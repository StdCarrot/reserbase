import {
  createNotificationAudiencePlan,
  requireNotificationTemplate,
  type NotificationTemplate,
  type NotificationTemplateStore,
  type OutboxClaimedRecord,
} from "@reserbase/core";
import { describe, expect, test } from "vitest";

import {
  BUNDLED_NOTIFICATION_CATALOGS,
  createNotificationDeliveryIdentity,
  renderNotificationTemplate,
  resolveNotificationTemplate,
  selectNotificationEvent,
} from "../src/index.js";

function claimedEvent(
  eventType = "booking.created",
): OutboxClaimedRecord {
  return Object.freeze({
    schemaVersion: 1,
    eventId: "event-1",
    eventType,
    scope: Object.freeze({
      kind: "ORGANIZATION" as const,
      organizationId: "organization-a",
    }),
    aggregate: Object.freeze({ type: "booking", id: "booking-a" }),
    payload: Object.freeze({}),
    jobId: "delivery.booking-domain-event",
    attemptLimit: 3,
    occurredAt: "2026-07-29T00:00:00.000Z",
    availableAt: "2026-07-29T00:00:00.000Z",
    createdAt: "2026-07-29T00:00:00.000Z",
    state: "LEASED" as const,
    attemptCount: 1,
    cycleAttemptCount: 1,
    leaseOwner: "worker",
    leaseToken: "lease-token",
    leaseExpiresAt: "2026-07-29T00:01:00.000Z",
    completedAt: null,
    attemptNumber: 1,
  });
}

function template(
  locale: string,
  subject = "Booking {{bookingId}}",
): NotificationTemplate {
  return Object.freeze({
    organizationId: "organization-a",
    templateId: `template-${locale}`,
    eventType: "booking.created",
    locale,
    revision: 2,
    lifecycleState: "ACTIVE",
    subject,
    text: "Text {{customerName}} & {{bookingId}}",
    html: "<p>{{customerName}} & {{bookingId}}</p>",
  });
}

describe("notification selection and rendering", () => {
  test("keeps template identifiers within the shared persistence boundary", () => {
    expect(() => requireNotificationTemplate({
      ...template("en"),
      templateId: "t".repeat(65),
    })).toThrow(/identifier/iu);
  });

  test("selects only trusted organization booking events", () => {
    const selected = selectNotificationEvent(claimedEvent());
    expect(selected).toEqual({
      eventId: "event-1",
      eventType: "booking.created",
      organizationId: "organization-a",
      aggregateType: "booking",
      aggregateId: "booking-a",
      occurredAt: "2026-07-29T00:00:00.000Z",
    });
    expect(Object.isFrozen(selected)).toBe(true);
    expect(selectNotificationEvent(claimedEvent("payment.captured"))).toBeNull();
    expect(selectNotificationEvent(claimedEvent("booking.private"))).toBeNull();

    expect(() => selectNotificationEvent({
      ...claimedEvent(),
      scope: { kind: "SYSTEM", organizationId: null },
    })).toThrow(/organization/iu);
  });

  test("selects a booking-scoped waitlist offer and resolves it in each bundled locale", async () => {
    const record = claimedEvent("waitlist.offered");
    const event = selectNotificationEvent(record);
    expect(event).toMatchObject({ eventType: "waitlist.offered", aggregateType: "booking", aggregateId: "booking-a" });
    expect(selectNotificationEvent(claimedEvent("waitlist.promoted"))).toBeNull();
    expect(() => selectNotificationEvent({ ...record, aggregate: { type: "waitlist-entry", id: "entry-1" } }))
      .toThrow(/booking aggregate/iu);
    for (const locale of Object.keys(BUNDLED_NOTIFICATION_CATALOGS)) {
      const resolved = await resolveNotificationTemplate({
        event: event!, userLocale: locale, organizationLocale: null,
        store: { async findActive() { return null; } },
      });
      expect(resolved).toMatchObject({ eventType: "waitlist.offered", locale });
      expect(renderNotificationTemplate(resolved, { bookingId: "booking-a" }).text).toContain("booking-a");
    }
  });

  test("rejects an audience recipient that crosses the event organization", () => {
    expect(() => createNotificationAudiencePlan({
      eventId: "event-1",
      organizationId: "organization-a",
      recipients: [{
        organizationId: "organization-b",
        stableRecipientId: "recipient-1",
        address: "person@example.test",
        userLocale: "ko",
        organizationLocale: "en",
        values: { bookingId: "booking-a" },
      }],
    })).toThrow(/organization/iu);

    expect(() => createNotificationAudiencePlan({
      eventId: "event-1",
      organizationId: "organization-a",
      recipients: [{
        organizationId: "organization-a",
        stableRecipientId: "recipient-1",
        address: "person<alias@example.test",
        userLocale: "ko",
        organizationLocale: "en",
        values: { bookingId: "booking-a" },
      }],
    })).toThrow(/address/iu);
    expect(() => createNotificationAudiencePlan({
      eventId: "event-1",
      organizationId: "organization-a",
      recipients: [{
        organizationId: "organization-a",
        stableRecipientId: "recipient-1",
        address: "사용자@example.test",
        userLocale: "ko",
        organizationLocale: "en",
        values: { bookingId: "booking-a" },
      }],
    })).toThrow(/address/iu);
  });

  test("keeps all five bundled locale catalogs in exact key parity", () => {
    expect(Object.keys(BUNDLED_NOTIFICATION_CATALOGS)).toEqual([
      "en",
      "ko",
      "ja",
      "de",
      "fr",
    ]);
    const englishKeys = Object.keys(BUNDLED_NOTIFICATION_CATALOGS.en).sort();
    expect(englishKeys).toContain("booking.created");
    for (const locale of ["ko", "ja", "de", "fr"] as const) {
      expect(Object.keys(BUNDLED_NOTIFICATION_CATALOGS[locale]).sort())
        .toEqual(englishKeys);
    }
  });

  test("resolves exact user then organization then English locale", async () => {
    const records = new Map([
      ["de", template("de", "Organisation {{bookingId}}")],
      ["en", template("en", "English {{bookingId}}")],
    ]);
    const store: NotificationTemplateStore = {
      async findActive(input) {
        return records.get(input.locale) ?? null;
      },
    };
    await expect(resolveNotificationTemplate({
      event: selectNotificationEvent(claimedEvent())!,
      userLocale: "FR-fr",
      organizationLocale: "de",
      store,
    })).resolves.toMatchObject({
      locale: "fr",
      templateId: "bundled.booking.created.fr",
      revision: 1,
    });
    await expect(resolveNotificationTemplate({
      event: selectNotificationEvent(claimedEvent())!,
      userLocale: "es-MX",
      organizationLocale: "de-DE",
      store,
    })).resolves.toMatchObject({
      locale: "de",
      subject: "Organisation {{bookingId}}",
    });
    await expect(resolveNotificationTemplate({
      event: selectNotificationEvent(claimedEvent())!,
      userLocale: "es",
      organizationLocale: "it",
      store,
    })).resolves.toMatchObject({ locale: "en", subject: "English {{bookingId}}" });
    await expect(resolveNotificationTemplate({
      event: selectNotificationEvent(claimedEvent())!,
      userLocale: "ja",
      organizationLocale: "de",
      store: { async findActive() { return null; } },
    })).resolves.toMatchObject({ locale: "ja", revision: 1 });
  });

  test("interpolates exact declared values and escapes HTML", () => {
    const rendered = renderNotificationTemplate(template("en"), {
      bookingId: "booking-a",
      customerName: "<A&B>",
    });
    expect(rendered).toEqual({
      subject: "Booking booking-a",
      text: "Text <A&B> & booking-a",
      html: "<p>&lt;A&amp;B&gt; & booking-a</p>",
    });
    expect(Object.isFrozen(rendered)).toBe(true);

    expect(() => renderNotificationTemplate(template("en"), {
      bookingId: "booking-a",
    })).toThrow(/customerName/u);
    expect(() => renderNotificationTemplate(template("en"), {
      bookingId: "booking-a",
      customerName: "Customer",
      unexpected: "not declared",
    })).toThrow(/unexpected/u);
    expect(() => renderNotificationTemplate(
      template("en", "Subject {{bookingId}}"),
      { bookingId: "safe\r\nBcc: stolen@example.test", customerName: "Customer" },
    )).toThrow(/header/iu);
    expect(() => renderNotificationTemplate({
      ...template("en"),
      text: "{{large}}",
      html: null,
    }, {
      bookingId: "booking-a",
      large: "x".repeat(16_385),
    })).toThrow(/text/iu);
    expect(() => renderNotificationTemplate({
      ...template("en"),
      subject: "{{customerName}}",
    }, {
      bookingId: "booking-a",
      customerName: " ",
    })).toThrow(/subject/iu);
    expect(() => renderNotificationTemplate({
      ...template("en"),
      text: "{{customerName}}",
    }, {
      bookingId: "booking-a",
      customerName: "",
    })).toThrow(/text/iu);
    expect(() => renderNotificationTemplate({
      ...template("en"),
      html: "{{customerName}}",
    }, {
      bookingId: "booking-a",
      customerName: "",
    })).toThrow(/HTML/iu);
  });

  test("uses versioned length framing for stable delivery and Message identifiers", () => {
    const first = createNotificationDeliveryIdentity({
      eventId: "ab",
      channel: "SMTP",
      stableRecipientId: "c",
    });
    const repeated = createNotificationDeliveryIdentity({
      eventId: "ab",
      channel: "SMTP",
      stableRecipientId: "c",
    });
    const differentlyFramed = createNotificationDeliveryIdentity({
      eventId: "a",
      channel: "SMTP",
      stableRecipientId: "bc",
    });

    expect(first).toEqual(repeated);
    expect(first.deliveryId).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.messageId).toBe(
      `<${first.deliveryId}@delivery.reserbase.invalid>`,
    );
    expect(differentlyFramed.deliveryId).not.toBe(first.deliveryId);
    expect(() => createNotificationDeliveryIdentity({
      eventId: "행".repeat(30),
      channel: "SMTP",
      stableRecipientId: "수".repeat(60),
    })).not.toThrow();
    expect(Object.isFrozen(first)).toBe(true);
  });
});
