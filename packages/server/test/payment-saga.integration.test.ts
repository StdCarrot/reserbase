import { createHash, createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as core from "@reserbase/core";
import * as typeormAdapter from "@reserbase/typeorm";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import * as payments from "../../payments/src/index.js";
import type { RegisteredJob } from "../src/jobs/job-registry.js";
import { bindAuthorizedCoreOperation } from "../src/operations/bind-authorized-core-operation.js";
import { createRejectedBookingRefundRecoveryEffect } from "../src/payments/payment-service.js";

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
  createReserbaseServer,
} from "../src/index.js";

import { startLoopbackPaymentProvider } from "./fixtures/loopback-payment-provider.js";

const openDataSources = new Set<DataSource>();

function transportFailure() {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error("connection reset"), { code: "ECONNRESET" }),
  });
}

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

async function openPaymentSagaDatabase(database: string) {
  const namespace = typeormAdapter.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: "payment_saga_",
  });
  const configuration = typeormAdapter.createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database,
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  return dataSource;
}

async function fixture(options: Readonly<{
  database?: string;
  paymentTiming?: "BEFORE_APPROVAL" | "AFTER_APPROVAL";
  hold?: true;
}> = {}) {
  const dataSource = await openPaymentSagaDatabase(options.database ?? ":memory:");
  await dataSource.runMigrations();
  const context = core.requireOrganizationContext({
    principal: { kind: "principal", principalId: "customer" },
    organizationId: "organization-a",
    locale: "en",
    timeZone: "UTC",
    permissions: [
      { permissionId: "reserbase.payment.create" },
      { permissionId: "reserbase.payment.manage" },
      { permissionId: "reserbase.refund.manage" },
    ],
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
  await tenancy.memberships.insert(context, {
    membershipId: "financial-test-membership",
    principalId: "customer",
    roles: ["ORG_ADMIN"],
    assignedScopeNodeIds: [],
    permissionIds: ["reserbase.payment.create", "reserbase.payment.manage", "reserbase.refund.manage"],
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
  const now = await typeormAdapter.readDatabaseTime(dataSource.manager);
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
      holdExpiresInstant: options.hold ? new Date(now.getTime() + 60_000).toISOString() : null,
      externalIdentifiers: {},
      metadata: {},
      createdInstant: options.hold ? now.toISOString() : "2026-07-29T00:00:00.000Z",
      allocations: [],
    },
  });
  return { context, dataSource };
}

async function expireFixtureHold(dataSource: DataSource, context: core.TrustedOrganizationContext, swept = false) {
  const bookingId = "booking-payment-saga";
  const now = await typeormAdapter.readDatabaseTime(dataSource.manager);
  await dataSource.getRepository("ReserbaseBooking").update({ bookingId }, {
    holdExpiresAt: new Date(now.getTime() - 60_000),
    createdAt: new Date(now.getTime() - 120_000),
  });
  if (swept) {
    await typeormAdapter.runTypeOrmBookingTransitionTransaction(dataSource, async (manager) => {
      const bookings = typeormAdapter.createTypeOrmBookingTransitionRepository(dataSource, manager);
      const booking = await bookings.findById(context, bookingId);
      await bookings.apply(context, core.expireBookingHold(booking!, now.toISOString()));
    });
  }
  return now;
}

function runPaymentJob(
  dataSource: DataSource,
  handler: RegisteredJob,
  leaseOwner: string,
  attemptLimit = 8,
) {
  return createJobRunner({
    outboxStore: typeormAdapter.createTypeOrmOutboxRepository(dataSource),
    registry: createJobRegistry([handler]),
  }).runOnce({
    jobId: handler.jobId,
    batchSize: 1,
    attemptLimit,
    deadlineMilliseconds: 5_000,
    leaseDurationSeconds: 30,
    leaseOwner,
  });
}

function runner(
  dataSource: DataSource,
  provider: core.PaymentProvider,
  leaseOwner = "payment-worker",
  attemptLimit = 8,
) {
  return runPaymentJob(dataSource, createPaymentProviderDispatchHandler({
    actorPrincipalId: "customer",
    dataSource,
    provider,
  }), leaseOwner, attemptLimit);
}

type CallbackAuthority = Readonly<{
  membershipOrganizationId?: string;
  permissionIds: readonly string[];
  roles: readonly core.OrganizationRole[];
  state: core.OrganizationMembershipState;
}>;

type CallbackScenario = Awaited<ReturnType<typeof callbackScenario>>;

async function callbackScenario(input: Readonly<{
  authority: CallbackAuthority | null;
  eventId: string;
  intentKind?: "PAYMENT" | "REFUND";
}>) {
  const { context, dataSource } = await fixture();
  const intentKind = input.intentKind ?? "PAYMENT";
  const servicePrincipalId = "payment-callback-service";
  const membershipId = "payment-callback-service-membership";
  const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: servicePrincipalId,
    kind: "principal",
  });
  if (input.authority !== null) {
    const membershipOrganizationId = input.authority.membershipOrganizationId
      ?? context.organizationId;
    if (membershipOrganizationId !== context.organizationId) {
      await tenancy.systemOrganizations.insert({
        organizationId: membershipOrganizationId,
        displayName: "Callback authority organization",
        state: "ACTIVE",
      });
    }
    const membershipContext = core.requireOrganizationContext({
      principal: { kind: "principal", principalId: servicePrincipalId },
      organizationId: membershipOrganizationId,
      locale: "en",
      timeZone: "UTC",
      permissions: input.authority.permissionIds.map((permissionId) => ({
        permissionId,
      })),
      requestId: `seed-${input.eventId}`,
    });
    await tenancy.memberships.insert(membershipContext, {
      membershipId,
      principalId: servicePrincipalId,
      roles: input.authority.roles,
      assignedScopeNodeIds: [],
      permissionIds: input.authority.permissionIds,
      state: input.authority.state,
    });
  }

  const saga = createPaymentSagaService({ dataSource });
  const payment = await saga.paymentIntent.create(context, {
    bookingId: "booking-payment-saga",
    idempotencyKey: `create-${input.eventId}`,
  });
  const paymentIntentId = (
    payment.payload as Readonly<{ paymentIntentId: string }>
  ).paymentIntentId;
  let intentId = paymentIntentId;
  let event: core.PaymentProviderEvent;
  if (intentKind === "PAYMENT") {
    event = Object.freeze({
      amountMinor: 12_500,
      currency: "USD",
      eventId: input.eventId,
      intentKind: "PAYMENT",
      kind: "CAPTURED",
      organizationId: context.organizationId,
      providerReference: `provider-${input.eventId}`,
      providerSequence: 1,
      reserbaseIntentId: paymentIntentId,
    });
  } else {
    await saga.reconcileProviderEvent(context, Object.freeze({
      amountMinor: 12_500,
      currency: "USD",
      eventId: `captured-${input.eventId}`,
      intentKind: "PAYMENT",
      kind: "CAPTURED",
      organizationId: context.organizationId,
      providerReference: `payment-provider-${input.eventId}`,
      providerSequence: 1,
      reserbaseIntentId: paymentIntentId,
    }));
    const refund = await saga.refundIntent.createFull(context, {
      paymentIntentId,
      idempotencyKey: `refund-${input.eventId}`,
    });
    intentId = (
      refund.payload as Readonly<{ refundIntentId: string }>
    ).refundIntentId;
    event = Object.freeze({
      amountMinor: 12_500,
      currency: "USD",
      eventId: input.eventId,
      intentKind: "REFUND",
      kind: "SUCCEEDED",
      organizationId: context.organizationId,
      providerReference: `refund-provider-${input.eventId}`,
      providerSequence: 1,
      reserbaseIntentId: intentId,
    });
  }
  const webhookSecret = `webhook-secret-${input.eventId}`;
  const body = Buffer.from(JSON.stringify(event));
  const authorization = createPublicAuthorizationService({
    state: typeormAdapter.createTypeOrmPublicAuthorizationStateRepository(
      dataSource,
    ),
  });
  const outbox = typeormAdapter.createTypeOrmOutboxRepository(dataSource);
  const ingress = createPaymentProviderCallbackIngress({
    attemptLimit: 8,
    authorization,
    outbox,
    provider: payments.createReferencePaymentProvider({ webhookSecret }),
    servicePrincipalId,
  });
  return Object.freeze({
    authorization,
    body,
    context,
    dataSource,
    event,
    ingress,
    intentId,
    intentKind,
    membershipId,
    outbox,
    servicePrincipalId,
    signature: createHmac("sha256", webhookSecret).update(body).digest("hex"),
    tenancy,
    webhookSecret,
  });
}

