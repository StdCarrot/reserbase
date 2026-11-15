import { createHash } from "node:crypto";

import {
  StableError,
  createAuditAppendInput,
  createOrganizationOperationScope,
  requireIdentifier,
  requireOrganizationContext,
  satisfyBookingRequirement,
  type ApplicationResult,
  type JsonCompatibleValue,
  type OutboxClaimedRecord,
  type PaymentIntent,
  type PaymentProvider,
  type PaymentProviderEvent,
  type RefundIntent,
  type RefundPolicy,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmAuditRepository,
  createTypeOrmBookingTransitionRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmOutboxRepository,
  createTypeOrmPaymentRepository,
  readDatabaseTime,
  runTypeOrmBookingTransitionTransaction,
  type TypeOrmPaymentRepository,
} from "@reserbase/typeorm";
import type { DataSource, EntityManager } from "typeorm";

import { createIdempotencyService } from "../idempotency/idempotency-service.js";
import { JobPermanentError, JobTransientError } from "../jobs/job-errors.js";
import type { BookingDomainDeliveryEffect } from "../jobs/handlers/booking-domain-delivery.js";
import type { JobExecutionContext, RegisteredJob } from "../jobs/job-registry.js";
import { createPublicMutationExecutor } from "../operations/public-mutation-executor.js";

export const PAYMENT_PROVIDER_JOB_ID = "delivery.payment-provider" as const;

type DispatchOperation = "CREATE" | "CANCEL" | "RECONCILE_PAYMENT" | "REFUND" | "RECONCILE_REFUND";

export interface PaymentSagaService {
  readonly paymentIntent: Readonly<{
    create(context: TrustedOrganizationContext, input: unknown): Promise<ApplicationResult>;
    cancel(context: TrustedOrganizationContext, input: unknown): Promise<ApplicationResult>;
    reconcile(context: TrustedOrganizationContext, input: unknown): Promise<ApplicationResult>;
  }>;
  readonly refundIntent: Readonly<{
    createFull(context: TrustedOrganizationContext, input: unknown): Promise<ApplicationResult>;
    createPartial(context: TrustedOrganizationContext, input: unknown): Promise<ApplicationResult>;
    reconcile(context: TrustedOrganizationContext, input: unknown): Promise<ApplicationResult>;
  }>;
  reconcileProviderEvent(
    context: TrustedOrganizationContext,
    event: PaymentProviderEvent,
  ): Promise<ApplicationResult>;
  requestRejectedBookingRefund(
    context: TrustedOrganizationContext,
    bookingId: string,
    bookingEventId: string,
  ): Promise<ApplicationResult | null>;
}

function stableId(label: string, ...parts: readonly string[]) {
  const hash = createHash("sha256");
  hash.update(`${label.length}:${label}`);
  for (const part of parts) hash.update(`${part.length}:${part}`);
  return hash.digest("hex");
}

function record(value: unknown, allowed: readonly string[]) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype
  ) throw new TypeError("Payment operation input is invalid.");
  const source = value as Readonly<Record<string, unknown>>;
  if (Object.keys(source).some((key) => !allowed.includes(key))) {
    throw new TypeError("Payment operation input has invalid fields.");
  }
  return source;
}

function key(value: unknown) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > 512
  ) throw new TypeError("Payment operation requires an idempotency key.");
  return value.normalize("NFC").trim();
}

function positiveAmount(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new TypeError("Refund amount must be a positive safe integer.");
  }
  return value as number;
}

function publicPayment(intent: PaymentIntent): JsonCompatibleValue {
  return Object.freeze({
    organizationId: intent.organizationId,
    paymentIntentId: intent.paymentIntentId,
    bookingId: intent.bookingId,
    amountMinor: intent.amountMinor,
    currency: intent.currency,
    state: intent.state,
    providerReference: intent.providerReference,
    createdAt: intent.createdAt,
    updatedAt: intent.updatedAt,
    capturedAt: intent.capturedAt,
    cancelledAt: intent.cancelledAt,
    failedAt: intent.failedAt,
  });
}

function publicRefund(intent: RefundIntent): JsonCompatibleValue {
  return Object.freeze({
    organizationId: intent.organizationId,
    refundIntentId: intent.refundIntentId,
    paymentIntentId: intent.paymentIntentId,
    bookingId: intent.bookingId,
    amountMinor: intent.amountMinor,
    currency: intent.currency,
    mode: intent.mode,
    state: intent.state,
    providerReference: intent.providerReference,
    createdAt: intent.createdAt,
    updatedAt: intent.updatedAt,
    succeededAt: intent.succeededAt,
    failedAt: intent.failedAt,
  });
}

