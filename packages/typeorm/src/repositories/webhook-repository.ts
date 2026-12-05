import {
  StableError,
  normalizeWebhookResponseContentType,
  requireCreatedOperationScope,
  requireCreatedWebhookFailureMetadata,
  requireIdentifier,
  type OrganizationOperationScope,
  type WebhookDelivery,
  type WebhookDeliveryIdentity,
  type WebhookDeliveryPrepareInput,
  type WebhookDeliveryStore,
  type WebhookResponseMetadata,
  type WebhookSecretReference,
  type WebhookSubscription,
  type WebhookSubscriptionManagementStore,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  webhookDeliveryEntityName,
  type WebhookDeliveryRow,
} from "../entities/webhook-delivery.js";
import {
  webhookSubscriptionEntityName,
  type WebhookSubscriptionRow,
} from "../entities/webhook-subscription.js";
import {
  outboxRecordEntityName,
  type OutboxRecordRow,
} from "../entities/outbox-record.js";
import { readDatabaseTime } from "./database-time.js";
import {
  requireActiveTransactionManager,
  runInTransaction,
  runSqliteImmediateTransaction,
} from "./transaction.js";

import {
  RETIRED_WEBHOOK_REFERENCE,
  retireWebhookSubscriptionSecrets,
  scheduleWebhookSecretRetirement,
} from "./webhook-secret-retirement.js";

const SUBSCRIPTION_PAGE_SIZE = 100;
const MAX_INSPECTION_DELIVERIES = 100;

function boundedIdentifier(value: unknown, label: string, maximum = 64) {
  const identifier = requireIdentifier(value);
  if (Array.from(identifier).length > maximum) {
    throw new TypeError(`${label} is invalid.`);
  }
  return identifier;
}

function boundedText(value: unknown, label: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximum
  ) throw new TypeError(`${label} is invalid.`);
  return value;
}

function positiveInteger(value: unknown, label: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value as number;
}

function nonnegativeInteger(value: unknown, label: string, maximum = Number.MAX_SAFE_INTEGER) {
  if (
    !Number.isSafeInteger(value)
    || (value as number) < 0
    || (value as number) > maximum
  ) throw new TypeError(`${label} is invalid.`);
  return value as number;
}

function timestamp(value: Date | string, label: string) {
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new TypeError(`${label} is invalid.`);
  }
  return parsed.toISOString();
}

function endpointUrl(value: unknown) {
  const accepted = boundedText(value, "Webhook endpoint URL", 2_048);
  let parsed: URL;
  try {
    parsed = new URL(accepted);
  } catch {
    throw new TypeError("Webhook endpoint URL is invalid.");
  }
  if (
    parsed.protocol !== "https:"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.hostname === ""
    || parsed.hash !== ""
  ) throw new TypeError("Webhook endpoint URL is invalid.");
  return parsed.href;
}

function eventTypes(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) {
    throw new TypeError("Webhook event selection is invalid.");
  }
  const accepted = value.map((entry) => {
    const eventType = boundedText(entry, "Webhook event type", 128);
    if (!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u.test(eventType)) {
      throw new TypeError("Webhook event type is invalid.");
    }
    return eventType;
  });
  if (new Set(accepted).size !== accepted.length) {
    throw new TypeError("Webhook event selection contains a duplicate.");
  }
  return Object.freeze([...accepted].sort());
}

function secretReference(value: WebhookSecretReference, label: string) {
  if (typeof value !== "object" || value === null) {
    throw new TypeError(`${label} is invalid.`);
  }
  if (value.reference === RETIRED_WEBHOOK_REFERENCE) {
    throw new TypeError("Webhook secret reference is invalid.");
  }
  return Object.freeze({
    reference: boundedText(value.reference, `${label} reference`, 512),
    keyId: boundedText(value.keyId, `${label} key identifier`, 128),
    version: positiveInteger(value.version, `${label} version`),
  });
}

function organizationId(scope: OrganizationOperationScope) {
  const accepted = requireCreatedOperationScope(scope);
  if (accepted.kind !== "ORGANIZATION") {
    throw new TypeError("Webhook repository requires an organization scope.");
  }
  return accepted.organizationId;
}

