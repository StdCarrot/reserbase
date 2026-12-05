import { createHash } from "node:crypto";

import type { WebhookSecretStore } from "@reserbase/core";
import { LessThanOrEqual, type DataSource, type EntityManager } from "typeorm";

import { webhookSecretRetirementEntityName, type WebhookSecretRetirementRow } from "../entities/delivery-maintenance.js";
import { webhookSubscriptionEntityName, type WebhookSubscriptionRow } from "../entities/webhook-subscription.js";
import { readDatabaseTime } from "./database-time.js";
import { runInTransaction, runSqliteImmediateTransaction } from "./transaction.js";

export const RETIRED_WEBHOOK_REFERENCE = "reserbase:retired-webhook-key";
const RETIREMENT_CONCURRENCY = 8;
const SECRET_REMOVAL_TIMEOUT_MILLISECONDS = 5_000;
const RETIREMENT_RETRY_MILLISECONDS = 300_000;

const clearedPrevious = Object.freeze({
  previousSecretReference: null,
  previousSecretKeyId: null,
  previousSecretVersion: null,
  previousSecretValidUntil: null,
});

export async function scheduleWebhookSecretRetirement(
  manager: EntityManager,
  subscription: Pick<WebhookSubscriptionRow, "organizationId" | "subscriptionId">,
  input: Readonly<{ reference: string; keyId: string }>,
  availableAt: Date,
) {
  const retirementId = createHash("sha256").update(JSON.stringify([
    subscription.organizationId, subscription.subscriptionId, input.reference, input.keyId,
  ])).digest("hex");
  const repository = manager.getRepository<WebhookSecretRetirementRow>(webhookSecretRetirementEntityName);
  const current = await repository.findOneBy({ retirementId });
  if (current === null) {
    await repository.insert({
      retirementId,
      organizationId: subscription.organizationId,
      subscriptionId: subscription.subscriptionId,
      ...input,
      availableAt,
    });
  } else if (current.availableAt > availableAt) {
    await repository.update({ retirementId }, { availableAt });
  }
}

export async function retireWebhookSubscriptionSecrets(
  manager: EntityManager,
  row: WebhookSubscriptionRow,
  now: Date,
  disabled: boolean,
) {
  const repository = manager.getRepository<WebhookSubscriptionRow>(webhookSubscriptionEntityName);
  const identity = { organizationId: row.organizationId, subscriptionId: row.subscriptionId };
  if (row.previousSecretReference !== null && row.previousSecretKeyId !== null) {
    await scheduleWebhookSecretRetirement(manager, row, {
      reference: row.previousSecretReference, keyId: row.previousSecretKeyId,
    }, now);
  }
  if (disabled && row.currentSecretReference !== RETIRED_WEBHOOK_REFERENCE) {
    await scheduleWebhookSecretRetirement(manager, row, {
      reference: row.currentSecretReference, keyId: row.currentSecretKeyId,
    }, now);
  }
  await repository.update(identity, {
    ...clearedPrevious,
    ...(disabled ? {
      currentSecretReference: RETIRED_WEBHOOK_REFERENCE,
      currentSecretKeyId: RETIRED_WEBHOOK_REFERENCE,
      state: "DISABLED" as const,
      disabledAt: row.disabledAt ?? now,
      updatedAt: now,
    } : {}),
  });
}

async function removeWithDeadline(
  secrets: Pick<WebhookSecretStore, "remove">,
  candidate: WebhookSecretRetirementRow,
  cancellation?: AbortSignal,
) {
  const deadline = new AbortController();
  const signal = cancellation === undefined
    ? deadline.signal
    : AbortSignal.any([deadline.signal, cancellation]);
  signal.throwIfAborted();
  let rejectOnAbort: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = () => reject(new Error("Webhook signing reference retirement was interrupted."));
    signal.addEventListener("abort", rejectOnAbort, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), SECRET_REMOVAL_TIMEOUT_MILLISECONDS);
  try {
    await Promise.race([aborted, secrets.remove({
      organizationId: candidate.organizationId, keyId: candidate.keyId, reference: candidate.reference,
    }, { signal })]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", rejectOnAbort!);
  }
}

