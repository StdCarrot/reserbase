import { setImmediate as nextTurn } from "node:timers/promises";

import * as core from "@reserbase/core";
import { createDatabaseFixture } from "@reserbase/testing";
import { DataSource } from "typeorm";
import { afterEach, describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmPaymentRepository,
  createTypeOrmTenancyRepositories,
  runTypeOrmBookingTransitionTransaction,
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
  return seedFixture(dataSource);
}

async function seedFixture(dataSource: DataSource) {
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

test.runIf(process.env.RESERBASE_STAGE5_DIALECT === undefined || process.env.RESERBASE_STAGE5_DIALECT === "mysql-prefix")(
  "requires exact financial intent identities in a legacy MySQL namespace",
  async () => {
    const database = await createDatabaseFixture("mysql");
    const namespace = createDatabaseNamespace({ dialect: "mysql", tablePrefix: "payment_" });
    const source = database.createDataSource(createReserbaseDataSourceConfiguration(namespace));
    try {
      await source.initialize();
      await source.query(`ALTER DATABASE \`${database.databaseName}\` COLLATE utf8mb4_unicode_ci`);
      await source.runMigrations();
      const { scope } = await seedFixture(source);
      const repository = createTypeOrmPaymentRepository(source);
      const payment = { ...paymentInput, paymentIntentId: "Café-payment" };
      const refund = { paymentIntentId: payment.paymentIntentId, refundIntentId: "Café-refund", amountMinor: 2_500, mode: "PARTIAL" as const };
      await repository.createPayment(scope, payment);
      await repository.applyPaymentResult(scope, {
        paymentIntentId: payment.paymentIntentId,
        providerEventId: "captured",
        providerReference: "provider-payment",
        providerSequence: 1,
        result: "CAPTURED",
      });
      await repository.createRefund(scope, refund);
      await expect(repository.findPayment(scope, payment.paymentIntentId)).resolves.toMatchObject({ state: "CAPTURED" });
      await expect(repository.findRefund(scope, refund.refundIntentId)).resolves.toMatchObject({ state: "DISPATCH_PENDING" });

      const foldedOrganization = core.createOrganizationOperationScope(context("Organization-a"));
      await expect(repository.findPayment(foldedOrganization, payment.paymentIntentId)).resolves.toBeNull();
      await expect(repository.findPayment(scope, "cafe-payment")).resolves.toBeNull();
      await expect(repository.findPaymentByBooking(scope, "Booking-payment")).resolves.toBeNull();
      await expect(repository.findRefund(foldedOrganization, refund.refundIntentId)).resolves.toBeNull();
      await expect(repository.findRefund(scope, "cafe-refund ")).resolves.toBeNull();
      await expect(repository.createPayment(scope, { ...payment, paymentIntentId: "cafe-payment" }))
        .rejects.toMatchObject({ code: "PAYMENT_INTENT_CONFLICT" });
      await expect(repository.createRefund(scope, { ...refund, refundIntentId: "cafe-refund" }))
        .rejects.toMatchObject({ code: "REFUND_INTENT_CONFLICT" });
      await expect(repository.remainingRefundableAmount(scope, "cafe-payment"))
        .rejects.toMatchObject({ code: "PAYMENT_INTENT_NOT_FOUND" });
      await expect(repository.markRefundReconciling(scope, "cafe-refund"))
        .rejects.toMatchObject({ code: "REFUND_INTENT_NOT_FOUND" });
      await expect(repository.findRefund(scope, refund.refundIntentId)).resolves.toMatchObject({ state: "DISPATCH_PENDING" });
    } finally {
      try {
        if (source.isInitialized) await source.destroy();
      } finally {
        await database.dispose();
      }
    }
  },
  120_000,
);

describe("payment repository", () => {
  test("migration 21 creates and reverses exactly payment and refund intent tables", async () => {
    const tablePrefix = "payment_";
    const namespace = createDatabaseNamespace({ dialect: "sqlite", tablePrefix });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const paymentMigrationIndex = configuration.migrations.findIndex(
      (Migration) => new Migration().name?.endsWith("_0000000000021"),
    );
    expect(paymentMigrationIndex).toBeGreaterThan(0);
    const database = await createDatabaseFixture("sqlite");
    let dataSource: DataSource | undefined;
    const tableNames = async (source: DataSource) => {
      const rows = await source.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      ) as Array<{ name: string }>;
      return rows.map(({ name }) => name);
    };

    try {
      dataSource = database.createDataSource({
        ...configuration,
        migrations: configuration.migrations.slice(0, paymentMigrationIndex),
      });
      await dataSource.initialize();
      const prerequisiteMigrations = await dataSource.runMigrations();
      expect(prerequisiteMigrations.at(-1)?.name).toMatch(/_0000000000020$/u);
      const before = await tableNames(dataSource);
      await dataSource.destroy();

      dataSource = database.createDataSource({
        ...configuration,
        migrations: configuration.migrations.slice(0, paymentMigrationIndex + 1),
      });
      await dataSource.initialize();
      const applied = await dataSource.runMigrations();
      expect(applied.map(({ name }) => name.slice(-13))).toEqual(["0000000000021"]);
      const after = await tableNames(dataSource);
      expect(after).toEqual([
        ...before,
        `${tablePrefix}payment_intent`,
        `${tablePrefix}refund_intent`,
      ].sort());
      await dataSource.undoLastMigration();
      await expect(tableNames(dataSource)).resolves.toEqual(before);
    } finally {
      try {
        if (dataSource?.isInitialized) await dataSource.destroy();
      } finally {
        await database.dispose();
      }
    }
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
      providerEventId: "equivalent-callback-observation",
      providerReference: "refpay_captured",
      providerSequence: 2,
      result: "CAPTURED",
    })).resolves.toEqual(captured);
    await expect(repository.applyPaymentResult(scope, {
      paymentIntentId: paymentInput.paymentIntentId,
      providerEventId: "provider-event-conflict",
      providerReference: "refpay_captured",
      providerSequence: 2,
      result: "CANCELLED",
    })).rejects.toMatchObject({ code: "PAYMENT_PROVIDER_SEQUENCE_CONFLICT" });
  });

  test("reads committed payment state after an overlapping SQLite transaction rolls back", async () => {
    const { dataSource, scope } = await fixture();
    const repository = createTypeOrmPaymentRepository(dataSource);
    const paymentIntentId = paymentInput.paymentIntentId;
    await repository.createPayment(scope, paymentInput);

    let signalUpdate!: () => void;
    const updated = new Promise<void>((resolve) => { signalUpdate = resolve; });
    let endTransaction!: () => void;
    const finish = new Promise<void>((resolve) => { endTransaction = resolve; });
    const rollback = new Error("Rollback provider observation");
    const transition = runTypeOrmBookingTransitionTransaction(dataSource, async (manager) => {
      await createTypeOrmPaymentRepository(dataSource, manager).applyPaymentResult(scope, {
        paymentIntentId,
        providerEventId: "uncommitted-observation",
        providerReference: "provider-payment",
        providerSequence: 1,
        result: "CAPTURED",
      });
      signalUpdate();
      await finish;
      throw rollback;
    });
    await Promise.race([updated, transition]);
    const observed = repository.findPayment(scope, paymentIntentId);
    await nextTurn();
    endTransaction();

    await expect(transition).rejects.toBe(rollback);
    await expect(observed).resolves.toMatchObject({ state: "DISPATCH_PENDING", lastProviderSequence: 0 });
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
