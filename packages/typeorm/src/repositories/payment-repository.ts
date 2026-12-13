import {
  StableError,
  requireCreatedOperationScope,
  requireIdentifier,
  type OrganizationOperationScope,
  type PaymentIntent,
  type PaymentIntentState,
  type RefundIntent,
  type RefundIntentState,
  type RefundPolicy,
} from "@reserbase/core";
import { In, type DataSource, type EntityManager } from "typeorm";

import { paymentIntentEntityName, type PaymentIntentRow } from "../entities/payment-intent.js";
import { refundIntentEntityName, type RefundIntentRow } from "../entities/refund-intent.js";
import { readDatabaseTime } from "./database-time.js";
import { exactIdentityComparison } from "./exact-identity.js";
import {
  repositoryTransactionAccess,
  requireActiveTransactionManager,
  runInTransaction,
  runSqliteImmediateTransaction,
} from "./transaction.js";

export interface PaymentCreateInput {
  readonly paymentIntentId: string;
  readonly bookingId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly paymentRequirementId: string;
  readonly refundPolicy: RefundPolicy;
}

export interface PaymentProviderResultInput {
  readonly paymentIntentId: string;
  readonly providerEventId: string;
  readonly providerReference: string;
  readonly providerSequence: number;
  readonly result: "PENDING" | "CAPTURED" | "DECLINED" | "CANCELLED" | "FAILED";
}

export interface RefundCreateInput {
  readonly refundIntentId: string;
  readonly paymentIntentId: string;
  readonly amountMinor: number;
  readonly mode: "FULL" | "PARTIAL";
}

export interface RefundProviderResultInput {
  readonly refundIntentId: string;
  readonly providerEventId: string;
  readonly providerReference: string;
  readonly providerSequence: number;
  readonly result: "PENDING" | "SUCCEEDED" | "FAILED";
}

export interface TypeOrmPaymentRepository {
  createPayment(scope: OrganizationOperationScope, input: PaymentCreateInput): Promise<PaymentIntent>;
  findPayment(scope: OrganizationOperationScope, paymentIntentId: string): Promise<PaymentIntent | null>;
  findPaymentByBooking(scope: OrganizationOperationScope, bookingId: string): Promise<PaymentIntent | null>;
  requestPaymentCancellation(
    scope: OrganizationOperationScope,
    paymentIntentId: string,
    options?: Readonly<{ resumeDispatch?: boolean }>,
  ): Promise<PaymentIntent>;
  /** Requires the caller to hold the booking lock and establish that provider creation has never started. */
  cancelUnstartedPayment(scope: OrganizationOperationScope, paymentIntentId: string): Promise<PaymentIntent | null>;
  markPaymentReconciling(scope: OrganizationOperationScope, paymentIntentId: string): Promise<PaymentIntent>;
  applyPaymentResult(scope: OrganizationOperationScope, input: PaymentProviderResultInput): Promise<PaymentIntent>;
  createRefund(scope: OrganizationOperationScope, input: RefundCreateInput): Promise<RefundIntent>;
  remainingRefundableAmount(scope: OrganizationOperationScope, paymentIntentId: string): Promise<number>;
  findRefund(scope: OrganizationOperationScope, refundIntentId: string): Promise<RefundIntent | null>;
  markRefundReconciling(scope: OrganizationOperationScope, refundIntentId: string): Promise<RefundIntent>;
  applyRefundResult(scope: OrganizationOperationScope, input: RefundProviderResultInput): Promise<RefundIntent>;
}

function organizationId(scope: OrganizationOperationScope) {
  const accepted = requireCreatedOperationScope(scope);
  if (accepted.kind !== "ORGANIZATION") throw new TypeError("Payment repository requires an organization scope.");
  return accepted.organizationId;
}

function amount(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new TypeError("Payment amount must be a positive safe integer.");
  return value as number;
}

function currency(value: unknown) {
  if (typeof value !== "string" || !/^[A-Z]{3}$/u.test(value)) throw new TypeError("Payment currency is invalid.");
  return value;
}

function refundPolicy(value: unknown): RefundPolicy {
  if (value !== "NONE" && value !== "FULL_ONLY" && value !== "FULL_OR_PARTIAL") throw new TypeError("Refund policy is invalid.");
  return value;
}

function providerReference(value: unknown) {
  if (typeof value !== "string" || value.trim().length === 0 || Array.from(value).length > 255) throw new TypeError("Provider reference is invalid.");
  return value;
}

function providerSequence(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new TypeError("Provider sequence is invalid.");
  return value as number;
}

