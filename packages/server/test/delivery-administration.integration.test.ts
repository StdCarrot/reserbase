import * as core from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDeliveryAdministrationOperationServices,
  createIdempotencyService,
  createOrganizationMutationSupport,
  createPublicMutationExecutor,
} from "../src/index.js";

const openDataSources = new Map<DataSource, (() => Promise<void>) | undefined>();
const databaseTier = process.env.RESERBASE_STAGE6_DELIVERY_ADMIN_TIER;

if (
  databaseTier !== undefined
  && databaseTier !== "postgres-schema"
  && databaseTier !== "mysql-database"
  && databaseTier !== "mysql-prefix"
  && databaseTier !== "sqlite-prefix"
) {
  throw new TypeError("Unknown delivery administration database tier.");
}

afterEach(async () => {
  const sources = [...openDataSources];
  openDataSources.clear();
  await Promise.all(sources.map(async ([dataSource, dispose]) => {
    try {
      if (dataSource.isInitialized) await dataSource.destroy();
    } finally {
      await dispose?.();
    }
  }));
});

function context(organizationId: string) {
  return core.requireOrganizationContext({
    principal: { kind: "principal", principalId: "administrator" },
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `delivery-administration-${organizationId}`,
  });
}

async function fixture() {
  const database = databaseTier === undefined || databaseTier === "sqlite-prefix"
    ? undefined
    : await createDatabaseFixture(databaseTier === "postgres-schema" ? "postgres" : "mysql");
  const namespace = databaseTier === "postgres-schema"
    ? typeormAdapter.createDatabaseNamespace({ dialect: "postgres", schema: "delivery_admin" })
    : databaseTier === "mysql-database"
      ? typeormAdapter.createDatabaseNamespace({ dialect: "mysql", database: database!.namespaceDatabaseName })
      : typeormAdapter.createDatabaseNamespace({
          dialect: databaseTier === "mysql-prefix" ? "mysql" : "sqlite",
          tablePrefix: "delivery_admin_",
        });
  const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(namespace);
  const dataSource = database?.createDataSource(configuration) ?? new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  openDataSources.set(dataSource, database?.dispose);
  await dataSource.initialize();
  await dataSource.runMigrations();
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId: "organization-a",
    displayName: "Organization A",
    state: "ACTIVE",
  });
  await tenancy.systemOrganizations.insert({
    organizationId: "organization-b",
    displayName: "Organization B",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "administrator",
    kind: "principal",
  });
  const notifications = typeormAdapter.createTypeOrmNotificationRepository(
    dataSource,
  );
  const outbox = typeormAdapter.createTypeOrmOutboxRepository(dataSource);
  const mutations = createOrganizationMutationSupport({
    audit: typeormAdapter.createTypeOrmAuditRepository(dataSource),
    executor: createPublicMutationExecutor({
      idempotency: createIdempotencyService({
        store: typeormAdapter.createTypeOrmIdempotencyRepository(dataSource),
      }),
    }),
  });
  const service = createDeliveryAdministrationOperationServices({
    mutations,
    notifications,
    outbox,
    providerStates: [
      {
        providerId: "webhook",
        kind: "WEBHOOK",
        required: false,
        state: "AVAILABLE",
        errorCode: null,
      },
      {
        providerId: "smtp",
        kind: "NOTIFICATION",
        required: false,
        state: "UNCONFIGURED",
        errorCode: "SMTP_NOT_CONFIGURED",
        ...{ relayCredential: "private-host-value" },
      },
    ],
  });
  return { dataSource, notifications, outbox, service };
}

