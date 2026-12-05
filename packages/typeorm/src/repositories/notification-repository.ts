import {
  StableError,
  createNotificationSafeFailureMetadata,
  EMPTY_NOTIFICATION_SNAPSHOT,
  createPublicCursorQuery,
  createPublicPage,
  requireCreatedNotificationSafeFailureMetadata,
  requireNotificationTemplate,
  type NotificationDelivery,
  type NotificationDeliveryIdentity,
  type NotificationDeliveryPlanInput,
  type NotificationDeliveryStore,
  type NotificationSafeFailureMetadata,
  type NotificationTemplate,
  type NotificationTemplateAdministrationStore,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  notificationDeliveryEntityName,
  type NotificationDeliveryRow,
} from "../entities/notification-delivery.js";
import {
  notificationTemplateEntityName,
  type NotificationTemplateRow,
} from "../entities/notification-template.js";
import {
  outboxRecordEntityName,
  type OutboxRecordRow,
} from "../entities/outbox-record.js";
import { readDatabaseTime } from "./database-time.js";
import { requireActiveTransactionManager, runInTransaction, runSqliteImmediateTransaction } from "./transaction.js";

const MAX_DELIVERIES_PER_PLAN = 100;

function boundedText(value: unknown, label: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Buffer.byteLength(value, "utf8") > maximum
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function boundedIdentifier(value: unknown, label: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximum
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function safePositiveInteger(value: unknown, label: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value as number;
}

function boundedLocale(value: unknown, label: string) {
  const accepted = boundedText(value, label, 35);
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u.test(accepted)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return accepted.toLowerCase();
}

function timestamp(value: Date | string, label: string) {
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new TypeError(`Stored ${label} is invalid.`);
  }
  return parsed.toISOString();
}

function templateFromRow(row: NotificationTemplateRow): NotificationTemplate {
  return requireNotificationTemplate({
    organizationId: row.organizationId,
    templateId: row.templateId,
    eventType: row.eventType,
    locale: row.locale,
    revision: Number(row.revision),
    lifecycleState: row.lifecycleState,
    subject: row.subject,
    text: row.text,
    html: row.html,
  });
}

function deliveryFromRow(row: NotificationDeliveryRow): NotificationDelivery {
  return Object.freeze({
    deliveryId: row.deliveryId,
    organizationId: row.organizationId,
    eventId: row.eventId,
    channel: row.channel,
    stableRecipientId: row.stableRecipientId,
    address: row.address,
    locale: row.locale,
    templateId: row.templateId,
    templateEventType: row.templateEventType,
    templateLocale: row.templateLocale,
    templateRevision: Number(row.templateRevision),
    rendered: Object.freeze({
      subject: row.subject,
      text: row.text,
      html: row.html,
    }),
    messageId: row.messageId,
    state: row.state,
    attemptCount: Number(row.attemptCount),
    deliveredAt: row.deliveredAt === null
      ? null
      : timestamp(row.deliveredAt, "notification delivery time"),
    ...(row.redactedAt === null ? {} : { redactedAt: timestamp(row.redactedAt, "notification redaction time") }),
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
    createdAt: timestamp(row.createdAt, "notification creation time"),
    updatedAt: timestamp(row.updatedAt, "notification update time"),
  });
}

function rendered(value: unknown) {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Notification rendered snapshot is invalid.");
  }
  const supplied = value as { subject?: unknown; text?: unknown; html?: unknown };
  const subject = boundedText(supplied.subject, "Notification subject", 255);
  if (/\r|\n/u.test(subject)) {
    throw new TypeError("Notification subject contains a header separator.");
  }
  const text = boundedText(supplied.text, "Notification text", 16_384);
  const html = supplied.html === null
    ? null
    : boundedText(supplied.html, "Notification HTML", 32_768);
  return Object.freeze({ subject, text, html });
}