function subscriptionFromRow(row: WebhookSubscriptionRow): WebhookSubscription {
  const currentSecret = Object.freeze({
    reference: boundedText(
      row.currentSecretReference,
      "Stored webhook secret reference",
      512,
    ),
    keyId: boundedText(
      row.currentSecretKeyId,
      "Stored webhook secret key identifier",
      128,
    ),
    version: positiveInteger(
      Number(row.currentSecretVersion),
      "Stored webhook secret version",
    ),
  });
  const previousSecret = row.previousSecretReference === null
    ? null
    : Object.freeze({
        reference: boundedText(
          row.previousSecretReference,
          "Stored previous webhook secret reference",
          512,
        ),
        keyId: boundedText(
          row.previousSecretKeyId,
          "Stored previous webhook secret key identifier",
          128,
        ),
        version: positiveInteger(
          Number(row.previousSecretVersion),
          "Stored previous webhook secret version",
        ),
      });
  if (
    (previousSecret === null) !== (row.previousSecretValidUntil === null)
    || (previousSecret !== null && previousSecret.version >= currentSecret.version)
  ) throw new TypeError("Stored webhook secret overlap is invalid.");
  return Object.freeze({
    organizationId: boundedIdentifier(row.organizationId, "Stored organization identifier"),
    subscriptionId: boundedIdentifier(row.subscriptionId, "Stored subscription identifier"),
    endpointUrl: endpointUrl(row.endpointUrl),
    eventTypes: eventTypes(row.eventTypes),
    state: row.state,
    currentSecret,
    previousSecret,
    previousSecretValidUntil: row.previousSecretValidUntil === null
      ? null
      : timestamp(row.previousSecretValidUntil, "Stored webhook overlap time"),
    createdAt: timestamp(row.createdAt, "Stored webhook creation time"),
    updatedAt: timestamp(row.updatedAt, "Stored webhook update time"),
    disabledAt: row.disabledAt === null
      ? null
      : timestamp(row.disabledAt, "Stored webhook disable time"),
  });
}

function deliveryFromRow(row: WebhookDeliveryRow): WebhookDelivery {
  return Object.freeze({
    deliveryId: boundedText(row.deliveryId, "Stored webhook delivery identifier", 64),
    organizationId: boundedIdentifier(row.organizationId, "Stored organization identifier"),
    eventId: boundedIdentifier(row.eventId, "Stored event identifier"),
    subscriptionId: boundedIdentifier(row.subscriptionId, "Stored subscription identifier"),
    endpointUrl: endpointUrl(row.endpointUrl),
    eventType: boundedText(row.eventType, "Stored webhook event type", 128),
    eventCreatedAt: timestamp(row.eventCreatedAt, "Stored webhook event time"),
    state: row.state,
    attemptCount: nonnegativeInteger(Number(row.attemptCount), "Stored webhook attempt count"),
    responseStatus: row.responseStatus === null ? null : nonnegativeInteger(Number(row.responseStatus), "Stored webhook response status", 599),
    responseContentType: normalizeWebhookResponseContentType(row.responseContentType),
    responseBytes: row.responseBytes === null ? null : nonnegativeInteger(Number(row.responseBytes), "Stored webhook response bytes"),
    durationMilliseconds: row.durationMilliseconds === null ? null : nonnegativeInteger(Number(row.durationMilliseconds), "Stored webhook duration", 60_000),
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
    createdAt: timestamp(row.createdAt, "Stored webhook delivery creation time"),
    updatedAt: timestamp(row.updatedAt, "Stored webhook delivery update time"),
    deliveredAt: row.deliveredAt === null
      ? null
      : timestamp(row.deliveredAt, "Stored webhook delivery completion time"),
  });
}

function response(value: WebhookResponseMetadata) {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Webhook response metadata is invalid.");
  }
  const responseStatus = nonnegativeInteger(
    value.responseStatus,
    "Webhook response status",
    599,
  );
  if (responseStatus < 100) throw new TypeError("Webhook response status is invalid.");
  return Object.freeze({
    responseStatus,
    responseContentType: normalizeWebhookResponseContentType(value.responseContentType),
    responseBytes: nonnegativeInteger(value.responseBytes, "Webhook response bytes"),
    durationMilliseconds: nonnegativeInteger(
      value.durationMilliseconds,
      "Webhook duration",
      60_000,
    ),
  });
}

