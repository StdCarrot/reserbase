import * as core from "@reserbase/core";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmPaymentRepository,
  createTypeOrmTenancyRepositories,
} from "../src/index.js";
import { createBookingService } from "../../server/src/index.js";

const openDataSources = new Set<DataSource>();

afterEach(async () => {
  for (const dataSource of openDataSources) {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
  openDataSources.clear();
});

function context(organizationId = "organization-a") {
  return core.requireOrganizationContext({
    principal: { kind: "principal", principalId: "customer" },
    organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: `request-${organizationId}`,
  });
}

async function fixture() {
  const tablePrefix = "payment_";
  const namespace = createDatabaseNamespace({ dialect: "sqlite", tablePrefix });
  const configuration = createReserbaseDataSourceConfiguration(namespace);
  const dataSource = new DataSource({
    type: "better-sqlite3",
    database: ":memory:",
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
  openDataSources.add(dataSource);
  await dataSource.initialize();
  await dataSource.runMigrations();
  const trusted = context();
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  await tenancy.systemOrganizations.insert({
    organizationId: trusted.organizationId,
    displayName: "Organization A",
    state: "ACTIVE",
  });
  await dataSource.getRepository("ReserbasePrincipal").insert({
    principalId: "customer",
    kind: "principal",
  });
  await tenancy.scopeHierarchy.createScope(trusted, {
    scopeNodeId: "location",
    kind: "LOCATION",
    displayName: "Location",
    parentScopeNodeId: null,
    state: "ACTIVE",
  });
  await tenancy.services.insert(trusted, {
    serviceId: "service-a",
    displayName: "Service",
    state: "ACTIVE",
  });
  await tenancy.serviceOfferings.insert(trusted, {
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
  await createBookingService({ dataSource }).create(trusted, {
    auditEntryId: "booking-payment-created-event",
    idempotencyKey: "booking-payment-create",
    booking: {
      organizationId: trusted.organizationId,
      bookingId: "booking-payment",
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
        approvalRequirementId: null,
        paymentRequirementId: "payment",
        paymentTiming: "BEFORE_APPROVAL",
        assignmentRequirementIds: [],
        cancellationCutoffMinutes: null,
        reschedulingCutoffMinutes: null,
        refundPolicy: { mode: "FULL_OR_PARTIAL" },
      }),
      priceSnapshot: { amountMinor: 12_500, currency: "USD" },
      unmetRequirements: ["payment"],
      holdExpiresInstant: null,
      externalIdentifiers: {},
      metadata: {},
      createdInstant: "2026-07-29T00:00:00.000Z",
      allocations: [],
    },
  });
  return {
    dataSource,
    scope: core.createOrganizationOperationScope(trusted),
    tablePrefix,
  };
}

const paymentInput = Object.freeze({
  paymentIntentId: "payment-intent-a",
  bookingId: "booking-payment",
  amountMinor: 12_500,
  currency: "USD",
  paymentRequirementId: "payment",
  refundPolicy: "FULL_OR_PARTIAL" as const,
});

describe("payment repository", () => {
  test("migration 21 creates and reverses exactly payment and refund intent tables", async () => {
    const { dataSource, tablePrefix } = await fixture();
    const rows = await dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?) ORDER BY name",
      [`${tablePrefix}payment_intent`, `${tablePrefix}refund_intent`],
    ) as Array<{ name: string }>;
    expect(rows.map(({ name }) => name)).toEqual([
      `${tablePrefix}payment_intent`,
      `${tablePrefix}refund_intent`,
    ]);
    await dataSource.undoLastMigration();
    await expect(dataSource.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?) ORDER BY name",
      [`${tablePrefix}payment_intent`, `${tablePrefix}refund_intent`],
    )).resolves.toEqual([]);
  });

  test("creates one scoped payment per booking and rejects conflicting replay", async () => {
    const { dataSource, scope } = await fixture();
    const repository = createTypeOrmPaymentRepository(dataSource);
    const created = await repository.createPayment(scope, paymentInput);
    expect(created).toMatchObject({
      state: "DISPATCH_PENDING",
      providerReference: null,
      lastProviderSequence: 0,
    });
    await expect(repository.createPayment(scope, { ...paymentInput }))
      .resolves.toEqual(created);
    await expect(repository.createPayment(scope, {
      ...paymentInput,
      amountMinor: 12_499,
    })).rejects.toMatchObject({ code: "PAYMENT_INTENT_CONFLICT" });
    await expect(repository.findPayment(
      core.createOrganizationOperationScope(context("organization-b")),
      paymentInput.paymentIntentId,
    )).resolves.toBeNull();
  });

  test("applies higher provider sequences once and ignores older results", async () => {
    const { dataSource, scope } = await fixture();
    const repository = createTypeOrmPaymentRepository(dataSource);
    await repository.createPayment(scope, paymentInput);
    const captured = await repository.applyPaymentResult(scope, {
      paymentIntentId: paymentInput.paymentIntentId,
      providerEventId: "provider-event-captured",
      providerReference: "refpay_captured",
      providerSequence: 2,
      result: "CAPTURED",
    });
    expect(captured).toMatchObject({
      state: "CAPTURED",
      lastProviderSequence: 2,
      lastProviderEventId: "provider-event-captured",
    });
    await expect(repository.applyPaymentResult(scope, {
      paymentIntentId: paymentInput.paymentIntentId,
      providerEventId: "provider-event-old",
      providerReference: "refpay_captured",
      providerSequence: 1,
      result: "DECLINED",
    })).resolves.toEqual(captured);
    await expect(repository.applyPaymentResult(scope, {
      paymentIntentId: paymentInput.paymentIntentId,
      providerEventId: "provider-event-conflict",
      providerReference: "refpay_captured",
      providerSequence: 2,
      result: "CAPTURED",
    })).rejects.toMatchObject({ code: "PAYMENT_PROVIDER_SEQUENCE_CONFLICT" });
  });

  test("enforces refund policy and captured amount across partial and full refunds", async () => {
    const { dataSource, scope } = await fixture();
    const repository = createTypeOrmPaymentRepository(dataSource);
    await repository.createPayment(scope, paymentInput);
    await repository.applyPaymentResult(scope, {
      paymentIntentId: paymentInput.paymentIntentId,
      providerEventId: "provider-event-captured",
      providerReference: "refpay_captured",
      providerSequence: 1,
      result: "CAPTURED",
    });
    await expect(repository.createRefund(scope, {
      refundIntentId: "refund-partial",
      paymentIntentId: paymentInput.paymentIntentId,
      amountMinor: 2_500,
      mode: "PARTIAL",
    })).resolves.toMatchObject({
      state: "DISPATCH_PENDING",
      amountMinor: 2_500,
      currency: "USD",
    });
    await repository.applyRefundResult(scope, {
      refundIntentId: "refund-partial",
      providerEventId: "refund-event-partial",
      providerReference: "refrefund_partial",
      providerSequence: 1,
      result: "SUCCEEDED",
    });
    await expect(repository.createRefund(scope, {
      refundIntentId: "refund-full-remainder",
      paymentIntentId: paymentInput.paymentIntentId,
      amountMinor: 10_000,
      mode: "FULL",
    })).resolves.toMatchObject({ amountMinor: 10_000 });
    await expect(repository.createRefund(scope, {
      refundIntentId: "refund-over",
      paymentIntentId: paymentInput.paymentIntentId,
      amountMinor: 1,
      mode: "PARTIAL",
    })).rejects.toMatchObject({ code: "REFUND_AMOUNT_EXCEEDED" });
  });
});
