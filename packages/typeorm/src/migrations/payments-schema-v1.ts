import type { DatabaseNamespace } from "../namespace.js";
import {
  enumCheckExpression,
  maximumSafeIntegerSql,
  quotedColumn,
} from "../entities/tenancy-schema.js";

function safeIntegerCheckExpression(
  namespace: DatabaseNamespace,
  columnName: string,
  minimum: 0 | 1,
) {
  const column = quotedColumn(namespace, columnName);
  const integral = namespace.dialect === "sqlite"
    ? `typeof(${column}) = 'integer'`
    : namespace.dialect === "postgres"
      ? `${column} = trunc(${column})`
      : `${column} = FLOOR(${column})`;
  return `${integral} AND ${column} BETWEEN ${minimum} AND ${maximumSafeIntegerSql}`;
}

export function paymentIntentV1CheckExpressions(
  namespace: DatabaseNamespace,
) {
  const state = quotedColumn(namespace, "state");
  const currency = quotedColumn(namespace, "currency");
  const capturedAt = quotedColumn(namespace, "captured_at");
  const cancelledAt = quotedColumn(namespace, "cancelled_at");
  const failedAt = quotedColumn(namespace, "failed_at");
  return Object.freeze({
    amount: safeIntegerCheckExpression(namespace, "amount_minor", 1),
    sequence: safeIntegerCheckExpression(
      namespace,
      "last_provider_sequence",
      0,
    ),
    currency: `length(${currency}) = 3 AND ${currency} = upper(${currency})`,
    refundPolicy: enumCheckExpression(namespace, "refund_policy", [
      "NONE",
      "FULL_ONLY",
      "FULL_OR_PARTIAL",
    ]),
    state: enumCheckExpression(namespace, "state", [
      "DISPATCH_PENDING",
      "RECONCILING",
      "CAPTURED",
      "CANCEL_PENDING",
      "CANCELLED",
      "FAILED",
    ]),
    lifecycle: `((${state} IN ('DISPATCH_PENDING', 'RECONCILING', 'CANCEL_PENDING') AND ${capturedAt} IS NULL AND ${cancelledAt} IS NULL AND ${failedAt} IS NULL) OR (`
      + `${state} = 'CAPTURED' AND ${capturedAt} IS NOT NULL AND ${cancelledAt} IS NULL AND ${failedAt} IS NULL) OR (`
      + `${state} = 'CANCELLED' AND ${capturedAt} IS NULL AND ${cancelledAt} IS NOT NULL AND ${failedAt} IS NULL) OR (`
      + `${state} = 'FAILED' AND ${capturedAt} IS NULL AND ${cancelledAt} IS NULL AND ${failedAt} IS NOT NULL))`,
  });
}

export function refundIntentV1CheckExpressions(
  namespace: DatabaseNamespace,
) {
  const state = quotedColumn(namespace, "state");
  const currency = quotedColumn(namespace, "currency");
  const succeededAt = quotedColumn(namespace, "succeeded_at");
  const failedAt = quotedColumn(namespace, "failed_at");
  return Object.freeze({
    amount: safeIntegerCheckExpression(namespace, "amount_minor", 1),
    sequence: safeIntegerCheckExpression(
      namespace,
      "last_provider_sequence",
      0,
    ),
    currency: `length(${currency}) = 3 AND ${currency} = upper(${currency})`,
    mode: enumCheckExpression(namespace, "mode", ["FULL", "PARTIAL"]),
    state: enumCheckExpression(namespace, "state", [
      "DISPATCH_PENDING",
      "RECONCILING",
      "SUCCEEDED",
      "FAILED",
    ]),
    lifecycle: `((${state} IN ('DISPATCH_PENDING', 'RECONCILING') AND ${succeededAt} IS NULL AND ${failedAt} IS NULL) OR (`
      + `${state} = 'SUCCEEDED' AND ${succeededAt} IS NOT NULL AND ${failedAt} IS NULL) OR (`
      + `${state} = 'FAILED' AND ${succeededAt} IS NULL AND ${failedAt} IS NOT NULL))`,
  });
}
