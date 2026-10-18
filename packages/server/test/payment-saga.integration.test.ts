import { createHmac } from "node:crypto";

import * as core from "@reserbase/core";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as payments from "../../payments/src/index.js";

import {
  PAYMENT_PROVIDER_CALLBACK_JOB_ID,
  PAYMENT_PROVIDER_JOB_ID,
  createBookingService,
  createJobRegistry,
  createJobRunner,
  createPaymentProviderCallbackIngress,
  createPaymentProviderCallbackReconciliationHandler,
  createPaymentRefundDeliveryEffect,
  createPaymentProviderDispatchHandler,
  createPaymentSagaService,
  createPublicAuthorizationService,
} from "../src/index.js";

const openDataSources = new Set<DataSource>();

function createTestPaymentProvider(config: Readonly<{
  scenarios?: Readonly<Record<string, "CAPTURED" | "DECLINED" | "PENDING" | "TIMEOUT_AFTER_CAPTURE">>;
}> = {}): core.PaymentProvider {
  const stored = new Map<string, core.PaymentProviderCaptureResult | core.PaymentProviderCancellationResult>();
  const refunds = new Map<string, core.PaymentProviderRefundResult>();
  return Object.freeze<core.PaymentProvider>({
    async createIntent(input) {
      const existing = stored.get(input.paymentIntentId);
      if (existing !== undefined) return existing as core.PaymentProviderCaptureResult;
      const scenario = config.scenarios?.[input.paymentIntentId] ?? "CAPTURED";
      const result = Object.freeze({
        kind: scenario === "DECLINED"
          ? "DECLINED" as const
          : scenario === "PENDING" ? "PENDING" as const : "CAPTURED" as const,
        providerReference: `testpay_${input.paymentIntentId}`,
        providerSequence: 1,
        simulation: true,
      });
      stored.set(input.paymentIntentId, result);
      if (scenario === "TIMEOUT_AFTER_CAPTURE") {
        throw Object.assign(new Error("ambiguous provider timeout"), {
          code: "PROVIDER_TIMEOUT",
        });
      }
      return result;
    },
    async cancel(input) {
      const existing = stored.get(input.paymentIntentId);
      if (existing === undefined) throw new Error("missing test payment");
      const result = Object.freeze({
        kind: existing.kind === "PENDING" ? "CANCELLED" as const : "FAILED" as const,
        providerReference: existing.providerReference,
        providerSequence: existing.providerSequence + 1,
        simulation: true,
      });
      stored.set(input.paymentIntentId, result);
      return result;
    },
    async refund(input) {
      const existing = refunds.get(input.refundIntentId);
      if (existing !== undefined) return existing;
      const result = Object.freeze({
        kind: "SUCCEEDED" as const,
        providerReference: `testrefund_${input.refundIntentId}`,
        providerSequence: 1,
        simulation: true,
      });
      refunds.set(input.refundIntentId, result);
      return result;
    },
    async reconcilePayment(input) {
      const existing = stored.get(input.paymentIntentId);
      if (existing === undefined) throw new Error("missing test payment");
      return existing;
    },
    async reconcileRefund(input) {
      const existing = refunds.get(input.refundIntentId);
      if (existing === undefined) throw new Error("missing test refund");
      return existing;
    },
    async verifyWebhook() {
      throw new Error("The server test provider has no webhook transport.");
    },
  });
}

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
  openDataSources.clear();
});