function deliveryInput(
  input: NotificationDeliveryPlanInput["deliveries"][number],
  organizationId: string,
  eventId: string,
) {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("Notification delivery plan entry is invalid.");
  }
  const deliveryId = boundedText(input.deliveryId, "Notification delivery identifier", 64);
  if (!/^[a-f0-9]{64}$/u.test(deliveryId)) {
    throw new TypeError("Notification delivery identifier is invalid.");
  }
  if (input.organizationId !== organizationId || input.eventId !== eventId) {
    throw new TypeError("Notification delivery plan crossed its event organization.");
  }
  if (input.channel !== "SMTP") {
    throw new TypeError("Notification delivery channel is invalid.");
  }
  const address = boundedText(input.address, "Notification address", 320);
  if (
    /\r|\n/u.test(address)
    || !/^[\x21-\x7e]+$/u.test(address)
    || !/^[^\s<>@]+@[^\s<>@]+$/u.test(address)
  ) {
    throw new TypeError("Notification address is invalid.");
  }
  const messageId = boundedText(input.messageId, "Notification Message-ID", 128);
  if (messageId !== `<${deliveryId}@delivery.reserbase.invalid>`) {
    throw new TypeError("Notification Message-ID is invalid.");
  }
  const locale = boundedLocale(input.locale, "Notification locale");
  const templateLocale = boundedLocale(
    input.templateLocale,
    "Notification template locale",
  );
  if (locale !== templateLocale) {
    throw new TypeError("Notification delivery locale conflicts with template provenance.");
  }
  return Object.freeze({
    deliveryId,
    organizationId,
    eventId,
    channel: input.channel,
    stableRecipientId: boundedIdentifier(
      input.stableRecipientId,
      "Notification stable recipient identifier",
      128,
    ),
    address,
    locale,
    templateId: boundedText(input.templateId, "Notification template identifier", 64),
    templateEventType: boundedText(
      input.templateEventType,
      "Notification template event type",
      128,
    ),
    templateLocale,
    templateRevision: safePositiveInteger(
      input.templateRevision,
      "Notification template revision",
    ),
    rendered: input.renderFailure === true ? EMPTY_NOTIFICATION_SNAPSHOT : rendered(input.rendered),
    renderFailure: input.renderFailure === true,
    messageId,
  });
}

function sameDelivery(
  row: NotificationDeliveryRow,
  input: ReturnType<typeof deliveryInput>,
) {
  return row.deliveryId === input.deliveryId
    && row.organizationId === input.organizationId
    && row.eventId === input.eventId
    && row.channel === input.channel
    && row.stableRecipientId === input.stableRecipientId
    && row.address === input.address
    && row.locale === input.locale
    && row.templateId === input.templateId
    && row.templateEventType === input.templateEventType
    && row.templateLocale === input.templateLocale
    && Number(row.templateRevision) === input.templateRevision
    && (row.failureCode === "SMTP_TEMPLATE_INVALID") === input.renderFailure
    && row.subject === input.rendered.subject
    && row.text === input.rendered.text
    && row.html === input.rendered.html
    && row.messageId === input.messageId;
}

