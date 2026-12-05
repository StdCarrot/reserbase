import {
  createOrganizationOperationScope,
  createWebhookFailureMetadata,
  requireOrganizationContext,
} from "@reserbase/core";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOutboxRepository,
  createTypeOrmTenancyRepositories,
  createTypeOrmWebhookRepository,
  createTypeOrmWebhookSecretRetirementRepository,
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
  const tablePrefix = "webhook_";
  const namespace = createDatabaseNamespace({ dialect: "sqlite", tablePrefix });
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
  await createTypeOrmTenancyRepositories(dataSource).systemOrganizations.insert({
    organizationId: "organization-a",
    displayName: "Organization A",
    state: "ACTIVE",
  });
  const outboxEvent = input.migrationCount === undefined ? await dataSource.transaction(async (manager) => (
    createTypeOrmOutboxRepository(dataSource, manager).append({
      schemaVersion: 1,
      eventId: "event-webhook-1",
      eventType: "booking.created",
      scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
      aggregate: { type: "booking", id: "booking-a" },
      payload: {},
      jobId: "delivery.booking-domain-event",
      attemptLimit: 3,
    })
  )) : null;
  const scope = createOrganizationOperationScope(requireOrganizationContext({
    principal: { kind: "principal", principalId: "principal-a" },
    organizationId: "organization-a",
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: "request-a",
  }));
  return { dataSource, tablePrefix, scope, outboxEvent };
}

