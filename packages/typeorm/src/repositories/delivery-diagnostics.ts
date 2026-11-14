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
  signal.throwIfAborted();
  const oldestPayment = await manager.getRepository<PaymentIntentRow>(paymentIntentEntityName)
    .findOne({
      select: { createdAt: true },
      where: { state: "RECONCILING" },
      order: { createdAt: "ASC" },
    });
  signal.throwIfAborted();
  const oldestRefund = await manager.getRepository<RefundIntentRow>(refundIntentEntityName)
    .findOne({
      select: { createdAt: true },
      where: { state: "RECONCILING" },
      order: { createdAt: "ASC" },
    });
  return Object.freeze({
    oldestPendingAgeMilliseconds: ageMilliseconds(databaseTime, oldestPending?.createdAt),
    deadLetterCount,
    // Retries can update the intent timestamp without resolving the original work.
    oldestReconciliationAgeMilliseconds: Math.max(
      ageMilliseconds(databaseTime, oldestPayment?.createdAt),
      ageMilliseconds(databaseTime, oldestRefund?.createdAt),
    ),
  });
}