function instant(value: Date | null) { return value?.toISOString() ?? null; }

function paymentFromRow(row: PaymentIntentRow): PaymentIntent {
  return Object.freeze({
    organizationId: requireIdentifier(row.organizationId),
    paymentIntentId: requireIdentifier(row.paymentIntentId),
    bookingId: requireIdentifier(row.bookingId),
    amountMinor: amount(Number(row.amountMinor)),
    currency: currency(row.currency),
    paymentRequirementId: requireIdentifier(row.paymentRequirementId),
    refundPolicy: refundPolicy(row.refundPolicy),
    state: row.state,
    providerReference: row.providerReference,
    lastProviderSequence: Number(row.lastProviderSequence),
    lastProviderEventId: row.lastProviderEventId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    capturedAt: instant(row.capturedAt),
    cancelledAt: instant(row.cancelledAt),
    failedAt: instant(row.failedAt),
  });
}

function refundFromRow(row: RefundIntentRow): RefundIntent {
  return Object.freeze({
    organizationId: requireIdentifier(row.organizationId),
    refundIntentId: requireIdentifier(row.refundIntentId),
    paymentIntentId: requireIdentifier(row.paymentIntentId),
    bookingId: requireIdentifier(row.bookingId),
    amountMinor: amount(Number(row.amountMinor)),
    currency: currency(row.currency),
    mode: row.mode,
    state: row.state,
    providerReference: row.providerReference,
    lastProviderSequence: Number(row.lastProviderSequence),
    lastProviderEventId: row.lastProviderEventId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    succeededAt: instant(row.succeededAt),
    failedAt: instant(row.failedAt),
  });
}

function writeTransaction<T>(dataSource: DataSource, manager: EntityManager | undefined, operation: (manager: EntityManager) => Promise<T>) {
  if (manager !== undefined) return operation(requireActiveTransactionManager(dataSource, manager));
  return dataSource.options.type === "better-sqlite3"
    ? runSqliteImmediateTransaction(dataSource, operation)
    : runInTransaction(dataSource, operation, "SERIALIZABLE");
}

function findIntentRow<Row extends PaymentIntentRow | RefundIntentRow>(
  manager: EntityManager,
  entityName: string,
  organizationId: string,
  target: { property: keyof Row & string; identifier: string },
  lock = false,
) {
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const query = manager.getRepository<Row>(entityName).createQueryBuilder("intent")
    .where(exact("intent.organizationId", ":organizationId"), { organizationId })
    .andWhere(exact(`intent.${target.property}`, ":identifier"), { identifier: target.identifier });
  const dialect = manager.connection.options.type;
  if (lock && (dialect === "postgres" || dialect === "mysql")) {
    query.setLock("pessimistic_write");
  }
  return query.getOne();
}

async function lockPayment(manager: EntityManager, organizationId: string, paymentIntentId: string) {
  const row = await findIntentRow<PaymentIntentRow>(manager, paymentIntentEntityName, organizationId, {
    property: "paymentIntentId", identifier: paymentIntentId,
  }, true);
  if (row === null) throw new StableError("PAYMENT_INTENT_NOT_FOUND", "The payment intent was not found.");
  return row;
}

async function lockRefund(manager: EntityManager, organizationId: string, refundIntentId: string) {
  const row = await findIntentRow<RefundIntentRow>(manager, refundIntentEntityName, organizationId, {
    property: "refundIntentId", identifier: refundIntentId,
  }, true);
  if (row === null) throw new StableError("REFUND_INTENT_NOT_FOUND", "The refund intent was not found.");
  return row;
}

function equivalentPayment(row: PaymentIntentRow, input: PaymentCreateInput) {
  return row.bookingId === input.bookingId && Number(row.amountMinor) === input.amountMinor && row.currency === input.currency
    && row.paymentRequirementId === input.paymentRequirementId && row.refundPolicy === input.refundPolicy;
}

function terminalPaymentState(state: PaymentIntentState) { return state === "CAPTURED" || state === "CANCELLED" || state === "FAILED"; }
function terminalRefundState(state: RefundIntentState) { return state === "SUCCEEDED" || state === "FAILED"; }

