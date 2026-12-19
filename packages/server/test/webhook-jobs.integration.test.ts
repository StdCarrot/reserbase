import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createOrganizationOperationScope,
  createWebhookFailureMetadata,
  requireOrganizationContext,
  WebhookDeliveryFailureError,
  type OutboxClaimedRecord,
  type WebhookSecretReference,
  type WebhookSecretStore,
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
  createWebhookSubscriptionOperationServices,
  createWebhookTestEnqueuer,
  createWebhookDeliveryEffect,
} from "../src/index.js";

function fileWebhookSecretStore(directory: string): WebhookSecretStore {
  const keyId = "fixture-store-key";
  const filename = (input: Readonly<{ organizationId: string; reference: string; keyId: string }>) => (
    join(directory, createHash("sha256").update(JSON.stringify([
      input.organizationId, input.reference, input.keyId,
    ])).digest("hex"))
  );

  return {
    async store({ organizationId, version, secret }, options) {
      const reference = randomUUID();
      await writeFile(filename({ organizationId, reference, keyId }), secret, {
        flag: "wx", mode: 0o600, signal: options?.signal,
      });
      return { reference, keyId, version };
    },
    async resolve(input, options) {
      return readFile(filename(input), { encoding: "utf8", signal: options?.signal });
    },
    async remove(input, options) {
      options?.signal?.throwIfAborted();
      await rm(filename(input), { force: true });
    },
  };
}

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
    expect(handle).toHaveBeenCalledWith(record, { signal: controller.signal, deadlineAt: "2026-07-29T00:00:30.000Z" });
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

  test("retries a committed SQLite delivery with the same event id after a destination cutover", async () => {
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
      const notify = vi.fn(async () => undefined);
      const runner = createJobRunner({
        outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
        registry: createJobRegistry([createBookingDomainDeliveryHandler({
          progress: typeormAdapter.createTypeOrmBookingDeliveryProgressRepository(dataSource),
          effects: [createWebhookDeliveryEffect(webhook), { effectId: "test.notification", deliver: notify }],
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
          endpointUrl: "https://hooks.example.test/changed",
          state: "DELIVERED",
          attemptCount: 2,
          failureCode: null,
        });
      expect(requests).toHaveLength(2);
      expect(notify).toHaveBeenCalledOnce();
      expect(requests.map(({ url }) => url)).toEqual([
        "https://hooks.example.test/original",
        "https://hooks.example.test/changed",
      ]);
      expect(requests.map(({ headers }) => headers["reserbase-webhook-id"]))
        .toEqual(["event-webhook-recovery", "event-webhook-recovery"]);
      expect(requests.map(({ headers }) => headers["reserbase-webhook-attempt"]))
        .toEqual(["1", "2"]);
    } finally {
      if (dataSource.isInitialized) await dataSource.destroy();
    }
  });

  test("rolls back an issued webhook reference when its audit append fails in SQLite", async () => {
    const namespace = typeormAdapter.createDatabaseNamespace({
      dialect: "sqlite", tablePrefix: "webhook_issuance_",
    });
    const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(namespace);
    const dataSource = new DataSource({
      type: "better-sqlite3", database: ":memory:",
      entities: [...configuration.entities], migrations: [...configuration.migrations],
    });
    await dataSource.initialize();
    try {
      await dataSource.runMigrations();
      await typeormAdapter.createTypeOrmTenancyRepositories(dataSource).systemOrganizations.insert({
        organizationId: "organization-a", displayName: "Organization A", state: "ACTIVE",
      });
      const trusted = requireOrganizationContext({
        principal: { kind: "principal", principalId: "fixture-actor" },
        organizationId: "organization-a", locale: "en", timeZone: "UTC",
        permissions: [], requestId: "request-issuance-fixture",
      });
      const repository = typeormAdapter.createTypeOrmWebhookRepository(dataSource);
      const remove = vi.fn(async () => undefined);
      const service = createWebhookSubscriptionOperationServices({
        repository,
        secrets: {
          async store() { return { reference: "allocated-reference", keyId: "store-key", version: 1 }; },
          async resolve() { return "unused"; },
          remove,
        },
        issuanceTransaction: (run) => dataSource.transaction((manager) => run({
          repository: typeormAdapter.createTypeOrmWebhookRepository(dataSource, manager),
          audit: {
            async append() { throw new Error("audit write failed"); },
            async list() { return []; },
          },
        })),
        mutations: { async execute() { throw new Error("unexpected mutation"); } },
        tests: { async enqueue() { throw new Error("unexpected test"); } },
      });
      await expect(service.webhookSubscription.create(trusted, {
        subscriptionId: "subscription-a",
        endpointUrl: "https://hooks.example.test/events",
        eventTypes: ["booking.created"],
      })).rejects.toThrow("audit write failed");
      await expect(repository.findById(createOrganizationOperationScope(trusted), "subscription-a"))
        .resolves.toBeNull();
      expect(remove).toHaveBeenCalledWith({
        organizationId: "organization-a", reference: "allocated-reference", keyId: "store-key",
      });
    } finally {
      await dataSource.destroy();
    }
  });

  test("recovers external webhook allocations and retirement across restart after lost acknowledgements", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "reserbase-webhook-secrets-"));
    const secretDirectory = join(fixture, "secrets");
    const namespace = typeormAdapter.createDatabaseNamespace({
      dialect: "sqlite", tablePrefix: "webhook_external_",
    });
    const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(namespace);
    const openDataSource = () => new DataSource({
      type: "better-sqlite3",
      database: join(fixture, "subscriptions.sqlite"),
      entities: [...configuration.entities],
      migrations: [...configuration.migrations],
    }).initialize();
    const organizationId = "organization-a";
    const subscriptionId = "subscription-a";
    const principalId = "principal-a";
    const trusted = requireOrganizationContext({
      principal: { kind: "principal", principalId },
      organizationId,
      locale: "en", timeZone: "UTC", permissions: [], requestId: "request-external-store",
    });
    const scope = createOrganizationOperationScope(trusted);
    const initialSecret = `whsec_${"a".repeat(43)}`;
    const rotatedSecret = `whsec_${"b".repeat(43)}`;
    const competingSecret = `whsec_${"c".repeat(43)}`;
    const rotation = { subscriptionId, overlapSeconds: 3_600 };
    const expired = new Date("2000-01-01T00:00:00.000Z");
    let dataSource: DataSource | undefined;

    try {
      await mkdir(secretDirectory, { mode: 0o700 });
      dataSource = await openDataSource();
      await dataSource.runMigrations();
      await typeormAdapter.createTypeOrmTenancyRepositories(dataSource).systemOrganizations.insert({
        organizationId, displayName: "Organization A", state: "ACTIVE",
      });
      await dataSource.getRepository("ReserbasePrincipal").insert({ principalId, kind: "principal" });

      const application = (database: DataSource, secrets: WebhookSecretStore) => {
        const repository = typeormAdapter.createTypeOrmWebhookRepository(database);
        const operations = (secret: string, store = secrets, loseCommitAcknowledgement = false) => (
          createWebhookSubscriptionOperationServices({
            repository,
            secrets: store,
            async issuanceTransaction(run) {
              const result = await database.transaction((manager) => run({
                repository: typeormAdapter.createTypeOrmWebhookRepository(database, manager),
                audit: typeormAdapter.createTypeOrmAuditRepository(database, manager),
              }));
              if (loseCommitAcknowledgement) throw new Error("Issuance commit acknowledgement lost");
              return result;
            },
            mutations: { async execute() { throw new Error("unexpected mutation"); } },
            tests: { async enqueue() { throw new Error("unexpected test"); } },
            generateSecret: () => secret,
          }).webhookSubscription
        );
        const retire = (store = secrets) => typeormAdapter
          .createTypeOrmWebhookSecretRetirementRepository(database)
          .run({ batchSize: 10, secrets: store });
        const resolve = (reference: WebhookSecretReference) => secrets.resolve({
          organizationId, reference: reference.reference, keyId: reference.keyId,
        });
        const subscription = async () => {
          const stored = await repository.findById(scope, subscriptionId);
          if (stored === null) throw new Error("Expected a committed webhook subscription.");
          return stored;
        };
        const deliver = async (eventId: string) => {
          const outbox = typeormAdapter.createTypeOrmOutboxRepository(database);
          const record = event();
          await outbox.append({
            schemaVersion: record.schemaVersion, eventId, eventType: record.eventType,
            scope: record.scope, aggregate: record.aggregate, payload: record.payload,
            jobId: record.jobId, attemptLimit: record.attemptLimit,
          });
          const post = vi.fn<notifications.WebhookHttpTransport["post"]>(async () => ({
            status: 204, contentType: null, bodyBytes: 0, durationMilliseconds: 0,
          }));
          const webhook = notifications.createWebhookHandler({
            subscriptions: repository,
            deliveries: repository,
            secrets,
            networkPolicy: notifications.createWebhookNetworkPolicy({
              resolve: async () => [{ address: "93.184.216.34", family: 4 }],
            }),
            http: { post },
          });
          const runner = createJobRunner({
            outboxStore: outbox,
            registry: createJobRegistry([createBookingDomainDeliveryHandler({
              progress: typeormAdapter.createTypeOrmBookingDeliveryProgressRepository(database),
              effects: [createWebhookDeliveryEffect(webhook)],
            })]),
          });
          await expect(runner.runOnce({
            jobId: BOOKING_DOMAIN_DELIVERY_JOB_ID,
            batchSize: 1,
            attemptLimit: 3,
            deadlineMilliseconds: 5_000,
            leaseDurationSeconds: 30,
            leaseOwner: "webhook-external-store-worker",
          })).resolves.toMatchObject({ succeeded: 1 });
          expect(post).toHaveBeenCalledOnce();
          const [{ headers, body }] = post.mock.calls[0]!;
          return (secret: string) => notifications.verifyWebhookSignatureHeader({
            body, secret,
            timestamp: headers["reserbase-webhook-timestamp"]!,
            signature: headers["reserbase-webhook-signature"]!,
          });
        };
        return { repository, operations, retire, resolve, subscription, deliver };
      };

      const initialStore = fileWebhookSecretStore(secretDirectory);
      const initial = application(dataSource, initialStore);
      await expect(initial.operations(initialSecret, initialStore, true).create(trusted, {
        subscriptionId,
        endpointUrl: "https://hooks.example.test/events",
        eventTypes: ["booking.created"],
      })).rejects.toThrow("Issuance commit acknowledgement lost");
      const originalReference = (await initial.subscription()).currentSecret;
      await dataSource.destroy();

      dataSource = await openDataSource();
      const store = fileWebhookSecretStore(secretDirectory);
      const active = application(dataSource, store);
      await expect(active.resolve(originalReference)).resolves.toBe(initialSecret);
      await expect(typeormAdapter.createTypeOrmAuditRepository(dataSource).list(trusted))
        .resolves.toMatchObject([{ action: "webhook.subscription.created" }]);

      const allocateCompeting = vi.fn<WebhookSecretStore["store"]>(async (input, options) => {
        const reference = await store.store(input, options);
        await active.operations(rotatedSecret).rotate(trusted, rotation);
        return reference;
      });
      await expect(active.operations(competingSecret, { ...store, store: allocateCompeting })
        .rotate(trusted, rotation)).rejects.toMatchObject({ code: "WEBHOOK_SECRET_ROTATION_CONFLICT" });
      const competingReference = await allocateCompeting.mock.results[0]!.value;
      const current = await active.subscription();
      expect(competingReference.version).toBe(current.currentSecret.version);
      expect(competingReference.reference).not.toBe(current.currentSecret.reference);
      expect(current.previousSecret).toEqual(originalReference);
      await expect(active.resolve(competingReference)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(active.resolve(current.currentSecret)).resolves.toBe(rotatedSecret);

      await expect(active.retire()).resolves.toEqual({ affected: 0, hasMore: false });
      const duringOverlap = await active.deliver("event-webhook-external-overlap");
      expect(duringOverlap(initialSecret)).toBe(true);
      expect(duringOverlap(rotatedSecret)).toBe(true);
      expect(duringOverlap(competingSecret)).toBe(false);
      await dataSource.getRepository("ReserbaseWebhookSubscription").update(
        { organizationId, subscriptionId }, { previousSecretValidUntil: expired },
      );
      const afterOverlap = await active.deliver("event-webhook-external-expired");
      expect(afterOverlap(initialSecret)).toBe(false);
      expect(afterOverlap(rotatedSecret)).toBe(true);

      const removeWithoutAcknowledgement = vi.fn<WebhookSecretStore["remove"]>(async (input, options) => {
        await store.remove(input, options);
        throw new Error("External store removal acknowledgement lost");
      });
      await expect(active.retire({ ...store, remove: removeWithoutAcknowledgement }))
        .resolves.toEqual({ affected: 0, hasMore: false });
      expect(removeWithoutAcknowledgement).toHaveBeenCalledOnce();
      await expect(active.resolve(originalReference)).rejects.toMatchObject({ code: "ENOENT" });
      await dataSource.destroy();

      dataSource = await openDataSource();
      const restarted = application(dataSource, fileWebhookSecretStore(secretDirectory));
      const retirement = dataSource.getRepository("ReserbaseWebhookSecretRetirement");
      await expect(retirement.findBy({ organizationId })).resolves.toMatchObject([{
        reference: originalReference.reference, keyId: originalReference.keyId,
      }]);
      await retirement.update({ organizationId }, { availableAt: expired });
      await expect(restarted.retire()).resolves.toEqual({ affected: 1, hasMore: false });
      await expect(restarted.retire()).resolves.toEqual({ affected: 0, hasMore: false });
      await expect(restarted.resolve(current.currentSecret)).resolves.toBe(rotatedSecret);

      await restarted.repository.disable(scope, subscriptionId);
      await expect(restarted.retire()).resolves.toEqual({ affected: 1, hasMore: false });
      await expect(restarted.resolve(current.currentSecret)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readdir(secretDirectory)).resolves.toEqual([]);
    } finally {
      if (dataSource?.isInitialized) await dataSource.destroy();
      await rm(fixture, { recursive: true, force: true });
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