function prepareInput(input: WebhookDeliveryPrepareInput) {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("Webhook delivery input is invalid.");
  }
  const deliveryId = boundedText(input.deliveryId, "Webhook delivery identifier", 64);
  if (!/^[a-f0-9]{64}$/u.test(deliveryId)) {
    throw new TypeError("Webhook delivery identifier is invalid.");
  }
  return Object.freeze({
    deliveryId,
    organizationId: boundedIdentifier(input.organizationId, "Webhook organization identifier"),
    eventId: boundedIdentifier(input.eventId, "Webhook event identifier"),
    subscriptionId: boundedIdentifier(input.subscriptionId, "Webhook subscription identifier"),
    endpointUrl: endpointUrl(input.endpointUrl),
    eventType: boundedText(input.eventType, "Webhook event type", 128),
    eventCreatedAt: timestamp(input.eventCreatedAt, "Webhook event creation time"),
  });
}

function sameDelivery(row: WebhookDeliveryRow, input: ReturnType<typeof prepareInput>) {
  return row.deliveryId === input.deliveryId
    && row.organizationId === input.organizationId
    && row.eventId === input.eventId
    && row.subscriptionId === input.subscriptionId
    && row.endpointUrl === input.endpointUrl
    && row.eventType === input.eventType
    && timestamp(row.eventCreatedAt, "Stored webhook event time") === input.eventCreatedAt;
}

function deliveryIdentity(input: WebhookDeliveryIdentity) {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("Webhook delivery identity is invalid.");
  }
  return Object.freeze({
    deliveryId: boundedText(input.deliveryId, "Webhook delivery identifier", 64),
    organizationId: boundedIdentifier(input.organizationId, "Webhook organization identifier"),
    eventId: boundedIdentifier(input.eventId, "Webhook event identifier"),
    subscriptionId: boundedIdentifier(input.subscriptionId, "Webhook subscription identifier"),
  });
}

function writeTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
) {
  return dataSource.options.type === "better-sqlite3"
    ? runSqliteImmediateTransaction(dataSource, operation)
    : runInTransaction(dataSource, operation, "SERIALIZABLE");
}

function missingSubscription(): StableError {
  return new StableError(
    "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
    "The webhook subscription was not found.",
  );
}

async function requiredSubscription(
  manager: EntityManager,
  organization: string,
  subscriptionId: string,
  lockForAdmission = false,
) {
  const row = await manager.getRepository<WebhookSubscriptionRow>(
    webhookSubscriptionEntityName,
  ).findOne({
    where: { organizationId: organization, subscriptionId },
    ...(lockForAdmission && manager.connection.options.type !== "better-sqlite3"
      ? { lock: { mode: "pessimistic_read" as const } }
      : {}),
  });
  if (row === null) throw missingSubscription();
  return row;
}

async function requiredDelivery(
  manager: EntityManager,
  supplied: WebhookDeliveryIdentity,
) {
  const input = deliveryIdentity(supplied);
  const row = await manager.getRepository<WebhookDeliveryRow>(
    webhookDeliveryEntityName,
  ).findOneBy(input);
  if (row === null) {
    throw new StableError(
      "WEBHOOK_DELIVERY_NOT_FOUND",
      "The webhook delivery was not found.",
    );
  }
  return row;
}

async function beginDeliveryAttempt(
  manager: EntityManager,
  row: WebhookDeliveryRow,
  destination = row.endpointUrl,
) {
  if (row.state === "DELIVERED") return deliveryFromRow(row);
  const attemptCount = Number(row.attemptCount) + 1;
  if (!Number.isSafeInteger(attemptCount)) {
    throw new TypeError("Webhook attempt count is invalid.");
  }
  const repository = manager.getRepository<WebhookDeliveryRow>(webhookDeliveryEntityName);
  const destinationChanged = destination !== row.endpointUrl;
  await repository.update({ deliveryId: row.deliveryId }, {
    attemptCount,
    endpointUrl: destination,
    updatedAt: await readDatabaseTime(manager),
    ...(destinationChanged ? {
      responseStatus: null,
      responseContentType: null,
      responseBytes: null,
      durationMilliseconds: null,
      failureCode: null,
      failureMessage: null,
    } : {}),
  });
  return deliveryFromRow(await repository.findOneByOrFail({ deliveryId: row.deliveryId }));
}