describe("webhook repository", () => {
  test("retires disabled webhook references durably after transient store failure", async () => {
    const { dataSource, scope } = await fixture();
    const repository = createTypeOrmWebhookRepository(dataSource);
    await repository.create(scope, {
      subscriptionId: "retired-hook",
      endpointUrl: "https://hooks.example.test/events",
      eventTypes: ["booking.created"],
      currentSecret: { reference: "initial-reference", keyId: "store-key", version: 1 },
    });
    await repository.rotateSecret(scope, {
      subscriptionId: "retired-hook",
      secret: { reference: "rotated-reference", keyId: "store-key", version: 2 },
      previousSecretValidUntil: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await repository.disable(scope, "retired-hook");

    const removed: string[] = [];
    let available = false;
    const remove = async (input: Readonly<{ reference: string }>) => {
      if (!available) throw new Error("External store unavailable");
      removed.push(input.reference);
    };
    await expect(createTypeOrmWebhookSecretRetirementRepository(dataSource).run({
      batchSize: 20, secrets: { remove },
    })).resolves.toMatchObject({ affected: 0 });
    expect(removed).toEqual([]);
    await dataSource.getRepository("ReserbaseWebhookSecretRetirement").update(
      { organizationId: "organization-a" },
      { availableAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    available = true;
    await expect(createTypeOrmWebhookSecretRetirementRepository(dataSource).run({
      batchSize: 20, secrets: { remove },
    })).resolves.toMatchObject({ affected: 2 });
    expect(removed.sort()).toEqual(["initial-reference", "rotated-reference"]);
    await expect(repository.findById(scope, "retired-hook")).resolves.toMatchObject({
      state: "DISABLED", currentSecret: { version: 2 }, previousSecret: null,
    });
  });

  test("removes an expired webhook key while preserving the active reference", async () => {
    const { dataSource, scope } = await fixture();
    const repository = createTypeOrmWebhookRepository(dataSource);
    await repository.create(scope, {
      subscriptionId: "rotated-hook",
      endpointUrl: "https://hooks.example.test/events",
      eventTypes: ["booking.created"],
      currentSecret: { reference: "overlap-reference", keyId: "store-key", version: 1 },
    });
    await repository.rotateSecret(scope, {
      subscriptionId: "rotated-hook",
      secret: { reference: "active-reference", keyId: "store-key", version: 2 },
      previousSecretValidUntil: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const removed: string[] = [];
    const run = () => createTypeOrmWebhookSecretRetirementRepository(dataSource).run({
      batchSize: 10,
      secrets: { async remove({ reference }) { removed.push(reference); } },
    });
    await expect(run()).resolves.toMatchObject({ affected: 0 });
    await dataSource.getRepository("ReserbaseWebhookSubscription").update(
      { subscriptionId: "rotated-hook" },
      { previousSecretValidUntil: new Date("2000-01-01T00:00:00.000Z") },
    );
    await expect(run()).resolves.toMatchObject({ affected: 1 });
    expect(removed).toEqual(["overlap-reference"]);
    await expect(repository.findById(scope, "rotated-hook")).resolves.toMatchObject({
      state: "ACTIVE", currentSecret: { reference: "active-reference", version: 2 }, previousSecret: null,
    });
  });

  test("migration 20 creates exactly subscription and delivery tables and reverses", async () => {
    const { dataSource, tablePrefix } = await fixture({ migrationCount: 20 });
    const rows = await dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name",
      [`${tablePrefix}webhook_%`],
    ) as Array<{ name: string }>;
    expect(rows.map(({ name }) => name)).toEqual([
      `${tablePrefix}webhook_delivery`,
      `${tablePrefix}webhook_subscription`,
    ]);
    await dataSource.undoLastMigration();
    await expect(dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name",
      [`${tablePrefix}webhook_%`],
    )).resolves.toEqual([]);
  });

  test("stores only secret references, rotates with overlap, and scopes active selection", async () => {
    const { dataSource, scope, tablePrefix } = await fixture();
    const repository = createTypeOrmWebhookRepository(dataSource);
    const created = await repository.create(scope, {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/reserbase",
      eventTypes: ["booking.created", "booking.cancelled"],
      currentSecret: {
        reference: "external-secret-reference-v1",
        keyId: "envelope-key-a",
        version: 1,
      },
    });
    expect(created).toMatchObject({
      state: "ACTIVE",
      currentSecret: { version: 1 },
      previousSecret: null,
    });
    await expect(repository.findActiveForEvent({
      organizationId: "organization-a",
      eventType: "booking.created",
    })).resolves.toHaveLength(1);
    await expect(repository.findActiveForEvent({
      organizationId: "organization-a",
      eventType: "booking.approved",
    })).resolves.toEqual([]);

    const previousSecretValidUntil = new Date(
      Date.now() + 24 * 60 * 60 * 1_000,
    ).toISOString();
    const rotated = await repository.rotateSecret(scope, {
      subscriptionId: "subscription-a",
      secret: {
        reference: "external-secret-reference-v2",
        keyId: "envelope-key-b",
        version: 2,
      },
      previousSecretValidUntil,
    });
    expect(rotated).toMatchObject({
      currentSecret: { reference: "external-secret-reference-v2", version: 2 },
      previousSecret: { reference: "external-secret-reference-v1", version: 1 },
      previousSecretValidUntil,
    });
    const raw = JSON.stringify(await dataSource.query(
      `SELECT * FROM "${tablePrefix}webhook_subscription"`,
    ));
    expect(raw).toContain("external-secret-reference-v2");
    expect(raw).not.toContain("whsec_");
    expect(raw).not.toContain("raw-secret");

    await repository.disable(scope, "subscription-a");
    await expect(repository.findActiveForEvent({
      organizationId: "organization-a",
      eventType: "booking.created",
    })).resolves.toEqual([]);
  });

  test("applies the selection bound to subscriptions for the requested event", async () => {
    const { dataSource, scope } = await fixture();
    const repository = createTypeOrmWebhookRepository(dataSource);
    for (let index = 0; index <= 100; index += 1) {
      await repository.create(scope, {
        subscriptionId: `subscription-${index}`,
        endpointUrl: "https://hooks.example.test/reserbase",
        eventTypes: ["booking.approved"],
        currentSecret: { reference: "secret-reference", keyId: "key", version: 1 },
      });
    }
    await repository.create(scope, {
      subscriptionId: "selection-target",
      endpointUrl: "https://hooks.example.test/reserbase",
      eventTypes: ["booking.created"],
      currentSecret: { reference: "secret-reference", keyId: "key", version: 1 },
    });
    await expect(repository.findActiveForEvent({
      organizationId: "organization-a", eventType: "booking.created",
    })).resolves.toEqual([expect.objectContaining({ subscriptionId: "selection-target" })]);
    const selection = { organizationId: "organization-a", eventType: "booking.approved" };
    const page = await repository.findActiveForEventPage(selection);
    expect(page.items).toHaveLength(100);
    expect(page.nextAfterSubscriptionId).toBe(page.items.at(-1)?.subscriptionId);
    const remainder = await repository.findActiveForEventPage({
      ...selection,
      afterSubscriptionId: page.nextAfterSubscriptionId!,
    });
    expect(remainder.nextAfterSubscriptionId).toBeNull();
    expect(remainder.items).toEqual([expect.objectContaining({ subscriptionId: "subscription-99" })]);
  });

  test("retains event identity across a webhook cutover and persists normalized metadata", async () => {
    const { dataSource, scope, outboxEvent } = await fixture();
    if (outboxEvent === null) throw new Error("Expected a migrated outbox fixture.");
    const repository = createTypeOrmWebhookRepository(dataSource);
    await repository.create(scope, {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/original",
      eventTypes: ["booking.created"],
      currentSecret: {
        reference: "external-secret-reference-v1",
        keyId: "envelope-key-a",
        version: 1,
      },
    });
    const prepared = await repository.prepare({
      deliveryId: "a".repeat(64),
      organizationId: "organization-a",
      eventId: "event-webhook-1",
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/original",
      eventType: "booking.created",
      eventCreatedAt: outboxEvent.occurredAt,
    });
    await repository.update(scope, {
      subscriptionId: "subscription-a",
      endpointUrl: "https://hooks.example.test/changed",
      eventTypes: ["booking.created"],
    });
    await expect(repository.prepare({
      ...prepared,
      endpointUrl: "https://hooks.example.test/changed",
    })).rejects.toThrow(/conflict/iu);
    const identity = {
      deliveryId: prepared.deliveryId,
      organizationId: prepared.organizationId,
      eventId: prepared.eventId,
      subscriptionId: prepared.subscriptionId,
    };
    await expect(repository.beginAttempt(identity)).resolves.toMatchObject({
      attemptCount: 1,
      endpointUrl: "https://hooks.example.test/changed",
    });
    await expect(repository.markFailed(
      identity,
      createWebhookFailureMetadata("WEBHOOK_RESPONSE_RETRYABLE"),
      {
        responseStatus: 503,
        responseContentType: "Text/Plain; Charset=UTF-8",
        responseBytes: 8_192,
        durationMilliseconds: 25,
      },
    )).resolves.toMatchObject({
      state: "PENDING",
      responseStatus: 503,
      responseContentType: "text/plain",
      responseBytes: 8_192,
      failureCode: "WEBHOOK_RESPONSE_RETRYABLE",
    });
    const stored = dataSource.getRepository("ReserbaseWebhookDelivery");
    for (const [legacy, expected] of [
      ["Text/Plain; Charset=UTF-8", "text/plain"],
      ["opaque-legacy-value", null],
    ] as const) {
      await stored.update({ deliveryId: prepared.deliveryId }, { responseContentType: legacy });
      await dataSource.undoLastMigration();
      await dataSource.runMigrations();
      await expect(stored.findOneBy({ deliveryId: prepared.deliveryId })).resolves.toMatchObject({
        responseContentType: expected,
      });
    }
    await expect(repository.markDelivered(identity, {
      responseStatus: 204,
      responseContentType: null,
      responseBytes: 0,
      durationMilliseconds: 4,
    })).resolves.toMatchObject({
      state: "DELIVERED",
      responseStatus: 204,
      failureCode: null,
      deliveredAt: expect.any(String),
    });
    await expect(repository.inspect(scope, "subscription-a"))
      .resolves.toMatchObject([{ endpointUrl: "https://hooks.example.test/changed" }]);
  });
});
