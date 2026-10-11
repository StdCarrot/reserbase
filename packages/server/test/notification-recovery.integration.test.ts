import * as core from "@reserbase/core";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as notifications from "../../notifications/src/index.js";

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
  test("keeps the booking committed and retries its frozen SMTP delivery", async () => {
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
    let sendAttempts = 0;
    const notificationHandler = notifications.createNotificationHandler({
      audienceResolver: {
        async resolve(event) {
          return core.createNotificationAudiencePlan({
            eventId: event.eventId,
            organizationId: event.organizationId,
            recipients: [{
              organizationId: event.organizationId,
              stableRecipientId: "customer",
              address: "customer@example.test",
              userLocale: "en",
              organizationLocale: "ko",
              values: { aggregateId: event.aggregateId },
            }],
          });
        },
      },
      templateStore: notificationRepository,
      deliveryStore: notificationRepository,
      transport: {
        async send() {
          sendAttempts += 1;
          if (sendAttempts === 1) {
            throw new notifications.SmtpTransportError("SMTP_CONNECTION_FAILED");
          }
          return { accepted: true };
        },
      },
    });
    const runner = createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
      registry: createJobRegistry([
        createBookingDomainDeliveryHandler({
          effects: [createSmtpNotificationDeliveryEffect(notificationHandler)],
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
      });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneByOrFail({
      eventId,
    })).resolves.toMatchObject({ state: "COMPLETED", attemptCount: 2 });
    expect(sendAttempts).toBe(2);
  });
});
