import {
  createOrganizationOperationScope,
  createWebhookFailureMetadata,
  requireOrganizationContext,
  WebhookDeliveryFailureError,
  type OutboxClaimedRecord,
} from "@reserbase/core";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { describe, expect, test, vi } from "vitest";

import * as notifications from "../../notifications/src/index.js";

import {
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  JobPermanentError,
  JobTransientError,
  createBookingDomainDeliveryHandler,
  createJobRegistry,
  createJobRunner,
  createWebhookTestEnqueuer,
  createWebhookDeliveryEffect,
} from "../src/index.js";

function event(): OutboxClaimedRecord {
  return Object.freeze({
    schemaVersion: 1,
    eventId: "event-webhook-job",
    eventType: "booking.created",
    scope: Object.freeze({
      kind: "ORGANIZATION" as const,
      organizationId: "organization-a",
    }),
    aggregate: Object.freeze({ type: "booking", id: "booking-a" }),
    payload: Object.freeze({}),
    jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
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

describe("webhook outbox composition", () => {
  test("passes the outer abort signal to the webhook handler", async () => {
    const handle = vi.fn(async () => ({ delivered: 1 }));
    const controller = new AbortController();
    const record = event();
    const handler = createBookingDomainDeliveryHandler({
      effects: [createWebhookDeliveryEffect({ handle })],
    });
    await handler.run(record, {
      deadlineAt: "2026-07-29T00:00:30.000Z",
      signal: controller.signal,
    });
    expect(handle).toHaveBeenCalledWith(record, { signal: controller.signal });
  });

  test("maps library-created webhook failures to retry and dead-letter classifications", async () => {
    const transient = createWebhookDeliveryEffect({
      async handle() {
        throw new WebhookDeliveryFailureError(
          createWebhookFailureMetadata("WEBHOOK_TIMEOUT"),
        );
      },
    });
    const permanent = createWebhookDeliveryEffect({
      async handle() {
        throw new WebhookDeliveryFailureError(
          createWebhookFailureMetadata("WEBHOOK_TARGET_RESTRICTED"),
        );
      },
    });
    await expect(transient.deliver(event(), {
      deadlineAt: "2026-07-29T00:00:30.000Z",
      signal: new AbortController().signal,
    })).rejects.toBeInstanceOf(JobTransientError);
    await expect(permanent.deliver(event(), {
      deadlineAt: "2026-07-29T00:00:30.000Z",
      signal: new AbortController().signal,
    })).rejects.toBeInstanceOf(JobPermanentError);
  });

  test("retries a committed SQLite delivery with the same event id and completes its frozen target", async () => {
    const namespace = typeormAdapter.createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "webhook_recovery_",
    });
    const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(namespace);
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...configuration.migrations],
    });
    await dataSource.initialize();
    try {
      await dataSource.runMigrations();
      await typeormAdapter.createTypeOrmTenancyRepositories(dataSource)
        .systemOrganizations.insert({
          organizationId: "organization-a",
          displayName: "Organization A",
          state: "ACTIVE",
        });
      const trusted = requireOrganizationContext({
        principal: { kind: "principal", principalId: "principal-a" },
        organizationId: "organization-a",
        locale: "en",
        timeZone: "UTC",
        permissions: [],
        requestId: "request-webhook-recovery",
      });
      const scope = createOrganizationOperationScope(trusted);
      const repository = typeormAdapter.createTypeOrmWebhookRepository(dataSource);
      await repository.create(scope, {
        subscriptionId: "subscription-a",
        endpointUrl: "https://hooks.example.test/original",
        eventTypes: ["booking.created"],
        currentSecret: {
          reference: "secret-reference-a",
          keyId: "key-a",
          version: 1,
        },
      });
      await typeormAdapter.createTypeOrmOutboxRepository(dataSource).append({
        schemaVersion: 1,
        eventId: "event-webhook-recovery",
        eventType: "booking.created",
        scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
        aggregate: { type: "booking", id: "booking-a" },
        payload: { bookingId: "booking-a" },
        jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
        attemptLimit: 3,
      });
      const requests: notifications.WebhookHttpRequest[] = [];
      const webhook = notifications.createWebhookHandler({
        subscriptions: repository,
        deliveries: repository,
        secrets: {
          async store() { throw new Error("not used"); },
          async resolve() { return `whsec_${"a".repeat(43)}`; },
          async remove() {},
        },
        networkPolicy: notifications.createWebhookNetworkPolicy({
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
        }),
        clock: () => new Date("2026-07-29T00:00:00.000Z"),
        http: {
          async post(request) {
            requests.push(request);
            if (requests.length === 1) {
              throw new notifications.WebhookDeliveryError(
                createWebhookFailureMetadata("WEBHOOK_TIMEOUT"),
              );
            }
            return {
              status: 204,
              contentType: null,
              bodyBytes: 0,
              durationMilliseconds: 3,
            };
          },
        },
      });
      const runner = createJobRunner({
        outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
        registry: createJobRegistry([createBookingDomainDeliveryHandler({
          effects: [createWebhookDeliveryEffect(webhook)],
        })]),
      });
      const input = {
        jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
        batchSize: 1,
        attemptLimit: 3,
        deadlineMilliseconds: 5_000,
        leaseDurationSeconds: 30,
        leaseOwner: "webhook-worker-1",
      } as const;
      await expect(runner.runOnce(input)).resolves.toMatchObject({
        claimed: 1,
        retried: 1,
        succeeded: 0,
      });
      await expect(dataSource.getRepository("ReserbaseWebhookDelivery")
        .findOneByOrFail({ eventId: "event-webhook-recovery" }))
        .resolves.toMatchObject({
          endpointUrl: "https://hooks.example.test/original",
          state: "PENDING",
          attemptCount: 1,
          failureCode: "WEBHOOK_TIMEOUT",
        });
      await repository.update(scope, {
        subscriptionId: "subscription-a",
        endpointUrl: "https://hooks.example.test/changed",
        eventTypes: ["booking.created"],
      });
      await dataSource.getRepository("ReserbaseOutboxRecord").update(
        { eventId: "event-webhook-recovery" },
        { availableAt: new Date("2000-01-01T00:00:00.000Z") },
      );
      await expect(runner.runOnce({
        ...input,
        leaseOwner: "webhook-worker-2",
      })).resolves.toMatchObject({ claimed: 1, succeeded: 1, retried: 0 });
      await expect(dataSource.getRepository("ReserbaseWebhookDelivery")
        .findOneByOrFail({ eventId: "event-webhook-recovery" }))
        .resolves.toMatchObject({
          endpointUrl: "https://hooks.example.test/original",
          state: "DELIVERED",
          attemptCount: 2,
          failureCode: null,
        });
      expect(requests).toHaveLength(2);
      expect(requests.map(({ url }) => url)).toEqual([
        "https://hooks.example.test/original",
        "https://hooks.example.test/original",
      ]);
      expect(requests.map(({ headers }) => headers["reserbase-webhook-id"]))
        .toEqual(["event-webhook-recovery", "event-webhook-recovery"]);
      expect(requests.map(({ headers }) => headers["reserbase-webhook-attempt"]))
        .toEqual(["1", "2"]);
    } finally {
      if (dataSource.isInitialized) await dataSource.destroy();
    }
  });

  test("enqueues a targeted test event and dead-letters a restricted target permanently", async () => {
    const append = vi.fn(async (input: Parameters<ReturnType<typeof createWebhookTestEnqueuer>["enqueue"]>[0]) => ({
      ...input,
      schemaVersion: 1,
      eventType: "webhook.test",
      scope: { kind: "ORGANIZATION" as const, organizationId: "organization-a" },
      aggregate: { type: "webhook-subscription", id: input.subscriptionId },
      payload: { subscriptionId: input.subscriptionId },
      jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
      attemptLimit: 2,
      occurredAt: "2026-07-29T00:00:00.000Z",
      availableAt: "2026-07-29T00:00:00.000Z",
      createdAt: "2026-07-29T00:00:00.000Z",
      state: "AVAILABLE" as const,
      attemptCount: 0,
      cycleAttemptCount: 0,
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
      completedAt: null,
    }));
    const enqueue = createWebhookTestEnqueuer({ outbox: { append } as never });
    const trusted = requireOrganizationContext({
      principal: { kind: "principal", principalId: "principal-a" },
      organizationId: "organization-a",
      locale: "en",
      timeZone: "UTC",
      permissions: [],
      requestId: "request-test-webhook",
    });
    await expect(enqueue.enqueue({
      context: trusted,
      eventId: "event-test-webhook",
      subscriptionId: "subscription-a",
    })).resolves.toEqual({
      eventId: "event-test-webhook",
      subscriptionId: "subscription-a",
    });
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      eventType: "webhook.test",
      payload: { subscriptionId: "subscription-a" },
      aggregate: { type: "webhook-subscription", id: "subscription-a" },
    }));
  });
});