export interface TypeOrmWebhookRepository
  extends WebhookSubscriptionManagementStore, WebhookDeliveryStore {
  findActiveForEventPage: NonNullable<WebhookSubscriptionManagementStore["findActiveForEventPage"]>;
  findUnattemptedForEventPage: NonNullable<WebhookSubscriptionManagementStore["findUnattemptedForEventPage"]>;
}

export function createTypeOrmWebhookRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): TypeOrmWebhookRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const boundManager = suppliedManager === undefined
    ? undefined
    : requireActiveTransactionManager(dataSource, suppliedManager);
  const readManager = () => boundManager === undefined
    ? dataSource.manager
    : requireActiveTransactionManager(dataSource, boundManager);
  const write = <T>(operation: (manager: EntityManager) => Promise<T>) => (
    boundManager === undefined
      ? writeTransaction(dataSource, operation)
      : operation(requireActiveTransactionManager(dataSource, boundManager))
  );
  async function findSelectionPage(
    input: Parameters<TypeOrmWebhookRepository["findActiveForEventPage"]>[0],
    eventId?: string,
  ) {
    const organizationId = boundedIdentifier(input.organizationId, "Webhook organization identifier");
    const eventType = boundedText(input.eventType, "Webhook event type", 128);
    const subscriptionId = input.subscriptionId === undefined
      ? undefined
      : boundedIdentifier(input.subscriptionId, "Webhook subscription identifier");
    const builder = readManager().getRepository<WebhookSubscriptionRow>(webhookSubscriptionEntityName)
      .createQueryBuilder("subscription")
      .where("subscription.organizationId = :organizationId AND subscription.state = :state", { organizationId, state: "ACTIVE" });
    if (eventId !== undefined) {
      builder.leftJoin(webhookDeliveryEntityName, "attempted",
        "attempted.organizationId = subscription.organizationId AND attempted.subscriptionId = subscription.subscriptionId AND attempted.eventId = :eventId AND attempted.attemptCount > 0",
        { eventId },
      ).andWhere("attempted.deliveryId IS NULL");
    }
    if (subscriptionId !== undefined) builder.andWhere("subscription.subscriptionId = :subscriptionId", { subscriptionId });
    if (input.afterSubscriptionId !== undefined) {
      const after = boundedIdentifier(input.afterSubscriptionId, "Webhook subscription cursor");
      builder.andWhere("subscription.subscriptionId > :after", { after });
    }
    if (eventType === "webhook.test") {
      if (subscriptionId === undefined) return Object.freeze({ items: Object.freeze([]), nextAfterSubscriptionId: null });
    } else {
      const match = dataSource.options.type === "postgres"
        ? "jsonb_exists(CAST(subscription.eventTypes AS jsonb), :eventType)"
        : dataSource.options.type === "mysql"
          ? "JSON_CONTAINS(subscription.eventTypes, JSON_QUOTE(:eventType)) = 1"
          : "EXISTS (SELECT 1 FROM json_each(subscription.eventTypes) AS event_type WHERE event_type.value = :eventType)";
      builder.andWhere(match, { eventType });
    }
    const rows = await builder.orderBy("subscription.subscriptionId", "ASC").take(SUBSCRIPTION_PAGE_SIZE + 1).getMany();
    const items = Object.freeze(rows.slice(0, SUBSCRIPTION_PAGE_SIZE).map(subscriptionFromRow));
    return Object.freeze({
      items,
      nextAfterSubscriptionId: rows.length > SUBSCRIPTION_PAGE_SIZE ? items.at(-1)!.subscriptionId : null,
    });
  }
  async function beginActiveAttempt(suppliedIdentity: WebhookDeliveryIdentity) {
    return write(async (manager) => {
      const row = await requiredDelivery(manager, suppliedIdentity);
      const subscription = subscriptionFromRow(await requiredSubscription(
        manager,
        row.organizationId,
        row.subscriptionId,
        true,
      ));
      if (subscription.state !== "ACTIVE" || (
        row.eventType !== "webhook.test" && !subscription.eventTypes.includes(row.eventType)
      )) return null;
      return Object.freeze({
        delivery: await beginDeliveryAttempt(manager, row, subscription.endpointUrl),
        subscription,
      });
    });
  }

  return Object.freeze<TypeOrmWebhookRepository>({
    async create(scope, input) {
      const organization = organizationId(scope);
      const subscriptionId = boundedIdentifier(
        input.subscriptionId,
        "Webhook subscription identifier",
      );
      const accepted = {
        organizationId: organization,
        subscriptionId,
        endpointUrl: endpointUrl(input.endpointUrl),
        eventTypes: eventTypes(input.eventTypes),
        currentSecret: secretReference(input.currentSecret, "Webhook secret"),
      };
      return write(async (manager) => {
        const repository = manager.getRepository<WebhookSubscriptionRow>(
          webhookSubscriptionEntityName,
        );
        if (await repository.findOneBy({ organizationId: organization, subscriptionId })) {
          throw new StableError(
            "WEBHOOK_SUBSCRIPTION_CONFLICT",
            "The webhook subscription identifier already exists.",
          );
        }
        const now = await readDatabaseTime(manager);
        await repository.insert({
          organizationId: accepted.organizationId,
          subscriptionId: accepted.subscriptionId,
          endpointUrl: accepted.endpointUrl,
          eventTypes: accepted.eventTypes,
          state: "ACTIVE",
          currentSecretReference: accepted.currentSecret.reference,
          currentSecretKeyId: accepted.currentSecret.keyId,
          currentSecretVersion: accepted.currentSecret.version,
          previousSecretReference: null,
          previousSecretKeyId: null,
          previousSecretVersion: null,
          previousSecretValidUntil: null,
          createdAt: now,
          updatedAt: now,
          disabledAt: null,
        });
        return subscriptionFromRow(await repository.findOneByOrFail({
          organizationId: organization,
          subscriptionId,
        }));
      });
    },

    async findById(scope, suppliedSubscriptionId) {
      const organization = organizationId(scope);
      const subscriptionId = boundedIdentifier(
        suppliedSubscriptionId,
        "Webhook subscription identifier",
      );
      const row = await readManager().getRepository<WebhookSubscriptionRow>(
        webhookSubscriptionEntityName,
      ).findOneBy({ organizationId: organization, subscriptionId });
      return row === null ? null : subscriptionFromRow(row);
    },

    async update(scope, input) {
      const organization = organizationId(scope);
      const subscriptionId = boundedIdentifier(
        input.subscriptionId,
        "Webhook subscription identifier",
      );
      const acceptedEndpoint = endpointUrl(input.endpointUrl);
      const acceptedEvents = eventTypes(input.eventTypes);
      return write(async (manager) => {
        const row = await requiredSubscription(manager, organization, subscriptionId);
        if (row.state !== "ACTIVE") throw missingSubscription();
        const now = await readDatabaseTime(manager);
        await manager.getRepository<WebhookSubscriptionRow>(
          webhookSubscriptionEntityName,
        ).update({ organizationId: organization, subscriptionId }, {
          endpointUrl: acceptedEndpoint,
          eventTypes: acceptedEvents,
          updatedAt: now,
        });
        return subscriptionFromRow(await requiredSubscription(
          manager,
          organization,
          subscriptionId,
        ));
      });
    },

    async disable(scope, suppliedSubscriptionId) {
      const organization = organizationId(scope);
      const subscriptionId = boundedIdentifier(
        suppliedSubscriptionId,
        "Webhook subscription identifier",
      );
      return write(async (manager) => {
        const row = await requiredSubscription(manager, organization, subscriptionId);
        if (row.state === "DISABLED") return subscriptionFromRow(row);
        const now = await readDatabaseTime(manager);
        await retireWebhookSubscriptionSecrets(manager, row, now, true);
        return subscriptionFromRow(await requiredSubscription(
          manager,
          organization,
          subscriptionId,
        ));
      });
    },

    async rotateSecret(scope, input) {
      const organization = organizationId(scope);
      const subscriptionId = boundedIdentifier(
        input.subscriptionId,
        "Webhook subscription identifier",
      );
      const acceptedSecret = secretReference(input.secret, "Webhook secret");
      const overlap = new Date(input.previousSecretValidUntil);
      if (Number.isNaN(overlap.getTime())) {
        throw new TypeError("Webhook overlap expiry is invalid.");
      }
      return write(async (manager) => {
        const row = await requiredSubscription(manager, organization, subscriptionId);
        if (
          row.state !== "ACTIVE"
          || acceptedSecret.version !== Number(row.currentSecretVersion) + 1
        ) {
          throw new StableError(
            "WEBHOOK_SECRET_ROTATION_CONFLICT",
            "The webhook signing secret version conflicts with current state.",
          );
        }
        const now = await readDatabaseTime(manager);
        if (overlap.getTime() <= now.getTime()) {
          throw new TypeError("Webhook overlap expiry must be in the future.");
        }
        if (row.previousSecretReference !== null && row.previousSecretKeyId !== null
          && row.previousSecretValidUntil !== null) {
          await scheduleWebhookSecretRetirement(manager, row, {
            reference: row.previousSecretReference,
            keyId: row.previousSecretKeyId,
          }, row.previousSecretValidUntil);
        }
        await manager.getRepository<WebhookSubscriptionRow>(
          webhookSubscriptionEntityName,
        ).update({ organizationId: organization, subscriptionId }, {
          currentSecretReference: acceptedSecret.reference,
          currentSecretKeyId: acceptedSecret.keyId,
          currentSecretVersion: acceptedSecret.version,
          previousSecretReference: row.currentSecretReference,
          previousSecretKeyId: row.currentSecretKeyId,
          previousSecretVersion: row.currentSecretVersion,
          previousSecretValidUntil: overlap,
          updatedAt: now,
        });
        return subscriptionFromRow(await requiredSubscription(
          manager,
          organization,
          subscriptionId,
        ));
      });
    },

    async findActiveForEvent(input) {
      const page = await findSelectionPage(input);
      if (page.nextAfterSubscriptionId !== null) {
        throw new StableError(
          "WEBHOOK_SUBSCRIPTION_LIMIT_EXCEEDED",
          "The webhook event matches too many subscriptions for a single selection.",
        );
      }
      return page.items;
    },

    findActiveForEventPage(input) { return findSelectionPage(input); },
    findUnattemptedForEventPage(input) {
      return findSelectionPage(input, boundedIdentifier(input.eventId, "Webhook event identifier"));
    },

    async inspect(scope, suppliedSubscriptionId) {
      const organization = organizationId(scope);
      const subscriptionId = boundedIdentifier(
        suppliedSubscriptionId,
        "Webhook subscription identifier",
      );
      await requiredSubscription(readManager(), organization, subscriptionId);
      const rows = await readManager().getRepository<WebhookDeliveryRow>(
        webhookDeliveryEntityName,
      ).find({
        where: { organizationId: organization, subscriptionId },
        order: { createdAt: "DESC", deliveryId: "DESC" },
        take: MAX_INSPECTION_DELIVERIES,
      });
      return Object.freeze(rows.map(deliveryFromRow));
    },

    async find(input) {
      const accepted = {
        organizationId: boundedIdentifier(input.organizationId, "Webhook organization identifier"),
        eventId: boundedIdentifier(input.eventId, "Webhook event identifier"),
        subscriptionId: boundedIdentifier(input.subscriptionId, "Webhook subscription identifier"),
      };
      const row = await readManager().getRepository<WebhookDeliveryRow>(
        webhookDeliveryEntityName,
      ).findOneBy(accepted);
      return row === null ? null : deliveryFromRow(row);
    },

    async prepare(suppliedInput) {
      const input = prepareInput(suppliedInput);
      return write(async (manager) => {
        const repository = manager.getRepository<WebhookDeliveryRow>(
          webhookDeliveryEntityName,
        );
        const existing = await repository.findOneBy({
          eventId: input.eventId,
          subscriptionId: input.subscriptionId,
        });
        if (existing !== null) {
          if (!sameDelivery(existing, input)) {
            throw new StableError(
              "WEBHOOK_DELIVERY_CONFLICT",
              "The webhook delivery conflicts with its prepared event snapshot.",
            );
          }
          return deliveryFromRow(existing);
        }
        const event = await manager.getRepository<OutboxRecordRow>(
          outboxRecordEntityName,
        ).findOneBy({ eventId: input.eventId });
        if (
          event === null
          || event.organizationId !== input.organizationId
          || event.scopeKind !== "ORGANIZATION"
          || event.eventType !== input.eventType
          || timestamp(event.occurredAt, "Stored outbox event time") !== input.eventCreatedAt
        ) {
          throw new StableError(
            "WEBHOOK_EVENT_SCOPE_MISMATCH",
            "The webhook delivery crossed its outbox event scope.",
          );
        }
        const subscribed = await requiredSubscription(
          manager,
          input.organizationId,
          input.subscriptionId,
        );
        let testTargetMatches = false;
        if (input.eventType === "webhook.test") {
          try {
            const payload = JSON.parse(event.payload) as unknown;
            testTargetMatches = typeof payload === "object"
              && payload !== null
              && !Array.isArray(payload)
              && (payload as { subscriptionId?: unknown }).subscriptionId
                === input.subscriptionId;
          } catch {
            testTargetMatches = false;
          }
        }
        if (
          subscribed.state !== "ACTIVE"
          || (
            !testTargetMatches
            && !eventTypes(subscribed.eventTypes).includes(input.eventType)
          )
        ) {
          throw new StableError(
            "WEBHOOK_SUBSCRIPTION_NOT_ACTIVE",
            "The webhook subscription is not active for the event.",
          );
        }
        const now = await readDatabaseTime(manager);
        await repository.insert({
          ...input,
          endpointUrl: endpointUrl(subscribed.endpointUrl),
          eventCreatedAt: new Date(input.eventCreatedAt),
          state: "PENDING",
          attemptCount: 0,
          responseStatus: null,
          responseContentType: null,
          responseBytes: null,
          durationMilliseconds: null,
          failureCode: null,
          failureMessage: null,
          createdAt: now,
          updatedAt: now,
          deliveredAt: null,
        });
        return deliveryFromRow(await repository.findOneByOrFail({
          deliveryId: input.deliveryId,
        }));
      });
    },

    async beginAttempt(suppliedIdentity) {
      const admitted = await beginActiveAttempt(suppliedIdentity);
      if (admitted === null) throw missingSubscription();
      return admitted.delivery;
    },

    beginActiveAttempt,

    async markDelivered(suppliedIdentity, suppliedResponse) {
      const acceptedResponse = response(suppliedResponse);
      return write(async (manager) => {
        const row = await requiredDelivery(manager, suppliedIdentity);
        if (row.state === "DELIVERED") return deliveryFromRow(row);
        if (Number(row.attemptCount) < 1) {
          throw new StableError(
            "WEBHOOK_ATTEMPT_NOT_STARTED",
            "The webhook delivery attempt has not started.",
          );
        }
        const now = await readDatabaseTime(manager);
        await manager.getRepository<WebhookDeliveryRow>(
          webhookDeliveryEntityName,
        ).update({ deliveryId: row.deliveryId }, {
          ...acceptedResponse,
          state: "DELIVERED",
          failureCode: null,
          failureMessage: null,
          deliveredAt: now,
          updatedAt: now,
        });
        return deliveryFromRow(await manager.getRepository<WebhookDeliveryRow>(
          webhookDeliveryEntityName,
        ).findOneByOrFail({ deliveryId: row.deliveryId }));
      });
    },

    async markFailed(suppliedIdentity, suppliedFailure, suppliedResponse) {
      const failure = requireCreatedWebhookFailureMetadata(suppliedFailure);
      const acceptedResponse = suppliedResponse === undefined
        ? null
        : response(suppliedResponse);
      return write(async (manager) => {
        const row = await requiredDelivery(manager, suppliedIdentity);
        if (row.state === "DELIVERED") return deliveryFromRow(row);
        if (Number(row.attemptCount) < 1) {
          throw new StableError(
            "WEBHOOK_ATTEMPT_NOT_STARTED",
            "The webhook delivery attempt has not started.",
          );
        }
        const now = await readDatabaseTime(manager);
        await manager.getRepository<WebhookDeliveryRow>(
          webhookDeliveryEntityName,
        ).update({ deliveryId: row.deliveryId }, {
          ...(acceptedResponse ?? {
            responseStatus: null,
            responseContentType: null,
            responseBytes: null,
            durationMilliseconds: null,
          }),
          failureCode: failure.code,
          failureMessage: failure.message,
          updatedAt: now,
        });
        return deliveryFromRow(await manager.getRepository<WebhookDeliveryRow>(
          webhookDeliveryEntityName,
        ).findOneByOrFail({ deliveryId: row.deliveryId }));
      });
    },
  });
}