type FullRefundRequest = Readonly<{
  readonly paymentIntentId: string;
  readonly mode: "FULL";
  readonly idempotencyKey: string;
  readonly operationId: "refundIntent.createFull";
}>;

async function fullRefundRequestValue(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  request: FullRefundRequest,
) {
  if (context.principal.kind !== "principal") return request;
  const previous = await manager.getRepository<{
    organizationId: string;
    principalId: string;
    operation: string;
    route: string;
    keyDigest: string;
    status: string;
    expiresAt: Date;
    requestFingerprint: string;
    outcome: string | null;
  }>("ReserbaseIdempotencyRecord").findOneBy({
    organizationId: context.organizationId,
    principalId: context.principal.principalId,
    operation: request.operationId,
    route: request.operationId,
    keyDigest: createHash("sha256").update(request.idempotencyKey).digest("hex"),
    status: "COMPLETED",
  });
  if (
    previous?.outcome == null
    || previous.expiresAt <= await readDatabaseTime(manager)
  ) return request;

  // Retained records created before replay moved ahead of the balance read
  // included the derived amount in the request fingerprint.
  const stored = JSON.parse(previous.outcome) as { payload?: { amountMinor?: unknown } };
  const amount = stored.payload?.amountMinor;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) return request;
  const legacyRequest = {
    amountMinor: amount,
    idempotencyKey: request.idempotencyKey,
    mode: request.mode,
    operationId: request.operationId,
    paymentIntentId: request.paymentIntentId,
  };
  const fingerprint = createHash("sha256").update(JSON.stringify(legacyRequest)).digest("hex");
  return previous.requestFingerprint === fingerprint ? legacyRequest : request;
}

function priceSnapshot(value: JsonCompatibleValue) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new StableError("PAYMENT_NOT_REQUIRED", "The booking has no payable price snapshot.");
  }
  const source = value as Readonly<Record<string, JsonCompatibleValue>>;
  const amountMinor = positiveAmount(source.amountMinor);
  if (typeof source.currency !== "string" || !/^[A-Z]{3}$/u.test(source.currency)) {
    throw new TypeError("The booking price currency is invalid.");
  }
  return Object.freeze({ amountMinor, currency: source.currency });
}

function storedRefundPolicy(value: JsonCompatibleValue | undefined): RefundPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "NONE";
  const mode = (value as Readonly<Record<string, JsonCompatibleValue>>).mode;
  if (mode === "FULL" || mode === "FULL_ONLY") return "FULL_ONLY";
  if (mode === "FULL_OR_PARTIAL") return "FULL_OR_PARTIAL";
  if (mode === "NONE") return "NONE";
  return "NONE";
}

function actorPrincipalId(context: TrustedOrganizationContext) {
  if (context.principal.kind !== "principal") {
    throw new StableError("AUTHENTICATED_PRINCIPAL_REQUIRED", "An authenticated principal is required.");
  }
  return context.principal.principalId;
}

function requireBookingParticipant(context: TrustedOrganizationContext, booking: Readonly<{
  createdByPrincipalId: string;
  participantIds: readonly string[];
}>) {
  const principalId = actorPrincipalId(context);
  if (
    booking.createdByPrincipalId !== principalId
    && !booking.participantIds.includes(principalId)
  ) {
    throw new StableError("AUTHORIZATION_DENIED", "The payment booking is not owned by the requester.");
  }
}

function appendDispatch(
  manager: EntityManager,
  dataSource: DataSource,
  context: TrustedOrganizationContext,
  input: Readonly<{
    eventId: string;
    intentId: string;
    intentKind: "PAYMENT" | "REFUND";
    operation: DispatchOperation;
  }>,
) {
  return createTypeOrmOutboxRepository(dataSource, manager).append({
    schemaVersion: 1,
    eventId: input.eventId,
    eventType: input.intentKind === "PAYMENT"
      ? "payment.dispatch.requested"
      : "refund.dispatch.requested",
    scope: { kind: "ORGANIZATION", organizationId: context.organizationId },
    aggregate: {
      type: input.intentKind === "PAYMENT" ? "payment-intent" : "refund-intent",
      id: input.intentId,
    },
    payload: { operation: input.operation },
    jobId: PAYMENT_PROVIDER_JOB_ID,
    attemptLimit: 8,
  });
}