describe("delivery administration operations", () => {
  test.each([
    ["a malformed placeholder", { subject: "Update {{ malformed }}" }],
    ["a subject line break", { subject: "Subject\nAdditional header" }],
    ["an oversized subject", { subject: "x".repeat(256) }],
    ["an unsupported event field", { text: "Unknown value {{unavailable}}" }],
  ] as const)("rejects an SMTP template with %s before publishing", async (_issue, invalid) => {
    const current = await fixture();
    await expect(current.service.notificationTemplate.put(context("organization-a"), {
      templateId: "booking-en",
      eventType: "booking.created",
      locale: "en",
      revision: 1,
      lifecycleState: "ACTIVE",
      subject: "Booking {{aggregateId}}",
      text: "Your booking was created.",
      html: null,
      idempotencyKey: "invalid-template",
      ...invalid,
    })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  test("puts, lists, reads, and disables organization notification templates", async () => {
    const current = await fixture();
    const trusted = context("organization-a");
    await expect(current.service.notificationTemplate.put(trusted, {
      templateId: "booking-approved-en",
      eventType: "booking.approved",
      locale: "en",
      revision: 1,
      lifecycleState: "ACTIVE",
      subject: "Booking {{aggregateId}} confirmed",
      text: "Your booking is confirmed.",
      html: null,
      idempotencyKey: "template-put",
    })).resolves.toMatchObject({
      category: "VALUE",
      payload: { organizationId: "organization-a", revision: 1 },
    });
    await expect(current.service.notificationTemplate.list(trusted, {
      cursor: null,
      limit: 10,
    })).resolves.toMatchObject({
      payload: {
        items: [{ templateId: "booking-approved-en" }],
        nextCursor: null,
      },
    });
    await expect(current.service.notificationTemplate.read(
      trusted,
      "booking-approved-en",
    )).resolves.toMatchObject({ payload: { lifecycleState: "ACTIVE" } });
    await expect(current.service.notificationTemplate.disable(trusted, {
      templateId: "booking-approved-en",
      idempotencyKey: "template-disable",
    })).resolves.toMatchObject({ category: "EMPTY", payload: null });
    await expect(current.notifications.findById(
      "organization-a",
      "booking-approved-en",
    )).resolves.toMatchObject({ lifecycleState: "INACTIVE", revision: 2 });
    await expect(current.dataSource.getRepository("ReserbaseAuditEntry").count())
      .resolves.toBe(2);
  });

  test("publishes a waitlist offer template with the booking identifier", async () => {
    const current = await fixture();
    await expect(current.service.notificationTemplate.put(context("organization-a"), {
      templateId: "waitlist-offer-en",
      eventType: "waitlist.offered",
      locale: "en",
      revision: 1,
      lifecycleState: "ACTIVE",
      subject: "A place is available",
      text: "Accept the offer for booking {{bookingId}} before it expires.",
      html: null,
      idempotencyKey: "waitlist-template-put",
    })).resolves.toMatchObject({ payload: { eventType: "waitlist.offered", revision: 1 } });
  });

  test("shows bounded dead-letter history and replays only inside its organization", async () => {
    const current = await fixture();
    await current.outbox.append({
      schemaVersion: 1,
      eventId: "dead-letter-event",
      eventType: "booking.created",
      scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
      aggregate: { type: "booking", id: "booking-a" },
      payload: { bookingId: "booking-a" },
      jobId: "delivery.booking-domain-event",
      attemptLimit: 1,
    });
    const [claim] = await current.outbox.claim({
      batchSize: 1,
      attemptLimit: 1,
      jobId: "delivery.booking-domain-event",
      leaseDurationSeconds: 30,
      leaseOwner: "failed-worker",
    });
    await current.outbox.retry({
      eventId: claim!.eventId,
      leaseOwner: claim!.leaseOwner,
      leaseToken: claim!.leaseToken,
      attemptLimit: 1,
      failure: core.createOutboxFailureMetadata(
        "CLASSIFIED_PERMANENT_JOB_ERROR",
      ),
      retryDelaySeconds: 1,
    });

    const trusted = context("organization-a");
    const inspected = await current.service.deadLetter.read(
      trusted,
      "dead-letter-event",
    );
    expect(inspected).toMatchObject({
      payload: {
        record: { eventId: "dead-letter-event", state: "DEAD_LETTER" },
        attempts: [{
          attemptNumber: 1,
          outcome: "DEAD_LETTER",
          errorCode: "CLASSIFIED_PERMANENT_JOB_ERROR",
        }],
        nextRetryAt: null,
      },
    });
    expect(JSON.stringify(inspected)).not.toContain("leaseToken");
    await expect(current.service.deadLetter.read(
      context("organization-b"),
      "dead-letter-event",
    )).rejects.toMatchObject({ code: "OUTBOX_DEAD_LETTER_NOT_FOUND" });
    await expect(current.service.deadLetter.replay(trusted, {
      eventId: "dead-letter-event",
      idempotencyKey: "dead-letter-replay",
    })).resolves.toMatchObject({
      category: "ACCEPTED",
      payload: { eventId: "dead-letter-event", state: "AVAILABLE" },
    });
    await expect(current.outbox.findDeadLetter(
      core.createOrganizationOperationScope(trusted),
      "dead-letter-event",
    )).resolves.toBeNull();
  });

  test("returns stable paginated provider support without configuration secrets", async () => {
    const current = await fixture();
    const first = await current.service.providerState.list(
      context("organization-a"),
      { cursor: null, limit: 1 },
    );
    expect(first).toMatchObject({
      payload: {
        items: [{ providerId: "smtp", state: "UNCONFIGURED" }],
        nextCursor: expect.any(String),
      },
    });
    const cursor = (first.payload as { nextCursor: string }).nextCursor;
    await expect(current.service.providerState.list(
      context("organization-a"),
      { cursor, limit: 1 },
    )).resolves.toMatchObject({
      payload: {
        items: [{ providerId: "webhook", state: "AVAILABLE" }],
        nextCursor: null,
      },
    });
    expect(JSON.stringify(first)).not.toMatch(/secret|credential|private-host-value/i);
  });
});