function identity(input: NotificationDeliveryIdentity) {
  if (typeof input !== "object" || input === null) {
    throw new TypeError("Notification delivery identity is invalid.");
  }
  return Object.freeze({
    organizationId: boundedIdentifier(
      input.organizationId,
      "Notification organization identifier",
      64,
    ),
    eventId: boundedIdentifier(input.eventId, "Notification event identifier", 64),
    deliveryId: boundedText(
      input.deliveryId,
      "Notification delivery identifier",
      64,
    ),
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

async function deliveryRow(
  manager: EntityManager,
  suppliedIdentity: NotificationDeliveryIdentity,
) {
  const accepted = identity(suppliedIdentity);
  const row = await manager.getRepository<NotificationDeliveryRow>(
    notificationDeliveryEntityName,
  ).findOneBy(accepted);
  if (row === null) {
    throw new StableError(
      "NOTIFICATION_DELIVERY_NOT_FOUND",
      "The notification delivery does not exist in the requested event scope.",
    );
  }
  return row;
}

export interface TypeOrmNotificationRepository
  extends NotificationTemplateAdministrationStore, NotificationDeliveryStore {}

function templateCursor(value: string | null) {
  if (value === null) return null;
  const decoded = Buffer.from(value, "base64url").toString("utf8");
  if (Buffer.from(decoded, "utf8").toString("base64url") !== value) {
    throw new TypeError("Notification template cursor is invalid.");
  }
  return boundedIdentifier(
    decoded,
    "Notification template cursor identifier",
    64,
  );
}

function nextTemplateCursor(
  rows: readonly NotificationTemplateRow[],
  limit: number,
) {
  return rows.length > limit
    ? Buffer.from(rows[limit - 1]!.templateId, "utf8").toString("base64url")
    : null;
}

export function createTypeOrmNotificationRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): TypeOrmNotificationRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }

  const readManager = suppliedManager === undefined
    ? dataSource.manager
    : requireActiveTransactionManager(dataSource, suppliedManager);
  const write = <T>(operation: (manager: EntityManager) => Promise<T>) => (
    suppliedManager === undefined
      ? writeTransaction(dataSource, operation)
      : operation(requireActiveTransactionManager(dataSource, suppliedManager))
  );

  return Object.freeze<TypeOrmNotificationRepository>({
    async list(organizationId, suppliedQuery) {
      const acceptedOrganizationId = boundedIdentifier(
        organizationId,
        "Notification organization identifier",
        64,
      );
      const query = createPublicCursorQuery(suppliedQuery);
      const cursor = templateCursor(query.cursor);
      const builder = readManager.getRepository<NotificationTemplateRow>(
        notificationTemplateEntityName,
      ).createQueryBuilder("template")
        .where("template.organizationId = :organizationId", {
          organizationId: acceptedOrganizationId,
        })
        .orderBy("template.templateId", "ASC")
        .take(query.limit + 1);
      if (cursor !== null) {
        builder.andWhere("template.templateId > :cursor", { cursor });
      }
      const rows = await builder.getMany();
      return createPublicPage({
        items: rows.slice(0, query.limit).map(templateFromRow),
        nextCursor: nextTemplateCursor(rows, query.limit),
      });
    },

    async findById(organizationId, templateId) {
      const row = await readManager.getRepository<NotificationTemplateRow>(
        notificationTemplateEntityName,
      ).findOneBy({
        organizationId: boundedIdentifier(
          organizationId,
          "Notification organization identifier",
          64,
        ),
        templateId: boundedIdentifier(
          templateId,
          "Notification template identifier",
          64,
        ),
      });
      return row === null ? null : templateFromRow(row);
    },

    async putTemplate(suppliedTemplate) {
      const template = requireNotificationTemplate(suppliedTemplate);
      return write(async (manager) => {
        const repository = manager.getRepository<NotificationTemplateRow>(
          notificationTemplateEntityName,
        );
        const existing = await repository.findOneBy({
          organizationId: template.organizationId,
          templateId: template.templateId,
        });
        const occupiedLocale = await repository.findOneBy({
          organizationId: template.organizationId,
          eventType: template.eventType,
          locale: template.locale,
        });
        if (occupiedLocale !== null && occupiedLocale.templateId !== template.templateId) {
          throw new StableError(
            "NOTIFICATION_TEMPLATE_CONFLICT",
            "The notification event and locale already use a different template.",
          );
        }
        if (existing !== null) {
          const same = existing.eventType === template.eventType
            && existing.locale === template.locale
            && Number(existing.revision) === template.revision
            && existing.lifecycleState === template.lifecycleState
            && existing.subject === template.subject
            && existing.text === template.text
            && existing.html === template.html;
          if (same) return templateFromRow(existing);
          if (
            existing.eventType !== template.eventType
            || existing.locale !== template.locale
            || template.revision <= Number(existing.revision)
          ) {
            throw new StableError(
              "NOTIFICATION_TEMPLATE_CONFLICT",
              "The notification template revision conflicts with stored provenance.",
            );
          }
          const now = await readDatabaseTime(manager);
          await repository.update({
            organizationId: template.organizationId,
            templateId: template.templateId,
          }, {
            revision: template.revision,
            lifecycleState: template.lifecycleState,
            subject: template.subject,
            text: template.text,
            html: template.html,
            updatedAt: now,
          });
          return templateFromRow(await repository.findOneByOrFail({
            organizationId: template.organizationId,
            templateId: template.templateId,
          }));
        }
        const now = await readDatabaseTime(manager);
        await repository.insert({ ...template, createdAt: now, updatedAt: now });
        return templateFromRow(await repository.findOneByOrFail({
          organizationId: template.organizationId,
          templateId: template.templateId,
        }));
      });
    },

    async disableTemplate(input) {
      const organizationId = boundedIdentifier(
        input.organizationId,
        "Notification organization identifier",
        64,
      );
      const templateId = boundedIdentifier(
        input.templateId,
        "Notification template identifier",
        64,
      );
      return write(async (manager) => {
        const repository = manager.getRepository<NotificationTemplateRow>(
          notificationTemplateEntityName,
        );
        const existing = await repository.findOneBy({
          organizationId,
          templateId,
        });
        if (existing === null) return null;
        if (existing.lifecycleState === "INACTIVE") {
          return templateFromRow(existing);
        }
        const now = await readDatabaseTime(manager);
        await repository.update({ organizationId, templateId }, {
          revision: Number(existing.revision) + 1,
          lifecycleState: "INACTIVE",
          updatedAt: now,
        });
        return templateFromRow(await repository.findOneByOrFail({
          organizationId,
          templateId,
        }));
      });
    },

    async findActive(input) {
      const organizationId = boundedIdentifier(
        input.organizationId,
        "Notification organization identifier",
        64,
      );
      const eventType = boundedText(input.eventType, "Notification event type", 128);
      const locale = boundedLocale(input.locale, "Notification locale");
      const row = await readManager.getRepository<NotificationTemplateRow>(
        notificationTemplateEntityName,
      ).findOneBy({
        organizationId,
        eventType,
        locale,
        lifecycleState: "ACTIVE",
      });
      return row === null ? null : templateFromRow(row);
    },

    async findPreparedPlan(input) {
      if (typeof input !== "object" || input === null) {
        throw new TypeError("Notification delivery plan identity is invalid.");
      }
      const organizationId = boundedIdentifier(
        input.organizationId,
        "Notification organization identifier",
        64,
      );
      const eventId = boundedIdentifier(
        input.eventId,
        "Notification event identifier",
        64,
      );
      const event = await readManager.getRepository<OutboxRecordRow>(
        outboxRecordEntityName,
      ).findOneBy({ eventId });
      if (
        event === null
        || event.scopeKind !== "ORGANIZATION"
        || event.organizationId !== organizationId
        || event.jobId !== "delivery.booking-domain-event"
      ) {
        throw new StableError(
          "NOTIFICATION_EVENT_SCOPE_MISMATCH",
          "The notification event does not belong to the requested organization.",
        );
      }
      const rows = await readManager.getRepository<NotificationDeliveryRow>(
        notificationDeliveryEntityName,
      ).find({
        where: { eventId, channel: "SMTP" },
        order: { stableRecipientId: "ASC" },
      });
      if (rows.length === 0) return null;
      if (rows.some((row) => (
        row.organizationId !== organizationId
        || row.templateEventType !== event.eventType
      ))) {
        throw new StableError(
          "NOTIFICATION_DELIVERY_PLAN_CONFLICT",
          "The prepared notification plan conflicts with its event provenance.",
        );
      }
      return Object.freeze(rows.map(deliveryFromRow));
    },

    async preparePlan(suppliedInput) {
      if (
        typeof suppliedInput !== "object"
        || suppliedInput === null
        || !Array.isArray(suppliedInput.deliveries)
        || suppliedInput.deliveries.length > MAX_DELIVERIES_PER_PLAN
      ) {
        throw new TypeError("Notification delivery plan is invalid.");
      }
      const organizationId = boundedIdentifier(
        suppliedInput.organizationId,
        "Notification organization identifier",
        64,
      );
      const eventId = boundedIdentifier(
        suppliedInput.eventId,
        "Notification event identifier",
        64,
      );
      const deliveries = suppliedInput.deliveries.map((entry) => (
        deliveryInput(entry, organizationId, eventId)
      ));
      const identities = new Set<string>();
      const recipients = new Set<string>();
      for (const entry of deliveries) {
        if (identities.has(entry.deliveryId) || recipients.has(entry.stableRecipientId)) {
          throw new TypeError("Notification delivery plan contains a duplicate recipient.");
        }
        identities.add(entry.deliveryId);
        recipients.add(entry.stableRecipientId);
      }

      return write(async (manager) => {
        const event = await manager.getRepository<OutboxRecordRow>(
          outboxRecordEntityName,
        ).findOneBy({ eventId });
        if (
          event === null
          || event.scopeKind !== "ORGANIZATION"
          || event.organizationId !== organizationId
          || event.jobId !== "delivery.booking-domain-event"
        ) {
          throw new StableError(
            "NOTIFICATION_EVENT_SCOPE_MISMATCH",
            "The notification event does not belong to the requested organization.",
          );
        }
        if (deliveries.some((entry) => entry.templateEventType !== event.eventType)) {
          throw new StableError(
            "NOTIFICATION_TEMPLATE_EVENT_MISMATCH",
            "The notification template provenance does not match the outbox event.",
          );
        }
        const repository = manager.getRepository<NotificationDeliveryRow>(
          notificationDeliveryEntityName,
        );
        const existingPlan = await repository.findBy({ eventId, channel: "SMTP" });
        if (
          existingPlan.length > 0
          && (existingPlan.length !== deliveries.length
            || existingPlan.some((row) => !identities.has(row.deliveryId)))
        ) {
          throw new StableError(
            "NOTIFICATION_DELIVERY_PLAN_CONFLICT",
            "The notification delivery plan conflicts with its prepared recipient set.",
          );
        }
        const now = await readDatabaseTime(manager);
        const rows: NotificationDeliveryRow[] = [];
        for (const entry of deliveries) {
          const existing = existingPlan.find((row) => (
            row.deliveryId === entry.deliveryId
            || row.stableRecipientId === entry.stableRecipientId
          ));
          if (existing !== undefined) {
            if (!sameDelivery(existing, entry)) {
              throw new StableError(
                "NOTIFICATION_DELIVERY_PLAN_CONFLICT",
                "The notification delivery plan conflicts with its frozen snapshot.",
              );
            }
            rows.push(existing);
            continue;
          }
          const failure = entry.renderFailure
            ? createNotificationSafeFailureMetadata("SMTP_TEMPLATE_INVALID")
            : null;
          const row: NotificationDeliveryRow = {
            deliveryId: entry.deliveryId,
            organizationId,
            eventId,
            channel: entry.channel,
            stableRecipientId: entry.stableRecipientId,
            address: entry.address,
            locale: entry.locale,
            templateId: entry.templateId,
            templateEventType: entry.templateEventType,
            templateLocale: entry.templateLocale,
            templateRevision: entry.templateRevision,
            subject: entry.rendered.subject,
            text: entry.rendered.text,
            html: entry.rendered.html,
            messageId: entry.messageId,
            state: "PENDING",
            attemptCount: 0,
            failureCode: failure?.code ?? null,
            failureMessage: failure?.message ?? null,
            createdAt: now,
            updatedAt: now,
            deliveredAt: null,
            redactedAt: null,
          };
          await repository.insert(row);
          rows.push(row);
        }
        return Object.freeze(rows.map(deliveryFromRow));
      });
    },

    async beginAttempt(suppliedIdentity) {
      return write(async (manager) => {
        const row = await deliveryRow(manager, suppliedIdentity);
        if (row.state === "DELIVERED" || row.redactedAt !== null || row.failureCode === "SMTP_TEMPLATE_INVALID") {
          return deliveryFromRow(row);
        }
        if (Number(row.attemptCount) >= Number.MAX_SAFE_INTEGER) {
          throw new StableError(
            "NOTIFICATION_ATTEMPT_LIMIT_REACHED",
            "The notification delivery attempt counter is exhausted.",
          );
        }
        const now = await readDatabaseTime(manager);
        const updated = {
          ...row,
          attemptCount: Number(row.attemptCount) + 1,
          failureCode: null,
          failureMessage: null,
          updatedAt: now,
        };
        await manager.getRepository<NotificationDeliveryRow>(
          notificationDeliveryEntityName,
        ).update({ deliveryId: row.deliveryId }, {
          attemptCount: updated.attemptCount,
          failureCode: null,
          failureMessage: null,
          updatedAt: now,
        });
        return deliveryFromRow(updated);
      });
    },

    async markDelivered(suppliedIdentity) {
      return write(async (manager) => {
        const row = await deliveryRow(manager, suppliedIdentity);
        if (row.state === "DELIVERED" || row.redactedAt !== null) return deliveryFromRow(row);
        if (Number(row.attemptCount) < 1) {
          throw new StableError(
            "NOTIFICATION_ATTEMPT_NOT_STARTED",
            "The notification delivery attempt has not started.",
          );
        }
        const now = await readDatabaseTime(manager);
        const updated: NotificationDeliveryRow = {
          ...row,
          state: "DELIVERED",
          deliveredAt: now,
          failureCode: null,
          failureMessage: null,
          updatedAt: now,
        };
        await manager.getRepository<NotificationDeliveryRow>(
          notificationDeliveryEntityName,
        ).update({ deliveryId: row.deliveryId }, {
          state: "DELIVERED",
          deliveredAt: now,
          failureCode: null,
          failureMessage: null,
          updatedAt: now,
        });
        return deliveryFromRow(updated);
      });
    },

    async markFailed(suppliedIdentity, suppliedFailure) {
      const failure: NotificationSafeFailureMetadata =
        requireCreatedNotificationSafeFailureMetadata(suppliedFailure);
      return write(async (manager) => {
        const row = await deliveryRow(manager, suppliedIdentity);
        if (row.state === "DELIVERED" || row.redactedAt !== null) return deliveryFromRow(row);
        if (Number(row.attemptCount) < 1) {
          throw new StableError(
            "NOTIFICATION_ATTEMPT_NOT_STARTED",
            "The notification delivery attempt has not started.",
          );
        }
        const now = await readDatabaseTime(manager);
        const updated: NotificationDeliveryRow = {
          ...row,
          failureCode: failure.code,
          failureMessage: failure.message,
          updatedAt: now,
        };
        await manager.getRepository<NotificationDeliveryRow>(
          notificationDeliveryEntityName,
        ).update({ deliveryId: row.deliveryId }, {
          failureCode: failure.code,
          failureMessage: failure.message,
          updatedAt: now,
        });
        return deliveryFromRow(updated);
      });
    },
  });
}
