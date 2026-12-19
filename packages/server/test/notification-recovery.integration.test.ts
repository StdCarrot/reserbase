import * as core from "@reserbase/core";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as notifications from "../../notifications/src/index.js";
import { startSmtpServerFixture } from "../../notifications/test/fixtures/smtp-server.js";

import {
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  createBookingDomainDeliveryHandler,
  createBookingService,
  createJobRegistry,
  createJobRunner,
  createSmtpNotificationDeliveryEffect,
} from "../src/index.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
  openDataSources.clear();
});

async function fixture() {
  const namespace = typeormAdapter.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "notification_recovery_",
  });
  const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(
    namespace,
  );
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();

  const context = core.requireOrganizationContext(Object.freeze({
    principal: Object.freeze({ kind: "principal" as const, principalId: "customer" }),
    organizationId: "organization-a",
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze([]),
    requestId: "request-notification-recovery",
  }));
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId: "organization-a",
    displayName: "Organization A",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "customer",
    kind: "principal",
  });
  await tenancy.scopeHierarchy.createScope(context, {
    scopeNodeId: "location",
    kind: "LOCATION",
    displayName: "Location",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.services.insert(context, {
    serviceId: "service-a",
    displayName: "Service",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(context, {
    serviceOfferingId: "offering-a",
    serviceId: "service-a",
    scopeNodeId: "location",
    displayName: "Offering",
    inventoryMode: "ON_DEMAND",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: null,
    state: "ACTIVE",
  });
  return { context, dataSource };
}

describe("notification recovery from a committed booking", () => {
  test("retries the frozen booking notification after losing the DATA acknowledgement", async ({
    onTestFinished,
  }) => {
    const { context, dataSource } = await fixture();
    const eventId = "event-notification-recovery";
    const bookingId = "booking-notification-recovery";
    await createBookingService({ dataSource }).create(context, {
      auditEntryId: eventId,
      idempotencyKey: "booking-notification-recovery",
      booking: {
        organizationId: "organization-a",
        bookingId,
        serviceOfferingId: "offering-a",
        scopeNodeId: "location",
        createdByPrincipalId: "customer",
        occurrenceId: null,
        bookingSeriesId: null,
        recurrenceId: null,
        startInstant: "2027-07-20T10:00:00.000Z",
        endInstant: "2027-07-20T11:00:00.000Z",
        timeZone: "UTC",
        partySize: 1,
        participantIds: ["customer"],
        policySnapshot: core.createBookingLifecyclePolicySnapshot({
          approvalRequirementId: null,
          paymentRequirementId: null,
          paymentTiming: null,
          assignmentRequirementIds: [],
          cancellationCutoffMinutes: null,
          reschedulingCutoffMinutes: null,
        }),
        priceSnapshot: null,
        unmetRequirements: [],
        holdExpiresInstant: null,
        externalIdentifiers: {},
        metadata: {},
        createdInstant: "2026-07-29T00:00:00.000Z",
        allocations: [],
      },
    });

    const notificationRepository =
      typeormAdapter.createTypeOrmNotificationRepository(dataSource);
    const template = {
      organizationId: context.organizationId,
      templateId: "booking-created-en",
      eventType: "booking.created",
      locale: "en",
      revision: 1,
      lifecycleState: "ACTIVE",
      subject: "Booking created",
      text: "Your booking {{aggregateId}} has been created.",
      html: "<p>Your booking {{aggregateId}} has been created.</p>",
    } as const;
    await notificationRepository.putTemplate(template);

    const relay = await startSmtpServerFixture({
      tls: true,
      dropFirstDataAcknowledgement: true,
    });
    onTestFinished(() => relay.close());
    const recipient = "customer@example.test";
    let address = recipient;
    const notificationHandler = notifications.createNotificationHandler({
      audienceResolver: {
        async resolve(event) {
          return core.createNotificationAudiencePlan({
            eventId: event.eventId,
            organizationId: event.organizationId,
            recipients: [{
              organizationId: event.organizationId,
              stableRecipientId: "customer",
              address,
              userLocale: "en",
              organizationLocale: "ko",
              values: { aggregateId: event.aggregateId },
            }],
          });
        },
      },
      templateStore: notificationRepository,
      deliveryStore: notificationRepository,
      transport: notifications.createSmtpTransport({
        host: "127.0.0.1",
        port: relay.port,
        secure: true,
        senderAddress: "notifications@example.test",
        credentials: { username: "fixture-user", password: "fixture-password" },
        connectionTimeoutMilliseconds: 1_000,
        commandTimeoutMilliseconds: 1_000,
        totalTimeoutMilliseconds: 3_000,
      }),
    });
    const runner = createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
      registry: createJobRegistry([
        createBookingDomainDeliveryHandler({
          effects: [createSmtpNotificationDeliveryEffect(notificationHandler)],
          progress: typeormAdapter.createTypeOrmBookingDeliveryProgressRepository(dataSource),
        }),
      ]),
    });
    const runInput = {
      jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
      batchSize: 1,
      attemptLimit: 8,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 30,
      leaseOwner: "notification-worker-1",
    } as const;

    await expect(runner.runOnce(runInput)).resolves.toMatchObject({
      claimed: 1,
      retried: 1,
      succeeded: 0,
    });
    expect(relay.messages).toHaveLength(1);
    await expect(dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
      organizationId: "organization-a",
      bookingId,
    })).resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({
      eventId,
    })).resolves.toMatchObject({ state: "AVAILABLE", attemptCount: 1 });
    await expect(dataSource.getRepository("ReserbaseNotificationDelivery")
      .findOneByOrFail({ eventId })).resolves.toMatchObject({
        state: "PENDING",
        attemptCount: 1,
        failureCode: "SMTP_CONNECTION_FAILED",
        failureMessage: "SMTP connection failed.",
      });

    address = "changed@example.test";
    await notificationRepository.putTemplate({
      ...template,
      revision: 2,
      subject: "Updated booking notice",
      text: "The active booking template has changed.",
      html: null,
    });
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { eventId },
      { availableAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    await expect(runner.runOnce({
      ...runInput,
      leaseOwner: "notification-worker-2",
    })).resolves.toMatchObject({ claimed: 1, succeeded: 1, retried: 0 });
    await expect(dataSource.getRepository("ReserbaseNotificationDelivery")
      .findOneByOrFail({ eventId })).resolves.toMatchObject({
        state: "DELIVERED",
        attemptCount: 2,
        failureCode: null,
        failureMessage: null,
        address: recipient,
        templateRevision: 1,
      });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({
      eventId,
    })).resolves.toMatchObject({ state: "COMPLETED", attemptCount: 2 });
    expect(relay.messages).toHaveLength(2);
    const { messageId } = notifications.createNotificationDeliveryIdentity({
      eventId,
      channel: "SMTP",
      stableRecipientId: "customer",
    });
    for (const message of relay.messages) {
      expect(message.commands.some((line) => line.startsWith("AUTH PLAIN "))).toBe(true);
      expect(message.commands.filter((line) => line.startsWith("RCPT TO:")))
        .toEqual([`RCPT TO:<${recipient}>`]);
      expect(message.rawData).toContain(`To: <${recipient}>\r\n`);
      expect(message.rawData).toContain(`Message-ID: ${messageId}\r\n`);
    }
    const first = relay.messages[0]!.rawData;
    const retry = relay.messages[1]!.rawData;
    expect(first).toContain("Subject: Booking created\r\n");
    expect(first).toContain("Content-Type: multipart/alternative;");
    expect(first).toContain(`\r\nYour booking ${bookingId} has been created.\r\n`);
    expect(first).toContain(`\r\n<p>Your booking ${bookingId} has been created.</p>\r\n`);
    // The transport generates a Date header at each send.
    const dateHeader = /^Date: [^\r\n]+\r\n/mu;
    expect(retry.replace(dateHeader, "")).toBe(first.replace(dateHeader, ""));
  });
});