function appendAudit(
  manager: EntityManager,
  dataSource: DataSource,
  context: TrustedOrganizationContext,
  input: Readonly<{
    action: string;
    auditEntryId: string;
    operationId: string;
    targetId: string;
    targetType: string;
  }>,
) {
  return createTypeOrmAuditRepository(dataSource, manager).append(
    context,
    createAuditAppendInput({
      auditEntryId: input.auditEntryId,
      action: input.action,
      target: { type: input.targetType, id: input.targetId },
      changeSummary: { operationId: input.operationId },
    }),
  );
}

type AppliedPaymentProviderResult = Readonly<{
  kind: "PENDING" | "CAPTURED" | "DECLINED" | "CANCELLED" | "FAILED";
  providerReference: string;
  providerSequence: number;
}>;

type AppliedRefundProviderResult = Readonly<{
  kind: "PENDING" | "SUCCEEDED" | "FAILED";
  providerReference: string;
  providerSequence: number;
}>;

async function applyPaymentProviderTransition(
  dataSource: DataSource,
  manager: EntityManager,
  context: TrustedOrganizationContext,
  intentId: string,
  eventId: string,
  result: AppliedPaymentProviderResult,
) {
  const scope = createOrganizationOperationScope(context);
  const repository = createTypeOrmPaymentRepository(dataSource, manager);
  const before = await repository.findPayment(scope, intentId);
  if (before === null) {
    throw new StableError(
      "PAYMENT_INTENT_NOT_FOUND",
      "The payment intent was not found.",
    );
  }
  if (result.providerSequence < before.lastProviderSequence) return before;
  const updated = await repository.applyPaymentResult(scope, {
    paymentIntentId: intentId,
    providerEventId: eventId,
    providerReference: result.providerReference,
    providerSequence: result.providerSequence,
    result: result.kind,
  });
  if (result.providerSequence === before.lastProviderSequence) return updated;
  if (updated.state === "CAPTURED" && before.state !== "CAPTURED") {
    const bookings = createTypeOrmBookingTransitionRepository(dataSource, manager);
    const booking = await bookings.findById(context, updated.bookingId);
    if (booking === null) {
      throw new StableError(
        "TENANT_RECORD_NOT_FOUND",
        "The requested record was not found.",
      );
    }
    if (booking.unmetRequirements.includes(updated.paymentRequirementId)) {
      await bookings.apply(context, satisfyBookingRequirement(booking, {
        requirementId: updated.paymentRequirementId,
        satisfiedInstant: (await readDatabaseTime(manager)).toISOString(),
      }));
    }
  }
  if (updated.state !== "RECONCILING") {
    const eventType = updated.state === "CAPTURED"
      ? "payment.captured"
      : updated.state === "CANCELLED" ? "payment.cancelled" : "payment.failed";
    const resultEventId = stableId(
      "payment-result-event",
      intentId,
      String(updated.lastProviderSequence),
      updated.state,
    );
    await createTypeOrmOutboxRepository(dataSource, manager).append({
      schemaVersion: 1,
      eventId: resultEventId,
      eventType,
      scope: { kind: "ORGANIZATION", organizationId: context.organizationId },
      aggregate: { type: "payment-intent", id: intentId },
      payload: { bookingId: updated.bookingId, state: updated.state },
      jobId: "delivery.booking-domain-event",
      attemptLimit: 8,
    });
    await appendAudit(manager, dataSource, context, {
      action: eventType,
      auditEntryId: stableId("payment-result-audit", resultEventId),
      operationId: "paymentIntent.reconcile",
      targetId: intentId,
      targetType: "payment-intent",
    });
  }
  return updated;
}

async function applyRefundProviderTransition(
  dataSource: DataSource,
  manager: EntityManager,
  context: TrustedOrganizationContext,
  intentId: string,
  eventId: string,
  result: AppliedRefundProviderResult,
) {
  const scope = createOrganizationOperationScope(context);
  const repository = createTypeOrmPaymentRepository(dataSource, manager);
  const before = await repository.findRefund(scope, intentId);
  if (before === null) {
    throw new StableError(
      "REFUND_INTENT_NOT_FOUND",
      "The refund intent was not found.",
    );
  }
  if (result.providerSequence < before.lastProviderSequence) return before;
  const updated = await repository.applyRefundResult(scope, {
    refundIntentId: intentId,
    providerEventId: eventId,
    providerReference: result.providerReference,
    providerSequence: result.providerSequence,
    result: result.kind,
  });
  if (result.providerSequence === before.lastProviderSequence) return updated;
  if (updated.state !== "RECONCILING") {
    const eventType = updated.state === "SUCCEEDED"
      ? "refund.succeeded"
      : "refund.failed";
    const resultEventId = stableId(
      "refund-result-event",
      intentId,
      String(updated.lastProviderSequence),
      updated.state,
    );
    await createTypeOrmOutboxRepository(dataSource, manager).append({
      schemaVersion: 1,
      eventId: resultEventId,
      eventType,
      scope: { kind: "ORGANIZATION", organizationId: context.organizationId },
      aggregate: { type: "refund-intent", id: intentId },
      payload: { bookingId: updated.bookingId, state: updated.state },
      jobId: "delivery.booking-domain-event",
      attemptLimit: 8,
    });
    await appendAudit(manager, dataSource, context, {
      action: eventType,
      auditEntryId: stableId("refund-result-audit", resultEventId),
      operationId: "refundIntent.reconcile",
      targetId: intentId,
      targetType: "refund-intent",
    });
  }
  return updated;
}

