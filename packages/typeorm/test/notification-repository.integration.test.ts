import {
  createNotificationSafeFailureMetadata,
  createOutboxFailureMetadata,
  type NotificationDeliveryPlanInput,
} from "@reserbase/core";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmMaintenanceJobRepository,
  createTypeOrmNotificationRepository,
  createTypeOrmOutboxRepository,
  createTypeOrmTenancyRepositories,
} from "../src/index.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
  openDataSources.clear();
});

async function fixture(input: Readonly<{
  migrationCount?: number;
}> = {}) {
  const tablePrefix = "notification_";
  const namespace = createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix,
  });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations].slice(0, input.migrationCount),
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  const organizations = createTypeOrmTenancyRepositories(dataSource)
    .systemOrganizations;
  await organizations.insert({
    organizationId: "organization-a",
    displayName: "Organization A",
    state: "ACTIVE",
  });
  await organizations.insert({
    organizationId: "organization-b",
    displayName: "Organization B",
    state: "ACTIVE",
  });
  if (input.migrationCount === undefined) await dataSource.transaction(async (manager) => {
    await createTypeOrmOutboxRepository(dataSource, manager).append({
      schemaVersion: 1,
      eventId: "event-1",
      eventType: "booking.created",
      scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
      aggregate: { type: "booking", id: "booking-a" },
      payload: {},
      jobId: "delivery.booking-domain-event",
      attemptLimit: 3,
    });
  });
  return { dataSource, namespace, tablePrefix };
}

function delivery(
  stableRecipientId: string,
  subject = "Original subject",
): NotificationDeliveryPlanInput["deliveries"][number] {
  const deliveryId = stableRecipientId === "recipient-a" ? "a".repeat(64) : "b".repeat(64);
  return Object.freeze({
    deliveryId,
    organizationId: "organization-a",
    eventId: "event-1",
    channel: "SMTP" as const,
    stableRecipientId,
    address: `${stableRecipientId}@example.test`,
    locale: "en",
    templateId: "template-booking-created-en",
    templateEventType: "booking.created",
    templateLocale: "en",
    templateRevision: 1,
    rendered: Object.freeze({ subject, text: "Original text", html: null }),
    messageId: `<${deliveryId}@delivery.reserbase.invalid>`,
  });
}