async function callbackIntentSnapshot(scenario: CallbackScenario) {
  const repository = scenario.dataSource.getRepository(
    scenario.intentKind === "PAYMENT"
      ? "ReserbasePaymentIntent"
      : "ReserbaseRefundIntent",
  );
  const intent = await repository.findOneByOrFail(
    scenario.intentKind === "PAYMENT"
      ? { paymentIntentId: scenario.intentId }
      : { refundIntentId: scenario.intentId },
  );
  return Object.freeze({
    lastProviderEventId: intent.lastProviderEventId,
    lastProviderSequence: intent.lastProviderSequence,
    providerReference: intent.providerReference,
    state: intent.state,
  });
}

async function callbackSuccessAuditCount(scenario: CallbackScenario) {
  return scenario.dataSource.getRepository("ReserbaseAuditEntry").countBy({
    action: scenario.intentKind === "PAYMENT"
      ? "payment.captured"
      : "refund.succeeded",
    actorPrincipalId: scenario.servicePrincipalId,
    targetId: scenario.intentId,
  });
}

async function expectCallbackIngressAuthorizationDenied(
  scenario: CallbackScenario,
) {
  const before = await callbackIntentSnapshot(scenario);
  await expect(scenario.ingress.accept({
    body: scenario.body,
    signature: scenario.signature,
  })).rejects.toMatchObject({
    code: "AUTHORIZATION_DENIED",
    message: "The public operation is not authorized.",
  });
  await expect(scenario.dataSource.getRepository("ReserbaseOutboxRecord")
    .countBy({ jobId: PAYMENT_PROVIDER_CALLBACK_JOB_ID })).resolves.toBe(0);
  await expect(callbackIntentSnapshot(scenario)).resolves.toEqual(before);
  await expect(callbackSuccessAuditCount(scenario)).resolves.toBe(0);
}

