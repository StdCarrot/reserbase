import type { OutboxDiagnosticsSnapshot } from "@reserbase/core";
import { In, type EntityManager } from "typeorm";

import { outboxRecordEntityName, type OutboxRecordRow } from "../entities/outbox-record.js";
import { paymentIntentEntityName, type PaymentIntentRow } from "../entities/payment-intent.js";
import { refundIntentEntityName, type RefundIntentRow } from "../entities/refund-intent.js";
import { readDatabaseTime } from "./database-time.js";

function ageMilliseconds(databaseTime: Date, oldest: Date | undefined) {
  return oldest === undefined
    ? 0
    : Math.max(0, databaseTime.getTime() - oldest.getTime());
}

async function oldestFinancialIntent(
  manager: EntityManager,
  entityName: string,
  state: PaymentIntentRow["state"] | RefundIntentRow["state"],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  return manager.getRepository<{ state: string; createdAt: Date }>(entityName)
    .findOne({ select: { createdAt: true }, where: { state }, order: { createdAt: "ASC" } });
}

export async function readDeliveryDiagnostics(
  manager: EntityManager,
  signal: AbortSignal,
): Promise<OutboxDiagnosticsSnapshot> {
  signal.throwIfAborted();
  const databaseTime = await readDatabaseTime(manager);
  const outbox = manager.getRepository<OutboxRecordRow>(outboxRecordEntityName);
  signal.throwIfAborted();
  const oldestPending = await outbox.findOne({
    select: { createdAt: true },
    where: { state: In(["AVAILABLE", "LEASED"]) },
    order: { createdAt: "ASC" },
  });
  signal.throwIfAborted();
  const deadLetterCount = await outbox.countBy({ state: "DEAD_LETTER" });
  const oldestPayment = await oldestFinancialIntent(manager, paymentIntentEntityName, "RECONCILING", signal);
  const oldestRefund = await oldestFinancialIntent(manager, refundIntentEntityName, "RECONCILING", signal);
  const paymentDispatch = await oldestFinancialIntent(manager, paymentIntentEntityName, "DISPATCH_PENDING", signal);
  const paymentCancellation = await oldestFinancialIntent(manager, paymentIntentEntityName, "CANCEL_PENDING", signal);
  const refundDispatch = await oldestFinancialIntent(manager, refundIntentEntityName, "DISPATCH_PENDING", signal);
  return Object.freeze({
    oldestPendingAgeMilliseconds: ageMilliseconds(databaseTime, oldestPending?.createdAt),
    deadLetterCount,
    // Retries can update the intent timestamp without resolving the original work.
    oldestReconciliationAgeMilliseconds: Math.max(
      ageMilliseconds(databaseTime, oldestPayment?.createdAt),
      ageMilliseconds(databaseTime, oldestRefund?.createdAt),
    ),
    oldestUnresolvedFinancialAgeMilliseconds: Object.freeze({
      paymentDispatch: ageMilliseconds(databaseTime, paymentDispatch?.createdAt),
      paymentCancellation: ageMilliseconds(databaseTime, paymentCancellation?.createdAt),
      refundDispatch: ageMilliseconds(databaseTime, refundDispatch?.createdAt),
    }),
  });
}