export function createPaymentSagaService(config: Readonly<{
  dataSource: DataSource;
}>): PaymentSagaService {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.dataSource !== "object"
    || !config.dataSource.isInitialized
  ) throw new TypeError("Payment saga service configuration is invalid.");
  const dataSource = config.dataSource;

  const execute = (
    context: TrustedOrganizationContext,
    input: Readonly<{
      operationId: string;
      idempotencyKey: string;
      requestValue: JsonCompatibleValue | ((manager: EntityManager) => Promise<JsonCompatibleValue>);
      run(repository: TypeOrmPaymentRepository, manager: EntityManager): Promise<JsonCompatibleValue>;
    }>,
  ) => runTypeOrmBookingTransitionTransaction(dataSource, async (manager) => (
    createPublicMutationExecutor({
      idempotency: createIdempotencyService({
        store: createTypeOrmIdempotencyRepository(dataSource, manager),
      }),
    }).execute(createOrganizationOperationScope(context), {
      operationId: input.operationId,
      idempotencyKey: input.idempotencyKey,
      requestValue: typeof input.requestValue === "function"
        ? await input.requestValue(manager)
        : input.requestValue,
      run: async () => ({
        category: "ACCEPTED",
        payload: await input.run(
          createTypeOrmPaymentRepository(dataSource, manager),
          manager,
        ),
      }),
    })
  ));

  const enqueueRefund = (
    context: TrustedOrganizationContext,
    input: FullRefundRequest | Readonly<{
      paymentIntentId: string;
      amountMinor: number;
      mode: "PARTIAL";
      idempotencyKey: string;
      operationId: "refundIntent.createPartial";
    }>,
  ) => {
    return execute(context, {
      operationId: input.operationId,
      idempotencyKey: input.idempotencyKey,
      requestValue: input.mode === "FULL" ? (manager) => fullRefundRequestValue(manager, context, input) : input,
      async run(repository, manager) {
        const scope = createOrganizationOperationScope(context);
        const amountMinor = input.mode === "FULL"
          ? await repository.remainingRefundableAmount(scope, input.paymentIntentId)
          : input.amountMinor;
        if (amountMinor <= 0) throw new StableError("REFUND_AMOUNT_EXCEEDED", "No captured amount remains refundable.");
        const refundIntentId = stableId(
          "refund-intent",
          context.organizationId,
          input.paymentIntentId,
          input.mode,
          String(amountMinor),
          input.idempotencyKey,
        );
        const refund = await repository.createRefund(
          scope,
          {
            refundIntentId,
            paymentIntentId: input.paymentIntentId,
            amountMinor,
            mode: input.mode,
          },
        );
        const eventId = stableId("refund-dispatch", refundIntentId, input.idempotencyKey);
        await appendDispatch(manager, dataSource, context, {
          eventId,
          intentId: refundIntentId,
          intentKind: "REFUND",
          operation: "REFUND",
        });
        await appendAudit(manager, dataSource, context, {
          action: "refund.intent.created",
          auditEntryId: stableId("refund-audit", refundIntentId, input.idempotencyKey),
          operationId: input.operationId,
          targetId: refundIntentId,
          targetType: "refund-intent",
        });
        return publicRefund(refund);
      },
    });
  };

  const service: PaymentSagaService = {
    paymentIntent: Object.freeze({
      async create(context, supplied) {
        const input = record(supplied, ["bookingId", "idempotencyKey"]);
        const bookingId = requireIdentifier(input.bookingId);
        const idempotencyKey = key(input.idempotencyKey);
        const paymentIntentId = stableId(
          "payment-intent",
          context.organizationId,
          bookingId,
          idempotencyKey,
        );
        return execute(context, {
          operationId: "paymentIntent.create",
          idempotencyKey,
          requestValue: { bookingId, idempotencyKey },
          async run(repository, manager) {
            const bookingRepository = createTypeOrmBookingTransitionRepository(dataSource, manager);
            const booking = await bookingRepository.findById(context, bookingId);
            if (booking === null) throw new StableError("TENANT_RECORD_NOT_FOUND", "The requested record was not found.");
            requireBookingParticipant(context, booking);
            const paymentRequirementId = booking.policySnapshot.paymentRequirementId;
            if (
              paymentRequirementId === null
              || !booking.unmetRequirements.includes(paymentRequirementId)
            ) throw new StableError("PAYMENT_NOT_REQUIRED", "The booking has no unmet payment requirement.");
            const approvalRequirementId = booking.policySnapshot.approvalRequirementId;
            if (
              booking.policySnapshot.paymentTiming === "AFTER_APPROVAL"
              && approvalRequirementId !== null
              && booking.unmetRequirements.includes(approvalRequirementId)
            ) throw new StableError("PAYMENT_NOT_READY", "Booking approval is required before payment.");
            const price = priceSnapshot(booking.priceSnapshot);
            const intent = await repository.createPayment(
              createOrganizationOperationScope(context),
              {
                paymentIntentId,
                bookingId,
                ...price,
                paymentRequirementId,
                refundPolicy: storedRefundPolicy(
                  booking.policySnapshot.refundPolicy,
                ),
              },
            );
            await appendDispatch(manager, dataSource, context, {
              eventId: stableId("payment-dispatch", paymentIntentId, idempotencyKey),
              intentId: paymentIntentId,
              intentKind: "PAYMENT",
              operation: "CREATE",
            });
            await appendAudit(manager, dataSource, context, {
              action: "payment.intent.created",
              auditEntryId: stableId("payment-audit", paymentIntentId, idempotencyKey),
              operationId: "paymentIntent.create",
              targetId: paymentIntentId,
              targetType: "payment-intent",
            });
            return publicPayment(intent);
          },
        });
      },

      async cancel(context, supplied) {
        const input = record(supplied, ["paymentIntentId", "idempotencyKey"]);
        const paymentIntentId = requireIdentifier(input.paymentIntentId);
        const idempotencyKey = key(input.idempotencyKey);
        return execute(context, {
          operationId: "paymentIntent.cancel",
          idempotencyKey,
          requestValue: { paymentIntentId, idempotencyKey },
          async run(repository, manager) {
            const current = await repository.findPayment(
              createOrganizationOperationScope(context),
              paymentIntentId,
            );
            if (current === null) throw new StableError("PAYMENT_INTENT_NOT_FOUND", "The payment intent was not found.");
            const booking = await createTypeOrmBookingTransitionRepository(dataSource, manager).findById(context, current.bookingId);
            if (booking === null) throw new StableError("TENANT_RECORD_NOT_FOUND", "The requested record was not found.");
            requireBookingParticipant(context, booking);
            const intent = await repository.requestPaymentCancellation(
              createOrganizationOperationScope(context),
              paymentIntentId,
            );
            await appendDispatch(manager, dataSource, context, {
              eventId: stableId("payment-cancel", paymentIntentId, idempotencyKey),
              intentId: paymentIntentId,
              intentKind: "PAYMENT",
              operation: "CANCEL",
            });
            await appendAudit(manager, dataSource, context, {
              action: "payment.cancellation.requested",
              auditEntryId: stableId("payment-cancel-audit", paymentIntentId, idempotencyKey),
              operationId: "paymentIntent.cancel",
              targetId: paymentIntentId,
              targetType: "payment-intent",
            });
            return publicPayment(intent);
          },
        });
      },

      async reconcile(context, supplied) {
        const input = record(supplied, ["paymentIntentId", "idempotencyKey"]);
        const paymentIntentId = requireIdentifier(input.paymentIntentId);
        const idempotencyKey = key(input.idempotencyKey);
        return execute(context, {
          operationId: "paymentIntent.reconcile",
          idempotencyKey,
          requestValue: { paymentIntentId, idempotencyKey },
          async run(repository, manager) {
            const intent = await repository.findPayment(createOrganizationOperationScope(context), paymentIntentId);
            if (intent === null) throw new StableError("PAYMENT_INTENT_NOT_FOUND", "The payment intent was not found.");
            await appendDispatch(manager, dataSource, context, {
              eventId: stableId("payment-reconcile", paymentIntentId, idempotencyKey),
              intentId: paymentIntentId,
              intentKind: "PAYMENT",
              operation: "RECONCILE_PAYMENT",
            });
            await appendAudit(manager, dataSource, context, {
              action: "payment.reconciliation.requested",
              auditEntryId: stableId("payment-reconcile-audit", paymentIntentId, idempotencyKey),
              operationId: "paymentIntent.reconcile",
              targetId: paymentIntentId,
              targetType: "payment-intent",
            });
            return publicPayment(intent);
          },
        });
      },
    }),

    refundIntent: Object.freeze({
      async createFull(context, supplied) {
        const input = record(supplied, ["paymentIntentId", "idempotencyKey"]);
        const paymentIntentId = requireIdentifier(input.paymentIntentId);
        const idempotencyKey = key(input.idempotencyKey);
        return enqueueRefund(context, {
          paymentIntentId,
          mode: "FULL",
          idempotencyKey,
          operationId: "refundIntent.createFull",
        });
      },

      async createPartial(context, supplied) {
        const input = record(supplied, ["paymentIntentId", "amountMinor", "idempotencyKey"]);
        return enqueueRefund(context, {
          paymentIntentId: requireIdentifier(input.paymentIntentId),
          amountMinor: positiveAmount(input.amountMinor),
          mode: "PARTIAL",
          idempotencyKey: key(input.idempotencyKey),
          operationId: "refundIntent.createPartial",
        });
      },

      async reconcile(context, supplied) {
        const input = record(supplied, ["refundIntentId", "idempotencyKey"]);
        const refundIntentId = requireIdentifier(input.refundIntentId);
        const idempotencyKey = key(input.idempotencyKey);
        return execute(context, {
          operationId: "refundIntent.reconcile",
          idempotencyKey,
          requestValue: { refundIntentId, idempotencyKey },
          async run(repository, manager) {
            const intent = await repository.findRefund(createOrganizationOperationScope(context), refundIntentId);
            if (intent === null) throw new StableError("REFUND_INTENT_NOT_FOUND", "The refund intent was not found.");
            await appendDispatch(manager, dataSource, context, {
              eventId: stableId("refund-reconcile", refundIntentId, idempotencyKey),
              intentId: refundIntentId,
              intentKind: "REFUND",
              operation: "RECONCILE_REFUND",
            });
            await appendAudit(manager, dataSource, context, {
              action: "refund.reconciliation.requested",
              auditEntryId: stableId("refund-reconcile-audit", refundIntentId, idempotencyKey),
              operationId: "refundIntent.reconcile",
              targetId: refundIntentId,
              targetType: "refund-intent",
            });
            return publicRefund(intent);
          },
        });
      },
    }),

    async reconcileProviderEvent(context, event) {
      if (event.organizationId !== context.organizationId) {
        throw new StableError("PAYMENT_PROVIDER_REFERENCE_CONFLICT", "The provider event organization does not match.");
      }
      const intentId = requireIdentifier(event.reserbaseIntentId);
      const idempotencyKey = key(event.eventId);
      return execute(context, {
        operationId: event.intentKind === "PAYMENT"
          ? "paymentIntent.reconcile"
          : "refundIntent.reconcile",
        idempotencyKey,
        requestValue: { ...event },
        async run(repository, manager) {
          if (event.intentKind === "PAYMENT") {
            if (!["PENDING", "CAPTURED", "DECLINED", "CANCELLED", "FAILED"].includes(event.kind)) {
              throw new StableError("PAYMENT_PROVIDER_REFERENCE_CONFLICT", "The provider event kind does not match the payment intent.");
            }
            const current = await repository.findPayment(createOrganizationOperationScope(context), intentId);
            if (
              current === null
              || current.amountMinor !== event.amountMinor
              || current.currency !== event.currency
              || (
                current.providerReference !== null
                && current.providerReference !== event.providerReference
              )
            ) throw new StableError("PAYMENT_PROVIDER_REFERENCE_CONFLICT", "The provider event does not match the payment intent.");
            return publicPayment(await applyPaymentProviderTransition(
              dataSource,
              manager,
              context,
              intentId,
              event.eventId,
              event as AppliedPaymentProviderResult,
            ));
          }
          if (!["PENDING", "SUCCEEDED", "FAILED"].includes(event.kind)) {
            throw new StableError("PAYMENT_PROVIDER_REFERENCE_CONFLICT", "The provider event kind does not match the refund intent.");
          }
          const current = await repository.findRefund(createOrganizationOperationScope(context), intentId);
          if (
            current === null
            || current.amountMinor !== event.amountMinor
            || current.currency !== event.currency
            || (
              current.providerReference !== null
              && current.providerReference !== event.providerReference
            )
          ) throw new StableError("PAYMENT_PROVIDER_REFERENCE_CONFLICT", "The provider event does not match the refund intent.");
          return publicRefund(await applyRefundProviderTransition(
            dataSource,
            manager,
            context,
            intentId,
            event.eventId,
            event as AppliedRefundProviderResult,
          ));
        },
      });
    },

    async requestRejectedBookingRefund(context, bookingId, bookingEventId) {
      const scope = createOrganizationOperationScope(context);
      const payment = await createTypeOrmPaymentRepository(dataSource)
        .findPaymentByBooking(scope, requireIdentifier(bookingId));
      if (payment === null || payment.state !== "CAPTURED" || payment.refundPolicy === "NONE") return null;
      const idempotencyKey = key(`booking-rejection:${requireIdentifier(bookingEventId)}`);
      const amountMinor = await createTypeOrmPaymentRepository(dataSource)
        .remainingRefundableAmount(scope, payment.paymentIntentId);
      if (amountMinor <= 0) return null;
      return enqueueRefund(context, {
        paymentIntentId: payment.paymentIntentId,
        mode: "FULL",
        idempotencyKey,
        operationId: "refundIntent.createFull",
      });
    },
  };
  return Object.freeze(service);
}