export function createTypeOrmWebhookSecretRetirementRepository(dataSource: DataSource) {
  if (!dataSource.isInitialized) throw new TypeError("The supplied DataSource must be initialized.");
  const transaction = <T>(operation: (manager: EntityManager) => Promise<T>) => (
    dataSource.options.type === "better-sqlite3"
      ? runSqliteImmediateTransaction(dataSource, operation)
      : runInTransaction(dataSource, operation, "SERIALIZABLE")
  );
  return Object.freeze({
    async run(input: Readonly<{
      batchSize: number;
      secrets: Pick<WebhookSecretStore, "remove">;
      signal?: AbortSignal;
    }>) {
      const { batchSize, secrets } = input;
      if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100
        || typeof secrets?.remove !== "function") {
        throw new TypeError("Webhook secret retirement input is invalid.");
      }
      input.signal?.throwIfAborted();
      const candidates = await transaction(async (manager) => {
        const now = await readDatabaseTime(manager);
        const subscriptions = manager.getRepository<WebhookSubscriptionRow>(webhookSubscriptionEntityName);
        const inactive = await subscriptions.createQueryBuilder("subscription")
          .where("(subscription.state = :disabled AND subscription.currentSecretReference <> :retired)", {
            disabled: "DISABLED", retired: RETIRED_WEBHOOK_REFERENCE,
          })
          .orWhere("subscription.previousSecretValidUntil <= :now", { now })
          .orderBy("subscription.updatedAt", "ASC")
          .addOrderBy("subscription.organizationId", "ASC")
          .addOrderBy("subscription.subscriptionId", "ASC")
          .take(batchSize)
          .getMany();
        for (const subscription of inactive) {
          await retireWebhookSubscriptionSecrets(manager, subscription, now, subscription.state === "DISABLED");
        }
        return manager.getRepository<WebhookSecretRetirementRow>(webhookSecretRetirementEntityName).find({
          where: { availableAt: LessThanOrEqual(now) },
          order: { availableAt: "ASC", retirementId: "ASC" },
          take: batchSize,
        });
      });
      const retire = async (candidate: WebhookSecretRetirementRow) => {
        const { retirementId, organizationId, keyId, reference } = candidate;
        const defer = () => transaction(async (manager) => {
          const now = await readDatabaseTime(manager);
          await manager.getRepository<WebhookSecretRetirementRow>(webhookSecretRetirementEntityName)
            .update({ retirementId, availableAt: candidate.availableAt }, {
              availableAt: new Date(now.getTime() + RETIREMENT_RETRY_MILLISECONDS),
            });
        });
        const inUse = await transaction(async (manager) => {
          const now = await readDatabaseTime(manager);
          return manager.getRepository<WebhookSubscriptionRow>(webhookSubscriptionEntityName)
            .createQueryBuilder("subscription")
            .where("subscription.organizationId = :organizationId AND subscription.state = :active", {
              organizationId, active: "ACTIVE",
            })
            .andWhere(
              "((subscription.currentSecretReference = :reference AND subscription.currentSecretKeyId = :keyId) OR "
              + "(subscription.previousSecretReference = :reference AND subscription.previousSecretKeyId = :keyId "
              + "AND subscription.previousSecretValidUntil > :now))",
              { reference, keyId, now },
            ).getExists();
        });
        if (inUse) {
          await defer();
          return false;
        }
        try {
          await removeWithDeadline(secrets, candidate, input.signal);
        } catch {
          if (input.signal?.aborted !== true) await defer();
          return false;
        }
        await transaction(async (manager) => {
          const subscriptions = manager.getRepository<WebhookSubscriptionRow>(webhookSubscriptionEntityName);
          await subscriptions.update({
            organizationId,
            subscriptionId: candidate.subscriptionId,
            previousSecretReference: reference,
            previousSecretKeyId: keyId,
            previousSecretValidUntil: LessThanOrEqual(await readDatabaseTime(manager)),
          }, clearedPrevious);
          await manager.getRepository<WebhookSecretRetirementRow>(webhookSecretRetirementEntityName)
            .delete({ retirementId });
        });
        return true;
      };
      let affected = 0;
      for (
        let index = 0;
        index < candidates.length && input.signal?.aborted !== true;
        index += RETIREMENT_CONCURRENCY
      ) {
        const settled = await Promise.all(candidates.slice(index, index + RETIREMENT_CONCURRENCY).map(retire));
        affected += settled.filter(Boolean).length;
      }
      return Object.freeze({ affected, hasMore: candidates.length === batchSize });
    },
  });
}