async function fixture(options: Readonly<{
  paymentTiming?: "BEFORE_APPROVAL" | "AFTER_APPROVAL";
}> = {}) {
  const namespace = typeormAdapter.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "payment_saga_",
  });
  const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  const context = core.requireOrganizationContext({
    principal: { kind: "principal", principalId: "customer" },
    organizationId: "organization-a",
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: "request-payment-saga",
  });
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId: context.organizationId,
    displayName: "Organization A",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "customer",
    kind: "principal",
  });
  await tenancy.scopeHierarchy.createScope(context, {
    scopeNodeId: "location",
    kind: "LOCATION",
    displayName: "Location",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.services.insert(context, {
    serviceId: "service-a",
    displayName: "Service",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(context, {
    serviceOfferingId: "offering-a",
    serviceId: "service-a",
    scopeNodeId: "location",
    displayName: "Offering",
    inventoryMode: "ON_DEMAND",
    ownership: { kind: "ORGANIZATION" },
    visibility: "ORGANIZATION",
    priceDefinition: { amountMinor: 12_500, currency: "USD" },
    state: "ACTIVE",
  });
  await createBookingService({ dataSource }).create(context, {
    auditEntryId: "booking-payment-saga-created",
    idempotencyKey: "booking-payment-saga-create",
    booking: {
      organizationId: context.organizationId,
      bookingId: "booking-payment-saga",
      serviceOfferingId: "offering-a",
      scopeNodeId: "location",
      createdByPrincipalId: "customer",
      occurrenceId: null,
      bookingSeriesId: null,
      recurrenceId: null,
      startInstant: "2027-07-20T10:00:00.000Z",
      endInstant: "2027-07-20T11:00:00.000Z",
      timeZone: "UTC",
      partySize: 1,
      participantIds: ["customer"],
      policySnapshot: core.createBookingLifecyclePolicySnapshot({
        approvalRequirementId: "approval",
        paymentRequirementId: "payment",
        paymentTiming: options.paymentTiming ?? "BEFORE_APPROVAL",
        assignmentRequirementIds: [],
        cancellationCutoffMinutes: null,
        reschedulingCutoffMinutes: null,
        refundPolicy: { mode: "FULL_OR_PARTIAL" },
      }),
      priceSnapshot: { amountMinor: 12_500, currency: "USD" },
      unmetRequirements: ["approval", "payment"],
      holdExpiresInstant: null,
      externalIdentifiers: {},
      metadata: {},
      createdInstant: "2026-07-29T00:00:00.000Z",
      allocations: [],
    },
  });
  return { context, dataSource };
}

function runner(
  dataSource: DataSource,
  provider: core.PaymentProvider,
  leaseOwner = "payment-worker",
) {
  return createJobRunner({
    outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
    registry: createJobRegistry([
      createPaymentProviderDispatchHandler({
        actorPrincipalId: "customer",
        dataSource,
        provider,
      }),
    ]),
  }).runOnce({
    jobId: PAYMENT_PROVIDER_JOB_ID,
    batchSize: 1,
    attemptLimit: 8,
    deadlineMilliseconds: 5_000,
    leaseDurationSeconds: 30,
    leaseOwner,
  });
}

describe("payment saga", () => {
  test("defers after-approval payment until the stored approval requirement is satisfied", async () => {
    const pending = await fixture({ paymentTiming: "AFTER_APPROVAL" });
    await expect(createPaymentSagaService({
      dataSource: pending.dataSource,
    }).paymentIntent.create(pending.context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-after-approval-pending",
    })).rejects.toMatchObject({ code: "PAYMENT_NOT_READY" });

    await typeormAdapter.runTypeOrmBookingTransitionTransaction(
      pending.dataSource,
      async (manager) => {
        const repository = typeormAdapter.createTypeOrmBookingTransitionRepository(
          pending.dataSource,
          manager,
        );
        const booking = await repository.findById(
          pending.context,
          "booking-payment-saga",
        );
        if (booking === null) throw new TypeError("Payment test booking is missing.");
        await repository.apply(pending.context, core.approveBooking(
          booking,
          {
            requirementId: "approval",
            approvedInstant: "2026-07-29T00:01:00.000Z",
          },
        ));
      },
    );
    await expect(createPaymentSagaService({
      dataSource: pending.dataSource,
    }).paymentIntent.create(pending.context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-after-approval-ready",
    })).resolves.toMatchObject({
      category: "ACCEPTED",
      payload: { state: "DISPATCH_PENDING" },
    });
  });

  test("commits one local intent before provider capture and satisfies payment afterward", async () => {
    const { context, dataSource } = await fixture();
    const reference = createTestPaymentProvider();
    let calls = 0;
    const provider: core.PaymentProvider = Object.freeze({
      ...reference,
      async createIntent(...arguments_: Parameters<typeof reference.createIntent>) {
        calls += 1;
        return reference.createIntent(...arguments_);
      },
    });
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-create-key",
    });
    expect(calls).toBe(0);
    expect(created).toMatchObject({ category: "ACCEPTED" });
    await expect(service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-create-key",
    })).resolves.toEqual(created);
    await expect(dataSource.getRepository("ReserbasePaymentIntent").count())
      .resolves.toBe(1);
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({
      jobId: PAYMENT_PROVIDER_JOB_ID,
    })).resolves.toBe(1);

    await expect(runner(dataSource, provider)).resolves.toMatchObject({
      claimed: 1,
      succeeded: 1,
      retried: 0,
    });
    expect(calls).toBe(1);
    await expect(dataSource.getRepository("ReserbasePaymentIntent").findOneByOrFail({
      organizationId: context.organizationId,
    })).resolves.toMatchObject({ state: "CAPTURED" });
    await expect(dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
      organizationId: context.organizationId,
      bookingId: "booking-payment-saga",
    })).resolves.toMatchObject({
      status: "PENDING",
      unmetRequirements: JSON.stringify(["approval"]),
    });
  });

  test("retains timeout state and reconciles with the same provider identity", async () => {
    const { context, dataSource } = await fixture();
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-timeout-key",
    });
    const paymentIntentId = (created.payload as { paymentIntentId: string }).paymentIntentId;
    const provider = createTestPaymentProvider({
      scenarios: { [paymentIntentId]: "TIMEOUT_AFTER_CAPTURE" },
    });

    await expect(runner(dataSource, provider, "payment-timeout-1"))
      .resolves.toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
    await expect(dataSource.getRepository("ReserbasePaymentIntent").findOneByOrFail({
      paymentIntentId,
    })).resolves.toMatchObject({ state: "RECONCILING" });
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { aggregateId: paymentIntentId },
      { availableAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    await expect(runner(dataSource, provider, "payment-timeout-2"))
      .resolves.toMatchObject({ claimed: 1, retried: 0, succeeded: 1 });
    await expect(dataSource.getRepository("ReserbasePaymentIntent").findOneByOrFail({
      paymentIntentId,
    })).resolves.toMatchObject({ state: "CAPTURED" });
  });

  test("dispatches cancellation and full or partial refunds through durable work", async () => {
    const { context, dataSource } = await fixture();
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-refund-key",
    });
    const paymentIntentId = (created.payload as { paymentIntentId: string }).paymentIntentId;
    const provider = createTestPaymentProvider();
    await runner(dataSource, provider, "payment-refund-capture");

    const partial = await service.refundIntent.createPartial(context, {
      paymentIntentId,
      amountMinor: 2_500,
      idempotencyKey: "refund-partial-key",
    });
    expect(partial).toMatchObject({ category: "ACCEPTED" });
    await expect(runner(dataSource, provider, "payment-refund-partial"))
      .resolves.toMatchObject({ claimed: 1, succeeded: 1 });
    const full = await service.refundIntent.createFull(context, {
      paymentIntentId,
      idempotencyKey: "refund-full-key",
    });
    expect(full.payload).toMatchObject({ amountMinor: 10_000, mode: "FULL" });
    await expect(runner(dataSource, provider, "payment-refund-full"))
      .resolves.toMatchObject({ claimed: 1, succeeded: 1 });
    await expect(dataSource.getRepository("ReserbaseRefundIntent").find())
      .resolves.toMatchObject([
        { state: "SUCCEEDED", amountMinor: 2_500 },
        { state: "SUCCEEDED", amountMinor: 10_000 },
      ]);
    await expect(dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
      bookingId: "booking-payment-saga",
    })).resolves.toMatchObject({ status: "PENDING" });
  });

  test("applies callback capture once, ignores older callbacks, and satisfies the booking requirement", async () => {
    const { context, dataSource } = await fixture();
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-callback-key",
    });
    const paymentIntentId = (created.payload as { paymentIntentId: string }).paymentIntentId;
    const capturedEvent = Object.freeze({
      amountMinor: 12_500,
      currency: "USD",
      eventId: "payment-callback-captured",
      intentKind: "PAYMENT" as const,
      kind: "CAPTURED" as const,
      organizationId: context.organizationId,
      providerReference: "refpay_callback",
      providerSequence: 2,
      reserbaseIntentId: paymentIntentId,
    });

    const captured = await service.reconcileProviderEvent(context, capturedEvent);
    await expect(service.reconcileProviderEvent(context, capturedEvent))
      .resolves.toEqual(captured);
    await expect(service.reconcileProviderEvent(context, {
      ...capturedEvent,
      eventId: "payment-callback-older",
      kind: "DECLINED",
      providerSequence: 1,
    })).resolves.toMatchObject({ payload: { state: "CAPTURED" } });
    await expect(dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
      bookingId: "booking-payment-saga",
    })).resolves.toMatchObject({ unmetRequirements: JSON.stringify(["approval"]) });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({
      aggregateId: paymentIntentId,
      eventType: "payment.captured",
    })).resolves.toBe(1);
    await expect(service.reconcileProviderEvent(core.requireOrganizationContext({
      principal: context.principal,
      organizationId: "organization-b",
      locale: "en",
      timeZone: "UTC",
      permissions: [],
      requestId: "request-cross-organization",
    }), capturedEvent)).rejects.toMatchObject({
      code: "PAYMENT_PROVIDER_REFERENCE_CONFLICT",
    });
  });

  test("verifies, authorizes, queues, and reconciles a provider callback through durable work", async () => {
    const { context, dataSource } = await fixture();
    const servicePrincipalId = "payment-callback-service";
    const permissionId = "reserbase.payment.manage";
    const serviceContext = core.requireOrganizationContext({
      principal: { kind: "principal", principalId: servicePrincipalId },
      organizationId: context.organizationId,
      locale: "en",
      timeZone: "UTC",
      permissions: [{ permissionId }],
      requestId: "payment-callback-service-seed",
    });
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
    await dataSource.getRepository("ReserbasePrincipal").insert({
      principalId: servicePrincipalId,
      kind: "principal",
    });
    await tenancy.memberships.insert(serviceContext, {
      membershipId: "payment-callback-service-membership",
      principalId: servicePrincipalId,
      roles: ["ORG_ADMIN"],
      assignedScopeNodeIds: [],
      permissionIds: [permissionId],
      state: "ACTIVE",
    });
    const authorization = createPublicAuthorizationService({
      state: typeormAdapter.createTypeOrmPublicAuthorizationStateRepository(
        dataSource,
      ),
    });
    const created = await createPaymentSagaService({ dataSource })
      .paymentIntent.create(context, {
        bookingId: "booking-payment-saga",
        idempotencyKey: "payment-provider-callback-create",
      });
    const paymentIntentId = (created.payload as { paymentIntentId: string })
      .paymentIntentId;
    const providerEvent = Object.freeze({
      amountMinor: 12_500,
      currency: "USD",
      eventId: "payment-provider-callback-captured",
      intentKind: "PAYMENT" as const,
      kind: "CAPTURED" as const,
      organizationId: context.organizationId,
      providerReference: "refpay_callback_ingress",
      providerSequence: 2,
      reserbaseIntentId: paymentIntentId,
    });
    const webhookSecret = "reference-callback-secret";
    const body = Buffer.from(JSON.stringify(providerEvent));
    const provider = payments.createReferencePaymentProvider({
      webhookSecret,
    });
    const ingress = createPaymentProviderCallbackIngress({
      attemptLimit: 8,
      authorization,
      outbox: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
      provider,
      servicePrincipalId,
    });

    const accepted = await ingress.accept({
      body,
      signature: createHmac("sha256", webhookSecret).update(body).digest("hex"),
    });
    await expect(ingress.accept({
      body,
      signature: createHmac("sha256", webhookSecret).update(body).digest("hex"),
    })).resolves.toEqual(accepted);
    expect(accepted).toMatchObject({
      eventId: providerEvent.eventId,
      jobId: PAYMENT_PROVIDER_CALLBACK_JOB_ID,
      state: "AVAILABLE",
    });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({
      eventId: providerEvent.eventId,
    })).resolves.toBe(1);

    await expect(createJobRunner({
      outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
      registry: createJobRegistry([
        createPaymentProviderCallbackReconciliationHandler({
          authorization,
          dataSource,
          servicePrincipalId,
        }),
      ]),
    }).runOnce({
      jobId: PAYMENT_PROVIDER_CALLBACK_JOB_ID,
      batchSize: 1,
      attemptLimit: 8,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 30,
      leaseOwner: "payment-callback-worker",
    })).resolves.toMatchObject({
      claimed: 1,
      retried: 0,
      succeeded: 1,
    });
    await expect(dataSource.getRepository("ReserbasePaymentIntent")
      .findOneByOrFail({ paymentIntentId }))
      .resolves.toMatchObject({
        state: "CAPTURED",
        lastProviderEventId: providerEvent.eventId,
        lastProviderSequence: 2,
      });
    await expect(dataSource.getRepository("ReserbaseAuditEntry").findOneByOrFail({
      action: "payment.captured",
      actorPrincipalId: servicePrincipalId,
    })).resolves.toMatchObject({
      targetId: paymentIntentId,
      changeSummary: JSON.stringify({
        operationId: "paymentIntent.reconcile",
      }),
    });
  });

  test("cancels a pending provider intent without satisfying payment", async () => {
    const { context, dataSource } = await fixture();
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-cancel-create",
    });
    const paymentIntentId = (created.payload as { paymentIntentId: string }).paymentIntentId;
    const provider = createTestPaymentProvider({
      scenarios: { [paymentIntentId]: "PENDING" },
    });
    await expect(runner(dataSource, provider, "payment-cancel-create"))
      .resolves.toMatchObject({ succeeded: 1 });

    await expect(service.paymentIntent.cancel(context, {
      paymentIntentId,
      idempotencyKey: "payment-cancel-key",
    })).resolves.toMatchObject({ payload: { state: "CANCEL_PENDING" } });
    await expect(runner(dataSource, provider, "payment-cancel-dispatch"))
      .resolves.toMatchObject({ succeeded: 1 });
    await expect(dataSource.getRepository("ReserbasePaymentIntent").findOneByOrFail({
      paymentIntentId,
    })).resolves.toMatchObject({ state: "CANCELLED" });
    await expect(dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
      bookingId: "booking-payment-saga",
    })).resolves.toMatchObject({
      status: "PENDING",
      unmetRequirements: JSON.stringify(["approval", "payment"]),
    });
  });

  test("keeps booking and inventory truth unchanged when a refund fails", async () => {
    const { context, dataSource } = await fixture();
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-refund-failure-create",
    });
    const paymentIntentId = (created.payload as { paymentIntentId: string }).paymentIntentId;
    const reference = createTestPaymentProvider();
    const provider: core.PaymentProvider = Object.freeze({
      ...reference,
      async refund(
        input: Parameters<core.PaymentProvider["refund"]>[0],
      ) {
        return Object.freeze({
          kind: "FAILED" as const,
          providerReference: `refrefund_failed_${input.refundIntentId}`,
          providerSequence: 1,
          simulation: true,
        });
      },
    });
    await runner(dataSource, provider, "payment-refund-failure-capture");
    const bookingBefore = await dataSource.getRepository("ReserbaseBooking")
      .findOneByOrFail({ bookingId: "booking-payment-saga" });
    const guardsBefore = await dataSource.getRepository("ReserbaseInventoryGuard").find();

    const refund = await service.refundIntent.createPartial(context, {
      paymentIntentId,
      amountMinor: 2_500,
      idempotencyKey: "refund-failure-key",
    });
    const refundIntentId = (refund.payload as { refundIntentId: string }).refundIntentId;
    await expect(runner(dataSource, provider, "payment-refund-failure"))
      .resolves.toMatchObject({ succeeded: 1 });
    await expect(dataSource.getRepository("ReserbaseRefundIntent").findOneByOrFail({
      refundIntentId,
    })).resolves.toMatchObject({ state: "FAILED" });
    await expect(dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
      bookingId: "booking-payment-saga",
    })).resolves.toMatchObject({
      status: bookingBefore.status,
      unmetRequirements: bookingBefore.unmetRequirements,
    });
    await expect(dataSource.getRepository("ReserbaseInventoryGuard").find())
      .resolves.toEqual(guardsBefore);
  });

  test("creates one full refund from a committed booking rejection event", async () => {
    const { context, dataSource } = await fixture();
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-rejection-create",
    });
    const provider = createTestPaymentProvider();
    await runner(dataSource, provider, "payment-rejection-capture");
    const effect = createPaymentRefundDeliveryEffect({
      actorPrincipalId: "customer",
      dataSource,
    });
    const event = Object.freeze({
      schemaVersion: 1,
      eventId: "booking-rejected-event",
      eventType: "booking.rejected",
      scope: { kind: "ORGANIZATION" as const, organizationId: context.organizationId },
      aggregate: { type: "booking", id: "booking-payment-saga" },
      payload: { status: "REJECTED" },
      jobId: "delivery.booking-domain-event",
      attemptLimit: 8,
      occurredAt: "2026-07-29T00:00:00.000Z",
      availableAt: "2026-07-29T00:00:00.000Z",
      createdAt: "2026-07-29T00:00:00.000Z",
      state: "LEASED" as const,
      attemptCount: 1,
      cycleAttemptCount: 1,
      leaseOwner: "payment-refund-effect",
      leaseToken: "payment-refund-effect-token",
      leaseExpiresAt: "2026-07-29T00:01:00.000Z",
      completedAt: null,
      attemptNumber: 1,
    });
    const execution = Object.freeze({
      deadlineAt: "2026-07-29T00:01:00.000Z",
      signal: new AbortController().signal,
    });

    await effect.deliver(event, execution);
    await effect.deliver(event, execution);
    const refunds = await dataSource.getRepository("ReserbaseRefundIntent").find();
    expect(refunds).toMatchObject([{
      paymentIntentId: (created.payload as { paymentIntentId: string }).paymentIntentId,
      amountMinor: 12_500,
      mode: "FULL",
      state: "DISPATCH_PENDING",
    }]);
  });
});