export function createPaymentRefundDeliveryEffect(config: Readonly<{
  actorPrincipalId: string;
  dataSource: DataSource;
}>): BookingDomainDeliveryEffect {
  if (
    typeof config !== "object"
    || config === null
    || !config.dataSource?.isInitialized
  ) {
    throw new TypeError("Payment refund delivery configuration is invalid.");
  }
  const actor = requireIdentifier(config.actorPrincipalId);
  const service = createPaymentSagaService({ dataSource: config.dataSource });
  return Object.freeze({
    effectId: "payments.refund-on-rejection",
    async deliver(event: OutboxClaimedRecord) {
      if (event.eventType !== "booking.rejected") return;
      if (
        event.jobId !== "delivery.booking-domain-event"
        || event.aggregate.type !== "booking"
        || event.scope.kind !== "ORGANIZATION"
      ) {
        throw new TypeError("Booking rejection payment event is invalid.");
      }
      await service.requestRejectedBookingRefund(
        jobContext(event, actor),
        requireIdentifier(event.aggregate.id),
        requireIdentifier(event.eventId),
      );
    },
  });
}

function dispatchPayload(event: OutboxClaimedRecord) {
  if (
    event.jobId !== PAYMENT_PROVIDER_JOB_ID
    || event.scope.kind !== "ORGANIZATION"
    || event.scope.organizationId === null
    || typeof event.payload !== "object"
    || event.payload === null
    || Array.isArray(event.payload)
  ) throw new TypeError("Payment provider dispatch event is invalid.");
  const operation = (event.payload as Readonly<Record<string, JsonCompatibleValue>>).operation;
  if (!["CREATE", "CANCEL", "RECONCILE_PAYMENT", "REFUND", "RECONCILE_REFUND"].includes(String(operation))) {
    throw new TypeError("Payment provider dispatch operation is invalid.");
  }
  return operation as DispatchOperation;
}