describe("payment saga", () => {
  test.each(["PAYMENT", "REFUND"] as const)("recovers a %s committed over HTTP before acknowledgement", async (intentKind) => {
    const directory = await mkdtemp(join(tmpdir(), "reserbase-payment-recovery-"));
    const database = join(directory, "reserbase.sqlite");
    const providerConfig = {
      ledgerPath: join(directory, "provider.jsonl"),
      dropAcknowledgement: intentKind,
      signingKey: "synthetic-loopback-callback-key",
    };
    let provider: Awaited<ReturnType<typeof startLoopbackPaymentProvider>> | undefined;
    let currentDataSource: DataSource | undefined;
    try {
      const { context, dataSource } = await fixture({ database });
      currentDataSource = dataSource;
      provider = await startLoopbackPaymentProvider(providerConfig);
      const saga = createPaymentSagaService({ dataSource });
      const paymentRequest = { bookingId: "booking-payment-saga", idempotencyKey: "payment-over-http" };
      const payment = await saga.paymentIntent.create(context, paymentRequest);
      const { paymentIntentId } = payment.payload as { paymentIntentId: string };
      const refundRequest = {
        paymentIntentId,
        idempotencyKey: "refund-over-http",
        amountMinor: 2_500,
      };
      let refund: core.ApplicationResult | undefined;
      let intentId = paymentIntentId;
      let expectedRequest: core.PaymentProviderCreateInput | core.PaymentProviderRefundInput = {
        organizationId: context.organizationId,
        paymentIntentId,
        amountMinor: 12_500,
        currency: "USD",
      };
      if (intentKind === "REFUND") {
        await expect(runner(dataSource, provider.provider)).resolves.toMatchObject({ succeeded: 1 });
        refund = await saga.refundIntent.createPartial(context, refundRequest);
        const { refundIntentId } = refund.payload as { refundIntentId: string };
        intentId = refundIntentId;
        expectedRequest = {
          ...expectedRequest,
          refundIntentId,
          amountMinor: refundRequest.amountMinor,
          mode: "PARTIAL",
          providerReference: provider.readLedger()[0].event.providerReference,
        };
      }
      const scope = core.createOrganizationOperationScope(context);
      const findIntent = (source: DataSource) => {
        const repository = typeormAdapter.createTypeOrmPaymentRepository(source);
        return intentKind === "PAYMENT"
          ? repository.findPayment(scope, intentId)
          : repository.findRefund(scope, intentId);
      };
      const work = { aggregateId: intentId, jobId: PAYMENT_PROVIDER_JOB_ID };
      await expect(runner(dataSource, provider.provider, "before-restart"))
        .resolves.toMatchObject({ retried: 1, succeeded: 0, deadLettered: 0 });
      expect(provider.requests.at(-1)).toEqual(expectedRequest);
      const ledger = provider.readLedger();
      expect(ledger).toHaveLength(intentKind === "PAYMENT" ? 1 : 2);
      const committed = ledger.at(-1)!;
      expect(committed).toMatchObject({
        input: expectedRequest,
        event: { reserbaseIntentId: intentId, intentKind, providerSequence: 1 },
      });
      await expect(findIntent(dataSource)).resolves.toMatchObject({
        state: "RECONCILING", providerReference: null, lastProviderSequence: 0,
      });

      await provider.close();
      await dataSource.destroy();
      provider = await startLoopbackPaymentProvider(providerConfig);
      const restarted = await openPaymentSagaDatabase(database);
      currentDataSource = restarted;
      const restartedSaga = createPaymentSagaService({ dataSource: restarted });
      await expect(restartedSaga.paymentIntent.create(context, paymentRequest)).resolves.toEqual(payment);
      if (refund) {
        await expect(restartedSaga.refundIntent.createPartial(context, refundRequest)).resolves.toEqual(refund);
      }
      await expect(findIntent(restarted)).resolves.toMatchObject({ state: "RECONCILING" });
      const outboxRecords = restarted.getRepository("ReserbaseOutboxRecord");
      await expect(outboxRecords.findOneByOrFail(work)).resolves.toMatchObject({
        attemptCount: 1, state: "AVAILABLE",
      });
      // Make the persisted retry due without waiting for its backoff.
      await outboxRecords.update(work, { availableAt: new Date(0) });
      await expect(runner(restarted, provider.provider, "after-restart"))
        .resolves.toMatchObject({ succeeded: 1, retried: 0 });
      expect(provider.requests).toEqual([expectedRequest]);
      expect(provider.readLedger()).toEqual(ledger);
      const recovered = await findIntent(restarted);
      expect(recovered).toMatchObject({
        state: intentKind === "PAYMENT" ? "CAPTURED" : "SUCCEEDED",
        providerReference: committed.event.providerReference,
        lastProviderSequence: 1,
      });
      await expect(outboxRecords.findOneByOrFail(work)).resolves.toMatchObject({
        attemptCount: 2, state: "COMPLETED",
      });

      const servicePrincipalId = "payment-callback-service";
      await restarted.getRepository("ReserbasePrincipal").insert({ principalId: servicePrincipalId, kind: "principal" });
      await typeormAdapter.createTypeOrmTenancyRepositories(restarted).memberships.insert(context, {
        membershipId: "loopback-callback-membership",
        principalId: servicePrincipalId,
        roles: ["ORG_ADMIN"],
        assignedScopeNodeIds: [],
        permissionIds: [intentKind === "PAYMENT" ? "reserbase.payment.manage" : "reserbase.refund.manage"],
        state: "ACTIVE",
      });
      const authorization = createPublicAuthorizationService({
        state: typeormAdapter.createTypeOrmPublicAuthorizationStateRepository(restarted),
      });
      const outbox = typeormAdapter.createTypeOrmOutboxRepository(restarted);
      const ingress = createPaymentProviderCallbackIngress({
        attemptLimit: 8, authorization, outbox, provider: provider.provider, servicePrincipalId,
      });
      const callback = provider.callback(committed.event);
      const accepted = await ingress.accept(callback);
      await expect(ingress.accept(callback)).resolves.toEqual(accepted);
      await expect(outboxRecords.countBy({ jobId: PAYMENT_PROVIDER_CALLBACK_JOB_ID })).resolves.toBe(1);
      const handler = createPaymentProviderCallbackReconciliationHandler({
        authorization, dataSource: restarted, servicePrincipalId,
      });
      await expect(runPaymentJob(restarted, handler, "loopback-callback-worker"))
        .resolves.toMatchObject({ claimed: 1, succeeded: 1 });
      await expect(findIntent(restarted)).resolves.toEqual(recovered);
      const audit = restarted.getRepository("ReserbaseAuditEntry");
      await expect(audit.countBy({ targetId: intentId, action: `${intentKind.toLowerCase()}.reconciling` }))
        .resolves.toBe(1);
      await expect(audit.countBy({ targetId: intentId, action: intentKind === "PAYMENT" ? "payment.captured" : "refund.succeeded" }))
        .resolves.toBe(1);
      await expect(restarted.getRepository("ReserbaseBooking").findOneByOrFail({ bookingId: paymentRequest.bookingId }))
        .resolves.toMatchObject({ status: "PENDING", unmetRequirements: JSON.stringify(["approval"]) });
      if (intentKind === "REFUND") {
        await expect(typeormAdapter.createTypeOrmPaymentRepository(restarted).remainingRefundableAmount(scope, paymentIntentId))
          .resolves.toBe(10_000);
      }
    } finally {
      await provider?.close();
      if (currentDataSource?.isInitialized) await currentDataSource.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.each([false, true])("keeps the receipt for an expired hold and skips an unstarted charge (swept: %s)", async (swept) => {
    const { context, dataSource } = await fixture({ hold: true });
    const service = createPaymentSagaService({ dataSource });
    const bookingId = "booking-payment-saga";
    const request = { bookingId, idempotencyKey: "live-hold-payment" };
    const receipt = await service.paymentIntent.create(context, request);
    const { paymentIntentId } = receipt.payload as { paymentIntentId: string };
    await expireFixtureHold(dataSource, context, swept);
    await expect(service.paymentIntent.create(context, { bookingId, idempotencyKey: "expired-hold-payment" }))
      .rejects.toMatchObject({ code: "PAYMENT_NOT_REQUIRED" });
    const reference = createTestPaymentProvider();
    let providerCalls = 0;
    const provider: core.PaymentProvider = {
      ...reference,
      async createIntent(input, options) {
        providerCalls += 1;
        return reference.createIntent(input, options);
      },
    };
    await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
    expect(providerCalls).toBe(0);
    await expect(dataSource.getRepository("ReserbasePaymentIntent").findOneByOrFail({ paymentIntentId }))
      .resolves.toMatchObject({ state: "CANCELLED", providerReference: null, lastProviderSequence: 0 });
    await expect(service.paymentIntent.create(context, request)).resolves.toEqual(receipt);
    await expect(dataSource.getRepository("ReserbaseAuditEntry").countBy({
      targetId: paymentIntentId,
      action: "payment.cancelled",
    })).resolves.toBe(1);
  });

  test("rejects the first payment request on an unswept expired hold", async () => {
    const { context, dataSource } = await fixture({ hold: true });
    const bookingId = "booking-payment-saga";
    await expireFixtureHold(dataSource, context);
    await expect(createPaymentSagaService({ dataSource }).paymentIntent.create(context, {
      bookingId, idempotencyKey: "first-expired-hold-payment",
    })).rejects.toMatchObject({ code: "PAYMENT_NOT_REQUIRED" });
    await expect(dataSource.getRepository("ReserbasePaymentIntent").count()).resolves.toBe(0);
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({ jobId: PAYMENT_PROVIDER_JOB_ID }))
      .resolves.toBe(0);
  });

  test.each(["provider timeout", "transport failure"] as const)("reconciles capture after hold expiry and a %s without a second create call", async (failure) => {
    const { context, dataSource } = await fixture({ hold: true });
    const bookingId = "booking-payment-saga";
    const service = createPaymentSagaService({ dataSource });
    const receipt = await service.paymentIntent.create(context, { bookingId, idempotencyKey: "timed-out-hold-payment" });
    const { paymentIntentId } = receipt.payload as { paymentIntentId: string };
    const reference = createTestPaymentProvider({ scenarios: { [paymentIntentId]: "TIMEOUT_AFTER_CAPTURE" } });
    let providerCreates = 0;
    const reconciliations: core.PaymentProviderReconcileInput[] = [];
    const provider: core.PaymentProvider = {
      ...reference,
      async createIntent(input, options) {
        providerCreates += 1;
        try {
          return await reference.createIntent(input, options);
        } catch (error) {
          if (failure === "transport failure") throw transportFailure();
          throw error;
        }
      },
      reconcilePayment(input, options) {
        reconciliations.push(input);
        return reference.reconcilePayment(input, options);
      },
    };
    await expect(runner(dataSource, provider)).resolves.toMatchObject({ retried: 1 });
    const now = await expireFixtureHold(dataSource, context);
    const bookings = dataSource.getRepository("ReserbaseBooking");
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { aggregateId: paymentIntentId },
      { availableAt: new Date(now.getTime() - 1_000) },
    );
    await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
    expect(providerCreates).toBe(1);
    expect(reconciliations).toEqual([{
      organizationId: context.organizationId, paymentIntentId, providerReference: null,
    }]);
    await expect(dataSource.getRepository("ReserbasePaymentIntent").findOneByOrFail({ paymentIntentId }))
      .resolves.toMatchObject({ state: "CAPTURED" });
    await expect(bookings.findOneByOrFail({ bookingId })).resolves.toMatchObject({
      status: "HOLD", unmetRequirements: JSON.stringify(["approval", "payment"]),
    });
    await expect(dataSource.getRepository("ReserbaseAuditEntry").countBy({
      targetId: paymentIntentId,
      action: "payment.reconciling",
    })).resolves.toBe(1);
  });

  test.each([false, true])("reconciles an expired hold after a create lease is lost (provider recorded capture: %s)", async (captured) => {
    const { context, dataSource } = await fixture({ hold: true });
    const receipt = await createPaymentSagaService({ dataSource }).paymentIntent.create(context, {
      bookingId: "booking-payment-saga", idempotencyKey: "interrupted-hold-payment",
    });
    const { paymentIntentId } = receipt.payload as { paymentIntentId: string };
    const outbox = typeormAdapter.createTypeOrmOutboxRepository(dataSource);
    const [claimed] = await outbox.claim({
      jobId: PAYMENT_PROVIDER_JOB_ID,
      leaseOwner: "interrupted-payment-worker",
      leaseDurationSeconds: 30,
      batchSize: 1,
      attemptLimit: 8,
    });
    expect(claimed).toMatchObject({ attemptNumber: 1 });
    const reference = payments.createReferencePaymentProvider();
    if (captured) await reference.createIntent({
      organizationId: context.organizationId,
      paymentIntentId,
      amountMinor: 12_500,
      currency: "USD",
    }, {});
    const now = await expireFixtureHold(dataSource, context);
    await dataSource.getRepository("ReserbaseOutboxRecord").update({ eventId: claimed!.eventId }, {
      leaseExpiresAt: new Date(now.getTime() - 1_000),
    });
    let providerCreates = 0;
    const provider: core.PaymentProvider = {
      ...reference,
      async createIntent(input, options) {
        providerCreates += 1;
        return reference.createIntent(input, options);
      },
    };
    await expect(runner(dataSource, provider)).resolves.toMatchObject(captured ? { succeeded: 1 } : { retried: 1 });
    expect(providerCreates).toBe(0);
    await expect(dataSource.getRepository("ReserbasePaymentIntent").findOneByOrFail({ paymentIntentId }))
      .resolves.toMatchObject({ state: captured ? "CAPTURED" : "RECONCILING" });
  });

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

  test("samples the age of an unresolved payment and clears it after reconciliation", async () => {
    const { context, dataSource } = await fixture();
    const created = await createPaymentSagaService({ dataSource }).paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "diagnostics-payment",
    });
    const { paymentIntentId } = created.payload as { paymentIntentId: string };
    const now = await typeormAdapter.readDatabaseTime(dataSource.manager);
    await dataSource.getRepository("ReserbasePaymentIntent").update(
      { paymentIntentId },
      { createdAt: new Date(now.getTime() - 90_000) },
    );
    const provider = createTestPaymentProvider({
      scenarios: { [paymentIntentId]: "TIMEOUT_AFTER_CAPTURE" },
    });
    const probe = { async check() { return { components: [] }; } };
    const samples: Array<{ name: string; value: number }> = [];
    const server = createReserbaseServer({
      core: core.createReserbase({
        authAdapter: {
          managementCapabilities: [],
          async resolve() { return { principal: { kind: "anonymous" }, permissions: [] }; },
          async revokeSession() {},
        },
        requestEnvironment: {
          async resolve() { return { requestId: "test", timeZone: "UTC", locale: "en" }; },
        },
        healthProbe: probe,
        readinessProbe: probe,
      }),
      diagnostics: {
        metrics(sample: { name: string; value: number }) { samples.push(sample); },
      },
      dataSource,
      jobExecution: {
        delivery: {
          outboxStore: typeormAdapter.createTypeOrmOutboxRepository,
          registry: createJobRegistry([createPaymentProviderDispatchHandler({
            actorPrincipalId: "customer",
            dataSource,
            provider,
          })]),
        },
      },
    });
    const runJob = () => server.jobExecution!.runOnce({
      kind: "DELIVERY_OUTBOX",
      jobId: PAYMENT_PROVIDER_JOB_ID,
      batchSize: 1,
      attemptLimit: 8,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 30,
      leaseOwner: "payment-diagnostics",
    });
    await expect(runJob()).resolves.toMatchObject({ claimed: 1, retried: 1 });
    const ages = () => samples.filter(({ name }) => name === "payment.reconciliation_age")
      .map(({ value }) => value);
    expect(ages()).toHaveLength(1);
    expect(ages()[0]).toBeGreaterThanOrEqual(90_000);
    await dataSource.getRepository("ReserbaseOutboxRecord").update(
      { aggregateId: paymentIntentId },
      { availableAt: new Date("2000-01-01T00:00:00.000Z") },
    );
    await expect(runJob()).resolves.toMatchObject({ claimed: 1, succeeded: 1 });
    expect(ages().slice(1)).toEqual([0]);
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
    await expect(service.refundIntent.createFull(context, {
      paymentIntentId,
      idempotencyKey: "refund-full-key",
    })).resolves.toEqual(full);
    await expect(service.refundIntent.createFull(context, {
      paymentIntentId: "different-payment",
      idempotencyKey: "refund-full-key",
    })).rejects.toMatchObject({ code: "PAYMENT_INTENT_NOT_FOUND" });
    const legacyFingerprint = createHash("sha256").update(JSON.stringify({
      amountMinor: 10_000,
      idempotencyKey: "refund-full-key",
      mode: "FULL",
      operationId: "refundIntent.createFull",
      paymentIntentId,
    })).digest("hex");
    await dataSource.getRepository("ReserbaseIdempotencyRecord").update({
      organizationId: context.organizationId,
      operation: "refundIntent.createFull",
    }, { requestFingerprint: legacyFingerprint });
    await expect(service.refundIntent.createFull(context, {
      paymentIntentId,
      idempotencyKey: "refund-full-key",
    })).resolves.toEqual(full);
    await expect(dataSource.getRepository("ReserbaseRefundIntent").find())
      .resolves.toMatchObject([
        { state: "SUCCEEDED", amountMinor: 2_500 },
        { state: "SUCCEEDED", amountMinor: 10_000 },
      ]);
    await expect(dataSource.getRepository("ReserbaseBooking").findOneByOrFail({
      bookingId: "booking-payment-saga",
    })).resolves.toMatchObject({ status: "PENDING" });
  });

  test("keeps an unresolved refund reserved and reconciles through the same provider intent", async () => {
    const { context, dataSource } = await fixture();
    const saga = createPaymentSagaService({ dataSource });
    const payment = await saga.paymentIntent.create(context, {
      bookingId: "booking-payment-saga", idempotencyKey: "recover-refund-payment",
    });
    const { paymentIntentId } = payment.payload as { paymentIntentId: string };
    const provider = createTestPaymentProvider();
    await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
    const refund = await saga.refundIntent.createFull(context, {
      paymentIntentId, idempotencyKey: "recover-refund-create",
    });
    const { refundIntentId } = refund.payload as { refundIntentId: string };
    const lookupMiss = () => Object.assign(new Error("provider has no observation"), {
      code: "PROVIDER_INTENT_NOT_FOUND",
    });
    const dispatchIds: string[] = [];
    const recoveringProvider: core.PaymentProvider = {
      ...provider,
      async refund(input, options) {
        dispatchIds.push(input.refundIntentId);
        if (dispatchIds.length === 1) throw lookupMiss();
        return provider.refund(input, options);
      },
      async reconcileRefund() { throw lookupMiss(); },
    };
    await dataSource.getRepository("ReserbaseRefundIntent").update(
      { refundIntentId }, { createdAt: new Date(Date.now() - 60_000) },
    );
    const outbox = typeormAdapter.createTypeOrmOutboxRepository(dataSource);
    const pending = await outbox.readDiagnostics!(new AbortController().signal);
    expect(pending.oldestUnresolvedFinancialAgeMilliseconds?.refundDispatch)
      .toBeGreaterThanOrEqual(59_000);
    await expect(runner(dataSource, recoveringProvider)).resolves.toMatchObject({ retried: 1 });
    const repository = typeormAdapter.createTypeOrmPaymentRepository(dataSource);
    const scope = core.createOrganizationOperationScope(context);
    await expect(repository.findRefund(scope, refundIntentId))
      .resolves.toMatchObject({ state: "RECONCILING" });
    await expect(repository.remainingRefundableAmount(scope, paymentIntentId)).resolves.toBe(0);
    await saga.refundIntent.reconcile(context, { refundIntentId, idempotencyKey: "recover-refund-reconcile" });
    await expect(runner(dataSource, recoveringProvider)).resolves.toMatchObject({ succeeded: 1 });
    expect(dispatchIds).toEqual([refundIntentId, refundIntentId]);
    await expect(repository.findRefund(scope, refundIntentId))
      .resolves.toMatchObject({ state: "SUCCEEDED" });
    await expect(saga.reconcileProviderEvent(context, {
      organizationId: context.organizationId,
      eventId: "equivalent-refund-provider-notice",
      intentKind: "REFUND",
      reserbaseIntentId: refundIntentId,
      amountMinor: 12_500,
      currency: "USD",
      kind: "SUCCEEDED",
      providerReference: `testrefund_${refundIntentId}`,
      providerSequence: 1,
    })).resolves.toMatchObject({ payload: { state: "SUCCEEDED" } });
    await expect(dataSource.getRepository("ReserbaseAuditEntry").countBy({
      targetId: refundIntentId, action: "refund.succeeded",
    })).resolves.toBe(1);
  });

  test.each(["PAYMENT", "REFUND"] as const)("audits one %s reconciliation transition across duplicate and later pending results", async (intentKind) => {
    const { context, dataSource, event, intentId } = await callbackScenario({
      authority: null, intentKind, eventId: "pending-provider-outcome",
    });
    const saga = createPaymentSagaService({ dataSource });
    const pending = { ...event, kind: "PENDING" as const };
    const first = await saga.reconcileProviderEvent(context, pending);
    expect(first).toMatchObject({ payload: { state: "RECONCILING" } });
    await expect(saga.reconcileProviderEvent(context, pending)).resolves.toEqual(first);
    await expect(saga.reconcileProviderEvent(context, {
      ...pending, eventId: "later-pending", providerSequence: 2,
    })).resolves.toMatchObject({ payload: { state: "RECONCILING" } });
    await expect(dataSource.getRepository("ReserbaseAuditEntry").countBy({
      action: `${intentKind.toLowerCase()}.reconciling`,
      targetId: intentId,
    })).resolves.toBe(1);
  });

  test.each([
    ["PAYMENT", "provider timeout"],
    ["REFUND", "provider timeout"],
    ["PAYMENT", "transport failure"],
    ["REFUND", "transport failure"],
  ] as const)("keeps one %s reconciliation audit across %s retries", async (intentKind, failure) => {
    const { context, dataSource, intentId } = await callbackScenario({
      authority: null, intentKind, eventId: "repeated-provider-timeout",
    });
    const fail = async () => {
      if (failure === "provider timeout") throw new payments.PaymentProviderTimeoutError();
      throw transportFailure();
    };
    const attemptedIds: string[] = [];
    const provider: core.PaymentProvider = {
      ...createTestPaymentProvider(),
      createIntent(input) {
        attemptedIds.push(input.paymentIntentId);
        return fail();
      },
      refund(input) {
        attemptedIds.push(input.refundIntentId);
        return fail();
      },
    };
    if (intentKind === "REFUND") {
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
    }
    const audit = dataSource.getRepository("ReserbaseAuditEntry");
    const outbox = dataSource.getRepository("ReserbaseOutboxRecord");
    const scope = core.createOrganizationOperationScope(context);
    const repository = typeormAdapter.createTypeOrmPaymentRepository(dataSource);
    for (const expectedAttemptCount of [1, 2]) {
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ retried: 1 });
      await expect(outbox.findOneByOrFail({ aggregateId: intentId, jobId: PAYMENT_PROVIDER_JOB_ID }))
        .resolves.toMatchObject({ attemptCount: expectedAttemptCount });
      await expect(audit.countBy({
        action: `${intentKind.toLowerCase()}.reconciling`, targetId: intentId,
      })).resolves.toBe(1);
      await expect(intentKind === "PAYMENT"
        ? repository.findPayment(scope, intentId)
        : repository.findRefund(scope, intentId)).resolves.toMatchObject({ state: "RECONCILING" });
      await outbox.update({ aggregateId: intentId, jobId: PAYMENT_PROVIDER_JOB_ID }, {
        availableAt: new Date("2000-01-01T00:00:00.000Z"),
      });
    }
    expect(attemptedIds).toEqual([intentId, intentId]);
  });

  test.each([
    ["declined payment", "FAILED", { succeeded: 1 }, 1],
    ["rejected provider request", "DISPATCH_PENDING", { deadLettered: 1 }, 0],
  ] as const)("preserves the outcome of a %s", async (outcome, state, jobResult, failureAudits) => {
    const { context, dataSource } = await fixture();
    const { payload } = await createPaymentSagaService({ dataSource }).paymentIntent.create(context, {
      bookingId: "booking-payment-saga", idempotencyKey: "dispatch-outcome",
    });
    const { paymentIntentId } = payload as { paymentIntentId: string };
    const provider = createTestPaymentProvider({ scenarios: { [paymentIntentId]: "DECLINED" } });
    const dispatched = outcome === "declined payment" ? provider : {
      ...provider,
      async createIntent() {
        throw new payments.PaymentProviderContractError("PROVIDER_IDEMPOTENCY_CONFLICT", "Intent conflict.");
      },
    };
    await expect(runner(dataSource, dispatched)).resolves.toMatchObject(jobResult);
    await expect(dataSource.getRepository("ReserbasePaymentIntent").findOneByOrFail({ paymentIntentId }))
      .resolves.toMatchObject({ state });
    await expect(dataSource.getRepository("ReserbaseAuditEntry").countBy({
      targetId: paymentIntentId, action: "payment.failed",
    })).resolves.toBe(failureAudits);
  });

  test.each(["OWNER", "MANAGER"] as const)("authorizes %s payment create and cancel through the public binding and live transaction", async (role) => {
    const { context, dataSource } = await fixture();
    const tenancy = typeormAdapter.createTypeOrmTenancyRepositories(dataSource);
    const managerRequest: core.ReserbaseRequestContext = {
      principal: { kind: "principal", principalId: "financial-manager" },
      organizationId: context.organizationId,
      locale: "en",
      timeZone: "UTC",
      requestId: "scoped-manager-reconciliation",
      permissions: [{ permissionId: "reserbase.payment.manage" }],
    };
    const manager = core.requireOrganizationContext(managerRequest);
    await dataSource.getRepository("ReserbasePrincipal").insert({
      principalId: "financial-manager", kind: "principal",
    });
    await tenancy.scopeHierarchy.createScope(context, {
      displayName: "Manager district", scopeNodeId: "manager-district",
      parentScopeNodeId: null, kind: "LOCATION", state: "ACTIVE",
    });
    await tenancy.scopeHierarchy.moveScope(context, "location", "manager-district");
    await tenancy.memberships.insert(context, {
      membershipId: "financial-manager-membership",
      principalId: "financial-manager",
      roles: ["MANAGER"],
      assignedScopeNodeIds: ["manager-district"],
      permissionIds: ["reserbase.payment.manage"],
      state: "ACTIVE",
    });
    const saga = createPaymentSagaService({ dataSource });
    const authorization = createPublicAuthorizationService({
      state: typeormAdapter.createTypeOrmPublicAuthorizationStateRepository(dataSource),
    });
    const bind = (action: "create" | "cancel" | "reconcile") => (
      bindAuthorizedCoreOperation(authorization, `paymentIntent.${action}`, saga.paymentIntent[action])
    );
    const owner: core.ReserbaseRequestContext = {
      ...managerRequest, principal: context.principal,
      permissions: [{ permissionId: "reserbase.payment.create" }],
    };
    const actor = role === "MANAGER" ? managerRequest : owner;
    const creation = { context: actor, target: {}, arguments: [{
      bookingId: "booking-payment-saga", idempotencyKey: "authorized-payment-create",
    }] };
    const payment = await bind("create")(creation);
    await expect(bind("create")(creation)).resolves.toEqual(payment);
    const { paymentIntentId } = payment.payload as { paymentIntentId: string };
    const cancellation = { context: actor, target: {}, arguments: [{
      paymentIntentId, idempotencyKey: "authorized-payment-cancel",
    }] };
    const cancelled = await bind("cancel")(cancellation);
    expect(cancelled.payload).toMatchObject({ state: "CANCEL_PENDING" });
    await expect(bind("cancel")(cancellation)).resolves.toEqual(cancelled);
    const reconcile = { paymentIntentId, idempotencyKey: "scoped-manager-reconcile" };
    await expect(bind("reconcile")({ context: managerRequest, target: {}, arguments: [reconcile] }))
      .resolves.toMatchObject({ payload: { state: "CANCEL_PENDING" } });
    await tenancy.scopeHierarchy.moveScope(context, "location", null);
    if (role === "MANAGER") {
      await expect(bind("create")(creation)).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
      await expect(bind("cancel")(cancellation)).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
      await expect(saga.paymentIntent.create(manager, creation.arguments[0]))
        .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
      await expect(saga.paymentIntent.cancel(manager, cancellation.arguments[0]))
        .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    }
    await expect(saga.paymentIntent.reconcile(manager, reconcile))
      .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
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
      eventId: expect.stringMatching(/^[a-f0-9]{64}$/u),
      payload: providerEvent,
      jobId: PAYMENT_PROVIDER_CALLBACK_JOB_ID,
      state: "AVAILABLE",
    });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({
      eventId: accepted.eventId,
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

  test("denies a correctly signed callback when the service principal has no membership", async () => {
    const scenario = await callbackScenario({
      authority: null,
      eventId: "callback-without-membership",
    });

    await expectCallbackIngressAuthorizationDenied(scenario);
  });

  test("rejects malformed provider outcomes before they reserve a callback event ID", async () => {
    const scenario = await callbackScenario({
      authority: { roles: ["ORG_ADMIN"], permissionIds: ["reserbase.payment.manage"], state: "ACTIVE" },
      eventId: "callback-with-array-outcome",
    });
    const ingress = createPaymentProviderCallbackIngress({
      attemptLimit: 8,
      authorization: scenario.authorization,
      outbox: scenario.outbox,
      servicePrincipalId: scenario.servicePrincipalId,
      provider: {
        ...createTestPaymentProvider(),
        async verifyWebhook() {
          return { ...scenario.event, kind: ["CAPTURED"] } as unknown as core.PaymentProviderEvent;
        },
      },
    });
    const callback = { body: scenario.body, signature: scenario.signature };
    await expect(ingress.accept(callback)).rejects.toThrow("Payment provider callback event is invalid.");
    await expect(scenario.ingress.accept(callback)).resolves.toMatchObject({ providerEventId: scenario.event.eventId });
  });

  test("denies a correctly signed callback when the service membership is inactive", async () => {
    const scenario = await callbackScenario({
      authority: {
        permissionIds: ["reserbase.payment.manage"],
        roles: ["ORG_ADMIN"],
        state: "INACTIVE",
      },
      eventId: "callback-inactive-membership",
    });

    await expectCallbackIngressAuthorizationDenied(scenario);
  });

  test("denies a correctly signed payment callback without current payment permission", async () => {
    const scenario = await callbackScenario({
      authority: {
        permissionIds: ["reserbase.refund.manage"],
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      },
      eventId: "callback-missing-payment-permission",
    });

    await expectCallbackIngressAuthorizationDenied(scenario);
  });

  test("denies a correctly signed refund callback without current refund permission", async () => {
    const scenario = await callbackScenario({
      authority: {
        permissionIds: ["reserbase.payment.manage"],
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      },
      eventId: "callback-missing-refund-permission",
      intentKind: "REFUND",
    });

    await expectCallbackIngressAuthorizationDenied(scenario);
  });

  test("denies a correctly signed callback when the organization role is insufficient", async () => {
    const scenario = await callbackScenario({
      authority: {
        permissionIds: ["reserbase.payment.manage"],
        roles: ["CUSTOMER"],
        state: "ACTIVE",
      },
      eventId: "callback-insufficient-role",
    });

    await expectCallbackIngressAuthorizationDenied(scenario);
  });

  test("denies a correctly signed callback when authority belongs to another organization", async () => {
    const scenario = await callbackScenario({
      authority: {
        membershipOrganizationId: "organization-b",
        permissionIds: ["reserbase.payment.manage"],
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      },
      eventId: "callback-cross-organization-membership",
    });

    await expectCallbackIngressAuthorizationDenied(scenario);
  });

  test("denies a correctly signed callback after the service membership is revoked", async () => {
    const scenario = await callbackScenario({
      authority: {
        permissionIds: ["reserbase.payment.manage"],
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      },
      eventId: "callback-revoked-membership",
    });
    await scenario.tenancy.memberships.deactivate(
      scenario.context,
      scenario.membershipId,
    );

    await expectCallbackIngressAuthorizationDenied(scenario);
  });

  test("dead-letters an accepted callback when authority is revoked before reconciliation", async () => {
    const scenario = await callbackScenario({
      authority: {
        permissionIds: ["reserbase.payment.manage"],
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      },
      eventId: "callback-revoked-before-reconciliation",
    });
    const accepted = await scenario.ingress.accept({
      body: scenario.body,
      signature: scenario.signature,
    });
    const before = await callbackIntentSnapshot(scenario);
    await scenario.tenancy.memberships.deactivate(
      scenario.context,
      scenario.membershipId,
    );

    await expect(createJobRunner({
      outboxStore: scenario.outbox,
      registry: createJobRegistry([
        createPaymentProviderCallbackReconciliationHandler({
          authorization: scenario.authorization,
          dataSource: scenario.dataSource,
          servicePrincipalId: scenario.servicePrincipalId,
        }),
      ]),
    }).runOnce({
      jobId: PAYMENT_PROVIDER_CALLBACK_JOB_ID,
      batchSize: 1,
      attemptLimit: 8,
      deadlineMilliseconds: 5_000,
      leaseDurationSeconds: 30,
      leaseOwner: "revoked-callback-worker",
    })).resolves.toEqual({
      claimed: 1,
      deadLettered: 1,
      retried: 0,
      succeeded: 0,
      timedOut: false,
    });
    await expect(callbackIntentSnapshot(scenario)).resolves.toEqual(before);
    await expect(callbackSuccessAuditCount(scenario)).resolves.toBe(0);
    await expect(scenario.dataSource.getRepository("ReserbaseOutboxRecord")
      .findOneByOrFail({ eventId: accepted.eventId }))
      .resolves.toMatchObject({
        attemptCount: 1,
        state: "DEAD_LETTER",
      });
    const attempts = await scenario.outbox.listAttempts(
      accepted.eventId,
    );
    expect(attempts).toMatchObject([{
      classification: "PERMANENT",
      errorCode: "CLASSIFIED_PERMANENT_JOB_ERROR",
      errorMessage: "The job failed with a classified permanent error.",
      outcome: "DEAD_LETTER",
    }]);
    const attemptMetadata = JSON.stringify(attempts);
    expect(attemptMetadata).not.toContain(scenario.webhookSecret);
    expect(attemptMetadata).not.toContain(scenario.signature);
    expect(attemptMetadata).not.toContain(scenario.event.providerReference);
    expect(attemptMetadata).not.toContain(scenario.body.toString("utf8"));
  });

  test.each([false, true])(
    "records capture and refunds independently of booking delivery (capture first: %s)",
    async (captureFirst) => {
      const { context, dataSource } = await fixture();
      const service = createPaymentSagaService({ dataSource });
      const provider = createTestPaymentProvider();
      await typeormAdapter.createTypeOrmTenancyRepositories(dataSource).memberships.insert(context, {
        membershipId: "customer-management",
        principalId: "customer",
        roles: ["ORG_ADMIN"],
        assignedScopeNodeIds: [],
        permissionIds: ["reserbase.booking.reject"],
        state: "ACTIVE",
      });
      await service.paymentIntent.create(context, {
        bookingId: "booking-payment-saga",
        idempotencyKey: "capture-reject",
      });
      if (captureFirst) {
        await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
      }
      await createBookingService({ dataSource }).reject(context, {
        auditEntryId: "reject-with-payment",
        bookingId: "booking-payment-saga",
        idempotencyKey: "reject-with-payment",
        rejectedInstant: new Date().toISOString(),
      });
      if (!captureFirst) {
        await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
      }
      await expect(dataSource.getRepository("ReserbasePaymentIntent").find())
        .resolves.toMatchObject([{ state: "CAPTURED" }]);
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
      await expect(dataSource.getRepository("ReserbaseRefundIntent").find())
        .resolves.toMatchObject([{ state: "SUCCEEDED", amountMinor: 12_500 }]);
      await expect(dataSource.getRepository("ReserbaseBooking").find())
        .resolves.toMatchObject([{ status: "REJECTED" }]);
      await expect(dataSource.getRepository("ReserbaseOutboxRecord").findOneBy({
        eventType: "booking.rejected",
      })).resolves.toMatchObject({ state: "AVAILABLE" });
    },
  );

  test.each(["EXHAUSTED", "LEGACY_COMPLETED"] as const)(
    "resumes cancellation after delayed creation (%s earlier job)",
    async (priorJob) => {
      const { context, dataSource } = await fixture();
      const service = createPaymentSagaService({ dataSource });
      const created = await service.paymentIntent.create(context, {
        bookingId: "booking-payment-saga",
        idempotencyKey: "delayed-create",
      });
      const paymentIntentId = (created.payload as { paymentIntentId: string }).paymentIntentId;
      const provider = createTestPaymentProvider({ scenarios: { [paymentIntentId]: "PENDING" } });
      const work = dataSource.getRepository("ReserbaseOutboxRecord");
      const creation = await work.findOneByOrFail({ jobId: PAYMENT_PROVIDER_JOB_ID });
      await work.update(creation.eventId, { availableAt: new Date(Date.now() + 3_600_000) });
      await service.paymentIntent.cancel(context, {
        paymentIntentId,
        idempotencyKey: "cancel-while-creation-delayed",
      });
      if (priorJob === "EXHAUSTED") {
        await expect(runner(dataSource, {
          ...provider,
          async reconcilePayment() {
            throw Object.assign(new Error("provider intent not found"), { code: "PROVIDER_INTENT_NOT_FOUND" });
          },
        }, "first-cancel", 1)).resolves.toMatchObject({ deadLettered: 1 });
      } else {
        const outbox = typeormAdapter.createTypeOrmOutboxRepository(dataSource);
        const [claim] = await outbox.claim({
          jobId: PAYMENT_PROVIDER_JOB_ID,
          leaseOwner: "legacy-cancel",
          leaseDurationSeconds: 30,
          batchSize: 1,
          attemptLimit: 8,
        });
        await outbox.complete(claim!);
      }
      await work.update(creation.eventId, { availableAt: creation.occurredAt });
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
      await expect(dataSource.getRepository("ReserbasePaymentIntent").find())
        .resolves.toMatchObject([{ state: "CANCELLED" }]);
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ claimed: 0 });
    },
  );

  test("restores a legacy cancellation request before a pending provider result", async () => {
    const { context, dataSource } = await fixture();
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "legacy-cancel-create",
    });
    const paymentIntentId = (created.payload as { paymentIntentId: string }).paymentIntentId;
    const provider = createTestPaymentProvider({ scenarios: { [paymentIntentId]: "PENDING" } });
    await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
    await service.paymentIntent.cancel(context, { paymentIntentId, idempotencyKey: "legacy-cancel" });
    const intents = dataSource.getRepository("ReserbasePaymentIntent");
    await intents.update({ organizationId: context.organizationId, paymentIntentId }, {
      state: "RECONCILING",
    });
    await expect(runner(dataSource, {
      ...provider,
      async cancel(input) {
        return {
          kind: "PENDING",
          providerReference: input.providerReference,
          providerSequence: 2,
          simulation: true,
        };
      },
    })).resolves.toMatchObject({ retried: 1 });
    await expect(intents.find()).resolves.toMatchObject([{ state: "CANCEL_PENDING" }]);
  });

  test("cancels after discovering the reference of an ambiguously created intent", async () => {
    const { context, dataSource } = await fixture();
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "cancel-discovery-create",
    });
    const paymentIntentId = (created.payload as { paymentIntentId: string }).paymentIntentId;
    const provider = createTestPaymentProvider({ scenarios: { [paymentIntentId]: "PENDING" } });
    await expect(runner(dataSource, {
      ...provider,
      async createIntent(input, options) {
        await provider.createIntent(input, options);
        throw Object.assign(new Error("ambiguous provider timeout"), { code: "PROVIDER_TIMEOUT" });
      },
    })).resolves.toMatchObject({ retried: 1 });
    await service.paymentIntent.cancel(context, {
      paymentIntentId,
      idempotencyKey: "cancel-discovery",
    });
    await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
    await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
    await expect(dataSource.getRepository("ReserbasePaymentIntent").find())
      .resolves.toMatchObject([{ state: "CANCELLED" }]);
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

  test.each(["LEGACY_EVENT", "RECONCILIATION"] as const)(
    "repairs compensation for an older captured and rejected booking through %s",
    async (recoveryPath) => {
      const { context, dataSource } = await fixture();
      const service = createPaymentSagaService({ dataSource });
      const provider = createTestPaymentProvider();
      const bookingId = "booking-payment-saga";
      await service.paymentIntent.create(context, { bookingId, idempotencyKey: "legacy-payment" });
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });

      const outbox = typeormAdapter.createTypeOrmOutboxRepository(dataSource);
      const jobId = "delivery.booking-domain-event";
      const eventId = "legacy-booking-rejected";
      await typeormAdapter.runTypeOrmBookingTransitionTransaction(dataSource, async (manager) => {
        const bookings = typeormAdapter.createTypeOrmBookingTransitionRepository(dataSource, manager);
        const booking = await bookings.findById(context, bookingId);
        await bookings.apply(context, core.rejectBooking(
          booking!,
          (await typeormAdapter.readDatabaseTime(manager)).toISOString(),
        ));
        await typeormAdapter.createTypeOrmOutboxRepository(dataSource, manager).append({
          schemaVersion: 1,
          eventId,
          eventType: "booking.rejected",
          scope: { kind: "ORGANIZATION", organizationId: context.organizationId },
          aggregate: { type: "booking", id: bookingId },
          payload: { status: "REJECTED" },
          jobId,
          attemptLimit: 8,
        });
      });
      const recovery = createRejectedBookingRefundRecoveryEffect({
        actorPrincipalId: "customer",
        dataSource,
      });
      const records = await outbox.claim({
        jobId,
        leaseOwner: "legacy-recovery",
        leaseDurationSeconds: 30,
        batchSize: 10,
        attemptLimit: 8,
      });
      const rejected = records.find((event) => event.eventId === eventId)!;
      const execution = {
        deadlineAt: new Date(Date.now() + 5_000).toISOString(),
        signal: new AbortController().signal,
      };
      if (recoveryPath === "LEGACY_EVENT") {
        await recovery.deliver(rejected, execution);
        await recovery.deliver(rejected, execution);
      } else {
        const [intent] = await dataSource.getRepository("ReserbasePaymentIntent").find();
        await service.paymentIntent.reconcile(context, {
          paymentIntentId: intent!.paymentIntentId,
          idempotencyKey: "repair-manually",
        });
        await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
      }
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
      await expect(runner(dataSource, provider)).resolves.toMatchObject({ succeeded: 1 });
      await expect(dataSource.getRepository("ReserbaseRefundIntent").find())
        .resolves.toMatchObject([{ state: "SUCCEEDED" }]);
    },
  );

  test("creates one full refund from a committed booking rejection event", async () => {
    const { context, dataSource } = await fixture();
    const service = createPaymentSagaService({ dataSource });
    const created = await service.paymentIntent.create(context, {
      bookingId: "booking-payment-saga",
      idempotencyKey: "payment-rejection-create",
    });
    const provider = createTestPaymentProvider();
    await runner(dataSource, provider, "payment-rejection-capture");
    await typeormAdapter.runTypeOrmBookingTransitionTransaction(dataSource, async (manager) => {
      const bookings = typeormAdapter.createTypeOrmBookingTransitionRepository(dataSource, manager);
      const booking = await bookings.findById(context, "booking-payment-saga");
      const now = await typeormAdapter.readDatabaseTime(manager);
      await bookings.apply(context, core.rejectBooking(booking!, now.toISOString()));
    });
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