describe("notification repository", () => {
  test("migration 19 creates exactly the template and delivery tables and reverses", async () => {
    const { dataSource, tablePrefix } = await fixture({ migrationCount: 19 });
    const tables = await dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name",
      [`${tablePrefix}notification_%`],
    ) as Array<{ name: string }>;
    expect(tables.map(({ name }) => name)).toEqual([
      `${tablePrefix}notification_delivery`,
      `${tablePrefix}notification_template`,
    ]);

    await dataSource.undoLastMigration();
    const afterDown = await dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name",
      [`${tablePrefix}notification_%`],
    ) as Array<{ name: string }>;
    expect(afterDown).toEqual([]);
  });

  test("reads only active organization templates", async () => {
    const { dataSource } = await fixture();
    const repository = createTypeOrmNotificationRepository(dataSource);
    await repository.putTemplate({
      organizationId: "organization-a",
      templateId: "template-booking-created-en",
      eventType: "booking.created",
      locale: "EN-us",
      revision: 1,
      lifecycleState: "ACTIVE",
      subject: "Booking {{aggregateId}}",
      text: "Booking {{aggregateId}} changed.",
      html: null,
    });
    await repository.putTemplate({
      organizationId: "organization-b",
      templateId: "template-booking-created-en",
      eventType: "booking.created",
      locale: "EN-us",
      revision: 1,
      lifecycleState: "ACTIVE",
      subject: "Other organization",
      text: "Other organization",
      html: null,
    });

    await expect(repository.findActive({
      organizationId: "organization-a",
      eventType: "booking.created",
      locale: "en-US",
    })).resolves.toMatchObject({
      organizationId: "organization-a",
      locale: "en-us",
      subject: "Booking {{aggregateId}}",
    });
    await expect(repository.findActive({
      organizationId: "organization-a",
      eventType: "booking.created",
      locale: "ko",
    })).resolves.toBeNull();
  });

  test("redacts old terminal SMTP records while retaining stable delivery outcomes", async () => {
    const { dataSource } = await fixture();
    const repository = createTypeOrmNotificationRepository(dataSource);
    const delivered = delivery("recipient-a");
    const retryable = delivery("recipient-b");
    const identity = { organizationId: "organization-a", eventId: "event-1" };
    await repository.preparePlan({ ...identity, deliveries: [delivered, retryable] });
    await repository.beginAttempt(delivered);
    await repository.markDelivered(delivered);
    await dataSource.getRepository("ReserbaseNotificationDelivery").update(
      { eventId: identity.eventId },
      { updatedAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    const maintenance = createTypeOrmMaintenanceJobRepository(dataSource, {
      actorPrincipalId: "maintenance-service",
    });
    const run = () => maintenance.deleteAuditAndIdempotencyRecords({
      batchSize: 20, auditRetentionSeconds: 86_400, idempotencyRetentionSeconds: 86_400,
    });
    await expect(run()).resolves.toMatchObject({ affected: 1 });
    await expect(run()).resolves.toMatchObject({ affected: 0 });
    const frozen = await repository.findPreparedPlan(identity);
    expect(frozen).toEqual(expect.arrayContaining([
      expect.objectContaining({
        deliveryId: delivered.deliveryId,
        messageId: delivered.messageId,
        state: "DELIVERED",
        attemptCount: 1,
        address: "",
        rendered: { subject: "", text: "", html: null },
      }),
      expect.objectContaining({
        stableRecipientId: retryable.stableRecipientId,
        address: retryable.address,
        rendered: retryable.rendered,
      }),
    ]));
    expect(JSON.stringify(frozen)).not.toContain("recipient-a");
  });

  test("starts the dead-letter redaction window at the terminal outbox attempt", async () => {
    const { dataSource } = await fixture();
    const repository = createTypeOrmNotificationRepository(dataSource);
    const entry = delivery("recipient-a");
    const identity = { organizationId: "organization-a", eventId: "event-1" };
    await repository.preparePlan({ ...identity, deliveries: [entry] });
    const outbox = createTypeOrmOutboxRepository(dataSource);
    const [claim] = await outbox.claim({
      batchSize: 1, jobId: "delivery.booking-domain-event", attemptLimit: 3,
      leaseDurationSeconds: 10, leaseOwner: "redaction-fixture-worker",
    });
    await outbox.retry({
      eventId: claim!.eventId, leaseOwner: claim!.leaseOwner, leaseToken: claim!.leaseToken,
      retryDelaySeconds: 0, failure: createOutboxFailureMetadata("CLASSIFIED_PERMANENT_JOB_ERROR"),
    });
    const old = new Date("2000-01-01T00:00:00.000Z");
    await dataSource.getRepository("ReserbaseNotificationDelivery").update(
      { eventId: identity.eventId }, { updatedAt: old },
    );
    const maintenance = createTypeOrmMaintenanceJobRepository(dataSource, {
      actorPrincipalId: "maintenance-service",
    });
    const run = () => maintenance.deleteAuditAndIdempotencyRecords({
      batchSize: 20, auditRetentionSeconds: 86_400, idempotencyRetentionSeconds: 86_400,
    });
    await expect(run()).resolves.toMatchObject({ affected: 0 });
    await dataSource.getRepository("ReserbaseOutboxAttempt").update(
      { eventId: identity.eventId }, { completedAt: old },
    );
    await expect(run()).resolves.toMatchObject({ affected: 1 });
    await expect(repository.beginAttempt(entry)).resolves.toMatchObject({
      redactedAt: expect.any(String), attemptCount: 0, address: "", messageId: entry.messageId,
    });
  });

  test.each(["AVAILABLE", "COMPLETED"])("redacts terminal render failures while the outbox event is %s", async (state) => {
    const { dataSource } = await fixture();
    const repository = createTypeOrmNotificationRepository(dataSource);
    const terminal = { ...delivery("recipient-a"), renderFailure: true } as const;
    const retryable = delivery("recipient-b");
    const identity = { organizationId: "organization-a", eventId: "event-1" };
    await repository.preparePlan({ ...identity, deliveries: [terminal, retryable] });
    await repository.beginAttempt(retryable);
    await repository.markFailed(retryable, createNotificationSafeFailureMetadata("SMTP_CONNECTION_FAILED"));
    if (state === "COMPLETED") {
      const outbox = createTypeOrmOutboxRepository(dataSource);
      const [claim] = await outbox.claim({
        batchSize: 1, jobId: "delivery.booking-domain-event", attemptLimit: 3,
        leaseDurationSeconds: 10, leaseOwner: "redaction-fixture-worker",
      });
      await outbox.complete(claim!);
    }
    const maintenance = createTypeOrmMaintenanceJobRepository(dataSource, {
      actorPrincipalId: "maintenance-service",
    });
    const run = () => maintenance.deleteAuditAndIdempotencyRecords({
      batchSize: 20, auditRetentionSeconds: 86_400, idempotencyRetentionSeconds: 86_400,
    });
    await expect(run()).resolves.toMatchObject({ affected: 0 });
    await dataSource.getRepository("ReserbaseNotificationDelivery").update(
      { eventId: identity.eventId },
      { updatedAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    await expect(run()).resolves.toMatchObject({ affected: 1 });
    await expect(run()).resolves.toMatchObject({ affected: 0 });
    const prepared = await repository.findPreparedPlan(identity);
    expect(prepared).toEqual(expect.arrayContaining([
      expect.objectContaining({
        deliveryId: terminal.deliveryId,
        messageId: terminal.messageId,
        address: "",
        redactedAt: expect.any(String),
        failureCode: "SMTP_TEMPLATE_INVALID",
        attemptCount: 0,
      }),
      expect.objectContaining({
        deliveryId: retryable.deliveryId,
        stableRecipientId: retryable.stableRecipientId,
        address: retryable.address,
        rendered: retryable.rendered,
        failureCode: "SMTP_CONNECTION_FAILED",
        attemptCount: 1,
      }),
    ]));
    expect(JSON.stringify(prepared)).not.toContain(terminal.stableRecipientId);
    if (state === "AVAILABLE") {
      await expect(repository.beginAttempt(retryable)).resolves.toMatchObject({ attemptCount: 2 });
      await expect(repository.markDelivered(retryable)).resolves.toMatchObject({ state: "DELIVERED" });
    }
  });

  test("prepares the complete plan atomically and freezes retries", async () => {
    const { dataSource } = await fixture();
    const repository = createTypeOrmNotificationRepository(dataSource);
    const plan = {
      organizationId: "organization-a",
      eventId: "event-1",
      deliveries: [delivery("recipient-a"), delivery("recipient-b")],
    } as const;
    await expect(repository.findPreparedPlan({
      organizationId: "organization-a",
      eventId: "event-1",
    })).resolves.toBeNull();
    await expect(repository.preparePlan({
      ...plan,
      deliveries: [{
        ...delivery("recipient-a"),
        templateEventType: "booking.cancelled",
      }],
    })).rejects.toMatchObject({ code: "NOTIFICATION_TEMPLATE_EVENT_MISMATCH" });
    await expect(repository.preparePlan(plan)).resolves.toHaveLength(2);
    await expect(repository.findPreparedPlan({
      organizationId: "organization-a",
      eventId: "event-1",
    })).resolves.toMatchObject([
      { stableRecipientId: "recipient-a", rendered: { subject: "Original subject" } },
      { stableRecipientId: "recipient-b", rendered: { subject: "Original subject" } },
    ]);

    await expect(repository.preparePlan({
      ...plan,
      deliveries: [
        delivery("recipient-a", "Conflicting subject"),
        { ...delivery("recipient-b"), stableRecipientId: "recipient-c" },
      ],
    })).rejects.toThrow(/conflict/iu);

    const repeated = await repository.preparePlan(plan);
    expect(repeated.map(({ rendered }) => rendered.subject)).toEqual([
      "Original subject",
      "Original subject",
    ]);
    await expect(dataSource.getRepository("ReserbaseNotificationDelivery").count())
      .resolves.toBe(2);

    const unicodeEventId = "행".repeat(30);
    await dataSource.transaction(async (manager) => {
      await createTypeOrmOutboxRepository(dataSource, manager).append({
        schemaVersion: 1,
        eventId: unicodeEventId,
        eventType: "booking.created",
        scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
        aggregate: { type: "booking", id: "booking-unicode" },
        payload: {},
        jobId: "delivery.booking-domain-event",
        attemptLimit: 3,
      });
    });
    await expect(repository.preparePlan({
      organizationId: "organization-a",
      eventId: unicodeEventId,
      deliveries: [{
        ...delivery("recipient-a"),
        deliveryId: "c".repeat(64),
        eventId: unicodeEventId,
        messageId: `<${"c".repeat(64)}@delivery.reserbase.invalid>`,
        stableRecipientId: "수".repeat(60),
      }],
    })).resolves.toHaveLength(1);
  });

  test("increments attempts before delivery and persists only safe failures", async () => {
    const { dataSource } = await fixture();
    const repository = createTypeOrmNotificationRepository(dataSource);
    const [prepared] = await repository.preparePlan({
      organizationId: "organization-a",
      eventId: "event-1",
      deliveries: [delivery("recipient-a")],
    });
    const identity = {
      organizationId: prepared!.organizationId,
      eventId: prepared!.eventId,
      deliveryId: prepared!.deliveryId,
    };

    await expect(repository.markDelivered(identity)).rejects.toMatchObject({
      code: "NOTIFICATION_ATTEMPT_NOT_STARTED",
    });
    await expect(repository.beginAttempt(identity)).resolves.toMatchObject({
      attemptCount: 1,
      state: "PENDING",
    });
    await expect(repository.markFailed(identity, {
      code: "SMTP_CONNECTION_FAILED",
      message: "password=hunter2 socket refused",
    } as never)).rejects.toThrow(/library-created/iu);
    await expect(repository.markFailed(
      identity,
      createNotificationSafeFailureMetadata("SMTP_CONNECTION_FAILED"),
    )).resolves.toMatchObject({
      failureCode: "SMTP_CONNECTION_FAILED",
      failureMessage: "SMTP connection failed.",
    });
    await expect(repository.markDelivered(identity)).resolves.toMatchObject({
      state: "DELIVERED",
      deliveredAt: expect.any(String),
      failureCode: null,
      failureMessage: null,
    });
    await expect(repository.beginAttempt(identity)).resolves.toMatchObject({
      state: "DELIVERED",
      attemptCount: 1,
    });
  });
});