function jobContext(event: OutboxClaimedRecord, actor: string) {
  if (event.scope.kind !== "ORGANIZATION") throw new TypeError("Payment job organization is invalid.");
  return requireOrganizationContext({
    principal: { kind: "principal", principalId: actor },
    organizationId: event.scope.organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `payment-job:${event.eventId}`,
  });
}

function providerEventId(intentId: string, result: Readonly<{
  kind: string;
  providerReference: string;
  providerSequence: number;
}>) {
  return stableId("provider-result", intentId, result.providerReference, String(result.providerSequence), result.kind);
}

function providerTimeout(error: unknown) {
  return typeof error === "object" && error !== null
    && (error as { code?: unknown }).code === "PROVIDER_TIMEOUT";
}

export function createPaymentProviderDispatchHandler(config: Readonly<{
  actorPrincipalId: string;
  dataSource: DataSource;
  provider: PaymentProvider;
}>): RegisteredJob {
  if (
    typeof config !== "object"
    || config === null
    || !config.dataSource?.isInitialized
    || typeof config.provider?.createIntent !== "function"
  ) throw new TypeError("Payment provider dispatch configuration is invalid.");
  const actor = requireIdentifier(config.actorPrincipalId);

  async function applyPayment(
    context: TrustedOrganizationContext,
    intentId: string,
    result: Awaited<ReturnType<PaymentProvider["createIntent"]>> | Awaited<ReturnType<PaymentProvider["cancel"]>>,
  ) {
    await runTypeOrmBookingTransitionTransaction(config.dataSource, async (manager) => {
      await applyPaymentProviderTransition(
        config.dataSource,
        manager,
        context,
        intentId,
        providerEventId(intentId, result),
        result,
      );
    });
  }

  async function applyRefund(
    context: TrustedOrganizationContext,
    intentId: string,
    result: Awaited<ReturnType<PaymentProvider["refund"]>>,
  ) {
    await runTypeOrmBookingTransitionTransaction(config.dataSource, async (manager) => {
      await applyRefundProviderTransition(
        config.dataSource,
        manager,
        context,
        intentId,
        providerEventId(intentId, result),
        result,
      );
    });
  }

  return Object.freeze({
    jobId: PAYMENT_PROVIDER_JOB_ID,
    async run(event: OutboxClaimedRecord, execution: JobExecutionContext) {
      const operation = dispatchPayload(event);
      const intentId = requireIdentifier(event.aggregate.id);
      const context = jobContext(event, actor);
      const scope = createOrganizationOperationScope(context);
      const repository = createTypeOrmPaymentRepository(config.dataSource);
      try {
        if (operation === "CREATE" || operation === "CANCEL" || operation === "RECONCILE_PAYMENT") {
          const intent = await repository.findPayment(scope, intentId);
          if (intent === null) throw new JobPermanentError("PAYMENT_INTENT_NOT_FOUND", "The payment intent was not found.");
          if (intent.state === "CAPTURED" || intent.state === "CANCELLED" || intent.state === "FAILED") return;
          const result = operation === "CREATE"
            ? await config.provider.createIntent({
                organizationId: intent.organizationId,
                paymentIntentId: intent.paymentIntentId,
                amountMinor: intent.amountMinor,
                currency: intent.currency,
              }, { signal: execution.signal })
            : operation === "CANCEL"
              ? intent.providerReference === null
                ? await config.provider.reconcilePayment({
                    organizationId: intent.organizationId,
                    paymentIntentId: intent.paymentIntentId,
                    providerReference: null,
                  }, { signal: execution.signal })
                : await config.provider.cancel({
                    organizationId: intent.organizationId,
                    paymentIntentId: intent.paymentIntentId,
                    providerReference: intent.providerReference,
                  }, { signal: execution.signal })
              : await config.provider.reconcilePayment({
                  organizationId: intent.organizationId,
                  paymentIntentId: intent.paymentIntentId,
                  providerReference: intent.providerReference,
                }, { signal: execution.signal });
          await applyPayment(context, intentId, result);
          return;
        }
        const refund = await repository.findRefund(scope, intentId);
        if (refund === null) throw new JobPermanentError("REFUND_INTENT_NOT_FOUND", "The refund intent was not found.");
        if (refund.state === "SUCCEEDED" || refund.state === "FAILED") return;
        const payment = await repository.findPayment(scope, refund.paymentIntentId);
        if (payment?.providerReference === null || payment === null) throw new JobPermanentError("PAYMENT_PROVIDER_REFERENCE_MISSING", "The captured payment provider reference is missing.");
        const result = operation === "REFUND"
          ? await config.provider.refund({
              organizationId: refund.organizationId,
              paymentIntentId: refund.paymentIntentId,
              providerReference: payment.providerReference,
              refundIntentId: refund.refundIntentId,
              amountMinor: refund.amountMinor,
              currency: refund.currency,
              mode: refund.mode,
            }, { signal: execution.signal })
          : await config.provider.reconcileRefund({
              organizationId: refund.organizationId,
              paymentIntentId: refund.paymentIntentId,
              refundIntentId: refund.refundIntentId,
              providerReference: refund.providerReference,
            }, { signal: execution.signal });
        await applyRefund(context, intentId, result);
      } catch (error) {
        if (providerTimeout(error)) {
          if (operation === "REFUND" || operation === "RECONCILE_REFUND") {
            await repository.markRefundReconciling(scope, intentId);
          } else {
            await repository.markPaymentReconciling(scope, intentId);
          }
          throw new JobTransientError(
            "PAYMENT_PROVIDER_TIMEOUT",
            "The payment provider result requires reconciliation.",
          );
        }
        if (
          typeof error === "object"
          && error !== null
          && typeof (error as { code?: unknown }).code === "string"
          && (error as { code: string }).code.startsWith("PROVIDER_")
        ) {
          throw new JobPermanentError(
            "PAYMENT_PROVIDER_REJECTED",
            "The payment provider rejected the dispatch request.",
          );
        }
        throw error;
      }
    },
  });
}