export function createTypeOrmPaymentRepository(dataSource: DataSource, suppliedManager?: EntityManager): TypeOrmPaymentRepository {
  if (!dataSource.isInitialized) throw new TypeError("The supplied DataSource must be initialized.");
  if (suppliedManager !== undefined) requireActiveTransactionManager(dataSource, suppliedManager);
  const { read } = repositoryTransactionAccess(dataSource, suppliedManager);
  return Object.freeze<TypeOrmPaymentRepository>({
    createPayment(scope, supplied) {
      const orgId = organizationId(scope);
      const input = Object.freeze({
        paymentIntentId: requireIdentifier(supplied.paymentIntentId), bookingId: requireIdentifier(supplied.bookingId),
        amountMinor: amount(supplied.amountMinor), currency: currency(supplied.currency),
        paymentRequirementId: requireIdentifier(supplied.paymentRequirementId), refundPolicy: refundPolicy(supplied.refundPolicy),
      });
      return writeTransaction(dataSource, suppliedManager, async (manager) => {
        const repository = manager.getRepository<PaymentIntentRow>(paymentIntentEntityName);
        const existing = await repository.findOneBy({ organizationId: orgId, paymentIntentId: input.paymentIntentId });
        if (existing !== null) {
          if (
            existing.organizationId !== orgId
            || existing.paymentIntentId !== input.paymentIntentId
            || !equivalentPayment(existing, input)
          ) throw new StableError("PAYMENT_INTENT_CONFLICT", "The payment intent conflicts with existing state.");
          return paymentFromRow(existing);
        }
        if (await repository.findOneBy({ organizationId: orgId, bookingId: input.bookingId }) !== null) {
          throw new StableError("PAYMENT_INTENT_CONFLICT", "The booking already has a payment intent.");
        }
        const now = await readDatabaseTime(manager);
        const row: PaymentIntentRow = {
          organizationId: orgId, ...input, state: "DISPATCH_PENDING", providerReference: null,
          lastProviderSequence: 0, lastProviderEventId: null, createdAt: now, updatedAt: now,
          capturedAt: null, cancelledAt: null, failedAt: null,
        };
        await repository.insert(row);
        return paymentFromRow(row);
      });
    },

    async findPayment(scope, paymentIntentId) {
      const row = await read((manager) => findIntentRow<PaymentIntentRow>(manager, paymentIntentEntityName, organizationId(scope), {
        property: "paymentIntentId", identifier: requireIdentifier(paymentIntentId),
      }));
      return row === null ? null : paymentFromRow(row);
    },

    async findPaymentByBooking(scope, bookingId) {
      const row = await read((manager) => findIntentRow<PaymentIntentRow>(manager, paymentIntentEntityName, organizationId(scope), {
        property: "bookingId", identifier: requireIdentifier(bookingId),
      }));
      return row === null ? null : paymentFromRow(row);
    },

    requestPaymentCancellation(scope, paymentIntentId, options) {
      const orgId = organizationId(scope); const id = requireIdentifier(paymentIntentId);
      return writeTransaction(dataSource, suppliedManager, async (manager) => {
        const row = await lockPayment(manager, orgId, id);
        if (
          row.state === "CANCELLED"
          || (options?.resumeDispatch === true
            && (terminalPaymentState(row.state) || row.state === "CANCEL_PENDING"))
        ) return paymentFromRow(row);
        if (row.state !== "DISPATCH_PENDING" && row.state !== "RECONCILING") throw new StableError("PAYMENT_STATE_CONFLICT", "The payment intent cannot be cancelled.");
        const now = await readDatabaseTime(manager); row.state = "CANCEL_PENDING"; row.updatedAt = now;
        await manager.getRepository<PaymentIntentRow>(paymentIntentEntityName).save(row, { transaction: false });
        return paymentFromRow(row);
      });
    },

    cancelUnstartedPayment(scope, paymentIntentId) {
      const orgId = organizationId(scope); const id = requireIdentifier(paymentIntentId);
      return writeTransaction(dataSource, suppliedManager, async (manager) => {
        const row = await lockPayment(manager, orgId, id);
        if (
          (row.state !== "DISPATCH_PENDING" && row.state !== "CANCEL_PENDING")
          || row.providerReference !== null
          || Number(row.lastProviderSequence) !== 0
        ) return null;
        const now = await readDatabaseTime(manager, { wallClock: true });
        row.state = "CANCELLED";
        row.cancelledAt = now;
        row.updatedAt = now;
        await manager.getRepository<PaymentIntentRow>(paymentIntentEntityName).save(row, { transaction: false });
        return paymentFromRow(row);
      });
    },

    markPaymentReconciling(scope, paymentIntentId) {
      const orgId = organizationId(scope); const id = requireIdentifier(paymentIntentId);
      return writeTransaction(dataSource, suppliedManager, async (manager) => {
        const row = await lockPayment(manager, orgId, id);
        if (row.state !== "DISPATCH_PENDING") return paymentFromRow(row);
        const now = await readDatabaseTime(manager); row.state = "RECONCILING"; row.updatedAt = now;
        await manager.getRepository<PaymentIntentRow>(paymentIntentEntityName).save(row, { transaction: false });
        return paymentFromRow(row);
      });
    },

    applyPaymentResult(scope, supplied) {
      const orgId = organizationId(scope);
      const input = Object.freeze({ paymentIntentId: requireIdentifier(supplied.paymentIntentId), providerEventId: requireIdentifier(supplied.providerEventId),
        providerReference: providerReference(supplied.providerReference), providerSequence: providerSequence(supplied.providerSequence), result: supplied.result });
      if (!["PENDING", "CAPTURED", "DECLINED", "CANCELLED", "FAILED"].includes(input.result)) throw new TypeError("Payment provider result is invalid.");
      return writeTransaction(dataSource, suppliedManager, async (manager) => {
        const row = await lockPayment(manager, orgId, input.paymentIntentId);
        if (row.providerReference !== null && row.providerReference !== input.providerReference) throw new StableError("PAYMENT_PROVIDER_REFERENCE_CONFLICT", "The provider reference conflicts with the payment intent.");
        const pendingState = row.state === "CANCEL_PENDING" ? "CANCEL_PENDING" : "RECONCILING";
        const nextState: PaymentIntentState = input.result === "CAPTURED" ? "CAPTURED" : input.result === "CANCELLED" ? "CANCELLED" : input.result === "PENDING" ? pendingState : "FAILED";
        if (input.providerSequence < Number(row.lastProviderSequence)) return paymentFromRow(row);
        if (input.providerSequence === Number(row.lastProviderSequence)) {
          if (row.state === nextState) return paymentFromRow(row);
          throw new StableError("PAYMENT_PROVIDER_SEQUENCE_CONFLICT", "The provider sequence conflicts with an existing event.");
        }
        if (terminalPaymentState(row.state) && row.state !== nextState) throw new StableError("PAYMENT_STATE_CONFLICT", "The provider result cannot change terminal payment state.");
        const now = await readDatabaseTime(manager);
        row.state = nextState; row.providerReference = input.providerReference; row.lastProviderSequence = input.providerSequence;
        row.lastProviderEventId = input.providerEventId; row.updatedAt = now;
        if (nextState === "CAPTURED") row.capturedAt ??= now;
        if (nextState === "CANCELLED") row.cancelledAt ??= now;
        if (nextState === "FAILED") row.failedAt ??= now;
        await manager.getRepository<PaymentIntentRow>(paymentIntentEntityName).save(row, { transaction: false });
        return paymentFromRow(row);
      });
    },

    createRefund(scope, supplied) {
      const orgId = organizationId(scope);
      const input = Object.freeze({ refundIntentId: requireIdentifier(supplied.refundIntentId), paymentIntentId: requireIdentifier(supplied.paymentIntentId), amountMinor: amount(supplied.amountMinor), mode: supplied.mode });
      if (input.mode !== "FULL" && input.mode !== "PARTIAL") throw new TypeError("Refund mode is invalid.");
      return writeTransaction(dataSource, suppliedManager, async (manager) => {
        const repository = manager.getRepository<RefundIntentRow>(refundIntentEntityName);
        const existing = await repository.findOneBy({ organizationId: orgId, refundIntentId: input.refundIntentId });
        if (existing !== null) {
          if (
            existing.organizationId !== orgId
            || existing.refundIntentId !== input.refundIntentId
            || existing.paymentIntentId !== input.paymentIntentId
            || Number(existing.amountMinor) !== input.amountMinor
            || existing.mode !== input.mode
          ) throw new StableError("REFUND_INTENT_CONFLICT", "The refund intent conflicts with existing state.");
          return refundFromRow(existing);
        }
        const payment = await lockPayment(manager, orgId, input.paymentIntentId);
        if (payment.state !== "CAPTURED" || payment.providerReference === null) throw new StableError("PAYMENT_NOT_CAPTURED", "The payment has not been captured.");
        if (payment.refundPolicy === "NONE" || (input.mode === "PARTIAL" && payment.refundPolicy !== "FULL_OR_PARTIAL")) throw new StableError("REFUND_NOT_ALLOWED", "The stored booking policy does not allow this refund.");
        const reserved = await repository.find({ where: { organizationId: orgId, paymentIntentId: input.paymentIntentId, state: In(["DISPATCH_PENDING", "RECONCILING", "SUCCEEDED"]) } });
        const remaining = Number(payment.amountMinor) - reserved.reduce((total, row) => total + Number(row.amountMinor), 0);
        if (input.amountMinor > remaining || (input.mode === "FULL" && input.amountMinor !== remaining)) throw new StableError("REFUND_AMOUNT_EXCEEDED", "The refund amount exceeds the captured remainder.");
        const now = await readDatabaseTime(manager);
        const row: RefundIntentRow = { organizationId: orgId, ...input, bookingId: payment.bookingId, currency: payment.currency,
          state: "DISPATCH_PENDING", providerReference: null, lastProviderSequence: 0, lastProviderEventId: null,
          createdAt: now, updatedAt: now, succeededAt: null, failedAt: null };
        await repository.insert(row); return refundFromRow(row);
      });
    },

    remainingRefundableAmount(scope, paymentIntentId) {
      const orgId = organizationId(scope); const id = requireIdentifier(paymentIntentId);
      return writeTransaction(dataSource, suppliedManager, async (manager) => {
        const payment = await lockPayment(manager, orgId, id);
        if (payment.state !== "CAPTURED" || payment.providerReference === null) throw new StableError("PAYMENT_NOT_CAPTURED", "The payment has not been captured.");
        const rows = await manager.getRepository<RefundIntentRow>(refundIntentEntityName).find({
          where: { organizationId: orgId, paymentIntentId: id, state: In(["DISPATCH_PENDING", "RECONCILING", "SUCCEEDED"]) },
        });
        return Number(payment.amountMinor) - rows.reduce((total, row) => total + Number(row.amountMinor), 0);
      });
    },

    async findRefund(scope, refundIntentId) {
      const row = await read((manager) => findIntentRow<RefundIntentRow>(manager, refundIntentEntityName, organizationId(scope), {
        property: "refundIntentId", identifier: requireIdentifier(refundIntentId),
      }));
      return row === null ? null : refundFromRow(row);
    },

    markRefundReconciling(scope, refundIntentId) {
      const orgId = organizationId(scope); const id = requireIdentifier(refundIntentId);
      return writeTransaction(dataSource, suppliedManager, async (manager) => {
        const row = await lockRefund(manager, orgId, id);
        if (row.state !== "DISPATCH_PENDING") return refundFromRow(row);
        const now = await readDatabaseTime(manager); row.state = "RECONCILING"; row.updatedAt = now;
        await manager.getRepository<RefundIntentRow>(refundIntentEntityName).save(row, { transaction: false }); return refundFromRow(row);
      });
    },

    applyRefundResult(scope, supplied) {
      const orgId = organizationId(scope);
      const input = Object.freeze({ refundIntentId: requireIdentifier(supplied.refundIntentId), providerEventId: requireIdentifier(supplied.providerEventId),
        providerReference: providerReference(supplied.providerReference), providerSequence: providerSequence(supplied.providerSequence), result: supplied.result });
      if (!["PENDING", "SUCCEEDED", "FAILED"].includes(input.result)) throw new TypeError("Refund provider result is invalid.");
      return writeTransaction(dataSource, suppliedManager, async (manager) => {
        const row = await lockRefund(manager, orgId, input.refundIntentId);
        if (row.providerReference !== null && row.providerReference !== input.providerReference) throw new StableError("PAYMENT_PROVIDER_REFERENCE_CONFLICT", "The provider reference conflicts with the refund intent.");
        const nextState: RefundIntentState = input.result === "SUCCEEDED" ? "SUCCEEDED" : input.result === "PENDING" ? "RECONCILING" : "FAILED";
        if (input.providerSequence < Number(row.lastProviderSequence)) return refundFromRow(row);
        if (input.providerSequence === Number(row.lastProviderSequence)) {
          if (row.state === nextState) return refundFromRow(row);
          throw new StableError("PAYMENT_PROVIDER_SEQUENCE_CONFLICT", "The provider sequence conflicts with an existing event.");
        }
        if (terminalRefundState(row.state) && row.state !== nextState) throw new StableError("PAYMENT_STATE_CONFLICT", "The provider result cannot change terminal refund state.");
        const now = await readDatabaseTime(manager);
        row.state = nextState; row.providerReference = input.providerReference; row.lastProviderSequence = input.providerSequence;
        row.lastProviderEventId = input.providerEventId; row.updatedAt = now;
        if (nextState === "SUCCEEDED") row.succeededAt ??= now;
        if (nextState === "FAILED") row.failedAt ??= now;
        await manager.getRepository<RefundIntentRow>(refundIntentEntityName).save(row, { transaction: false }); return refundFromRow(row);
      });
    },
  });
}
