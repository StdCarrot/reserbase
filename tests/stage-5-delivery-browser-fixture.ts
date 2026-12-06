import { createDefaultIdentityService } from "../packages/auth/dist/index.js";
import {
  createBookingLifecyclePolicySnapshot,
  createFixedOccurrenceWaitlistTarget,
  createOrganizationOperationScope,
  createOutboxFailureMetadata,
  createSchedule,
  createScheduleOwnerReference,
  createWaitlistEntry,
  requireOrganizationContext,
} from "../packages/core/dist/index.js";
import {
  REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
  createBookingService,
  createPaymentSagaService,
} from "../packages/server/dist/index.js";
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOutboxRepository,
  createTypeOrmPublicOccurrenceRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  createTypeOrmWaitlistRepository,
} from "../packages/typeorm/dist/index.js";
import { DataSource } from "../packages/typeorm/node_modules/typeorm/index.js";

export const STAGE_5_DELIVERY_BROWSER_FIXTURE = Object.freeze({
  organizationId: "stage-five-browser-organization",
  administratorPrincipalId: "stage-five-browser-admin",
  readOnlyPrincipalId: "stage-five-browser-reader",
  waitlistParticipantPrincipalId: "stage-five-browser-waitlist-customer",
  waitlistEntryId: "stage-five-browser-waitlist",
  occurrenceId: "stage-five-browser-occurrence",
  paymentBookingId: "stage-five-browser-payment-booking",
  notificationTemplateId: "stage-five-browser-template",
  webhookSubscriptionId: "stage-five-browser-webhook",
  deadLetterEventId: "stage-five-browser-dead-letter",
} as const);

const administratorPermissions = Object.freeze([
  "reserbase.waitlist.manage",
  "reserbase.webhook.read",
  "reserbase.webhook.manage",
  "reserbase.payment.manage",
  "reserbase.refund.manage",
  "reserbase.notification.read",
  "reserbase.notification.manage",
  "reserbase.provider.read",
  "reserbase.dead-letter.read",
  "reserbase.dead-letter.manage",
]);

const readOnlyPermissions = Object.freeze([
  "reserbase.webhook.read",
  "reserbase.notification.read",
  "reserbase.provider.read",
  "reserbase.dead-letter.read",
]);

const waitlistParticipantPermissions = Object.freeze(["reserbase.booking.create"]);

function fixtureDataSource(databasePath: string) {
  const configuration = createReserbaseDataSourceConfiguration(
    createDatabaseNamespace({ dialect: "sqlite" }),
  );
  return new DataSource({
    type: "better-sqlite3",
    database: databasePath,
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
  });
}

function context(principalId: string, permissionIds: readonly string[]) {
  return requireOrganizationContext({
    principal: { kind: "principal", principalId },
    organizationId: STAGE_5_DELIVERY_BROWSER_FIXTURE.organizationId,
    locale: "en",
    timeZone: "UTC",
    permissions: permissionIds.map((permissionId) => ({ permissionId })),
    requestId: `stage-five-browser-seed-${principalId}`,
  });
}

export async function seedStage5DeliveryBrowserFixture(
  databasePath: string,
  credentialProtectionKey: Uint8Array,
) {
  const fixture = STAGE_5_DELIVERY_BROWSER_FIXTURE;
  const dataSource = fixtureDataSource(databasePath);
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    const administrator = context(
      fixture.administratorPrincipalId,
      administratorPermissions,
    );
    const readOnly = context(fixture.readOnlyPrincipalId, readOnlyPermissions);
    const waitlistParticipant = context(fixture.waitlistParticipantPrincipalId, waitlistParticipantPermissions);
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    await tenancy.systemOrganizations.insert({
      organizationId: fixture.organizationId,
      displayName: "Stage 5 Browser Organization",
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbasePrincipal").insert([
      { principalId: fixture.administratorPrincipalId, kind: "principal" },
      { principalId: fixture.readOnlyPrincipalId, kind: "principal" },
      { principalId: fixture.waitlistParticipantPrincipalId, kind: "principal" },
      { principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID, kind: "principal" },
    ]);
    await tenancy.memberships.insert(administrator, {
      assignedScopeNodeIds: [],
      membershipId: "stage-five-browser-admin-membership",
      permissionIds: administratorPermissions,
      principalId: fixture.administratorPrincipalId,
      roles: ["ORG_ADMIN"],
      state: "ACTIVE",
    });
    await tenancy.memberships.insert(readOnly, {
      assignedScopeNodeIds: [],
      membershipId: "stage-five-browser-reader-membership",
      permissionIds: readOnlyPermissions,
      principalId: fixture.readOnlyPrincipalId,
      roles: ["CUSTOMER"],
      state: "ACTIVE",
    });
    await tenancy.memberships.insert(waitlistParticipant, {
      assignedScopeNodeIds: [],
      membershipId: "stage-five-browser-waitlist-customer-membership",
      permissionIds: waitlistParticipantPermissions,
      principalId: fixture.waitlistParticipantPrincipalId,
      roles: ["CUSTOMER"],
      state: "ACTIVE",
    });
    const deliveryPermissions = Object.freeze([
      "reserbase.payment.manage",
      "reserbase.refund.manage",
    ]);
    const deliveryService = context(
      REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      deliveryPermissions,
    );
    await tenancy.memberships.insert(deliveryService, {
      assignedScopeNodeIds: [],
      membershipId: "stage-five-browser-delivery-membership",
      permissionIds: deliveryPermissions,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      roles: ["ORG_ADMIN"],
      state: "ACTIVE",
    });

    await tenancy.scopeHierarchy.createScope(administrator, {
      scopeNodeId: "stage-five-browser-location",
      kind: "LOCATION",
      displayName: "Stage 5 Browser Location",
      parentScopeNodeId: null,
      state: "ACTIVE",
    });
    await tenancy.services.insert(administrator, {
      serviceId: "stage-five-browser-service",
      displayName: "Stage 5 Browser Service",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(administrator, {
      serviceOfferingId: "stage-five-browser-waitlist-offering",
      serviceId: "stage-five-browser-service",
      scopeNodeId: "stage-five-browser-location",
      displayName: "Stage 5 Browser Waitlist Offering",
      inventoryMode: "FIXED_OCCURRENCE",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: null,
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(administrator, {
      serviceOfferingId: "stage-five-browser-payment-offering",
      serviceId: "stage-five-browser-service",
      scopeNodeId: "stage-five-browser-location",
      displayName: "Stage 5 Browser Payment Offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: { amountMinor: 2_500, currency: "USD" },
      state: "ACTIVE",
    });

    await createTypeOrmScheduleRepository(dataSource).replace(
      administrator,
      createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: "stage-five-browser-waitlist-offering",
      }),
      createSchedule({
        cleanupBufferMinutes: 0,
        duration: { kind: "FIXED", minutes: 60 },
        exceptions: [],
        leadTimeMinutes: 0,
        bookingHorizonMinutes: 525_600,
        rules: [{
          intervals: [{ startTime: "00:00", endTime: "23:59" }],
          weekdays: [1, 2, 3, 4, 5, 6, 7],
        }],
        setupBufferMinutes: 0,
        startIncrementMinutes: 1,
        timeZone: "UTC",
      }),
    );
    const occurrenceStart = new Date(Date.now() + 7 * 24 * 60 * 60_000);
    occurrenceStart.setUTCSeconds(0, 0);
    const occurrenceEnd = new Date(occurrenceStart.getTime() + 60 * 60_000);
    const scope = createOrganizationOperationScope(administrator);
    await createTypeOrmPublicOccurrenceRepository(dataSource).insert(scope, {
      occurrenceId: fixture.occurrenceId,
      serviceOfferingId: "stage-five-browser-waitlist-offering",
      scopeNodeId: "stage-five-browser-location",
      startInstant: occurrenceStart.toISOString(),
      endInstant: occurrenceEnd.toISOString(),
      timeZone: "UTC",
      capacityState: "FINITE",
      capacity: 1,
    });
    const target = createFixedOccurrenceWaitlistTarget({
      bookingSeriesId: null,
      capacityState: "FINITE",
      kind: "FIXED_OCCURRENCE",
      occurrenceId: fixture.occurrenceId,
      recurrenceId: null,
      scopeNodeId: "stage-five-browser-location",
      serviceOfferingId: "stage-five-browser-waitlist-offering",
    });
    const seededAt = new Date().toISOString();
    await createTypeOrmWaitlistRepository(dataSource).insert(
      waitlistParticipant,
      createWaitlistEntry({
        createdAt: seededAt,
        createdByPrincipalId: fixture.waitlistParticipantPrincipalId,
        eligibility: { status: "ELIGIBLE" },
        offerExpiresAt: null,
        organizationId: fixture.organizationId,
        promotionClaim: null,
        promotionPolicy: "MANUAL",
        quantity: 1,
        state: "WAITING",
        target,
        updatedAt: seededAt,
        waitlistEntryId: fixture.waitlistEntryId,
      }),
    );

    const paymentStart = new Date(Date.now() + 14 * 24 * 60 * 60_000);
    paymentStart.setUTCSeconds(0, 0);
    const paymentEnd = new Date(paymentStart.getTime() + 60 * 60_000);
    await createBookingService({ dataSource }).create(administrator, {
      auditEntryId: "stage-five-browser-payment-booking-created",
      idempotencyKey: "stage-five-browser-payment-booking-create",
      booking: {
        organizationId: fixture.organizationId,
        bookingId: fixture.paymentBookingId,
        serviceOfferingId: "stage-five-browser-payment-offering",
        scopeNodeId: "stage-five-browser-location",
        createdByPrincipalId: fixture.administratorPrincipalId,
        occurrenceId: null,
        bookingSeriesId: null,
        recurrenceId: null,
        startInstant: paymentStart.toISOString(),
        endInstant: paymentEnd.toISOString(),
        timeZone: "UTC",
        partySize: 1,
        participantIds: [fixture.administratorPrincipalId],
        policySnapshot: createBookingLifecyclePolicySnapshot({
          approvalRequirementId: null,
          assignmentRequirementIds: [],
          cancellationCutoffMinutes: null,
          paymentRequirementId: "payment",
          paymentTiming: "BEFORE_APPROVAL",
          refundPolicy: { mode: "FULL_OR_PARTIAL" },
          reschedulingCutoffMinutes: null,
        }),
        priceSnapshot: { amountMinor: 2_500, currency: "USD" },
        unmetRequirements: ["payment"],
        holdExpiresInstant: null,
        externalIdentifiers: {},
        metadata: {},
        createdInstant: seededAt,
        allocations: [],
      },
    });
    const payments = createPaymentSagaService({ dataSource });
    const createdPayment = await payments.paymentIntent.create(administrator, {
      bookingId: fixture.paymentBookingId,
      idempotencyKey: "stage-five-browser-payment-create",
    });
    if (
      typeof createdPayment.payload !== "object"
      || createdPayment.payload === null
      || Array.isArray(createdPayment.payload)
      || typeof createdPayment.payload.paymentIntentId !== "string"
    ) {
      throw new TypeError("Stage 5 browser payment identifier is invalid.");
    }
    const paymentIntentId = createdPayment.payload.paymentIntentId;
    await payments.reconcileProviderEvent(administrator, {
      amountMinor: 2_500,
      currency: "USD",
      eventId: "stage-five-browser-payment-captured",
      intentKind: "PAYMENT",
      kind: "CAPTURED",
      organizationId: fixture.organizationId,
      providerReference: "stage-five-browser-provider-payment",
      providerSequence: 1,
      reserbaseIntentId: paymentIntentId,
    });
    const createdRefund = await payments.refundIntent.createFull(administrator, {
      paymentIntentId,
      idempotencyKey: "stage-five-browser-refund-create",
    });
    if (
      typeof createdRefund.payload !== "object"
      || createdRefund.payload === null
      || Array.isArray(createdRefund.payload)
      || typeof createdRefund.payload.refundIntentId !== "string"
    ) {
      throw new TypeError("Stage 5 browser refund identifier is invalid.");
    }
    const refundIntentId = createdRefund.payload.refundIntentId;

    const outbox = createTypeOrmOutboxRepository(dataSource);
    await outbox.append({
      schemaVersion: 1,
      eventId: fixture.deadLetterEventId,
      eventType: "booking.created",
      scope: { kind: "ORGANIZATION", organizationId: fixture.organizationId },
      aggregate: { type: "booking", id: fixture.paymentBookingId },
      payload: { state: "COMMITTED" },
      jobId: "delivery.stage-five-browser",
      attemptLimit: 1,
    });
    const [claimed] = await outbox.claim({
      jobId: "delivery.stage-five-browser",
      batchSize: 1,
      attemptLimit: 1,
      leaseOwner: "stage-five-browser-worker",
      leaseDurationSeconds: 30,
    });
    await outbox.retry({
      eventId: claimed!.eventId,
      leaseOwner: "stage-five-browser-worker",
      leaseToken: claimed!.leaseToken,
      failure: createOutboxFailureMetadata("CLASSIFIED_PERMANENT_JOB_ERROR"),
      retryDelaySeconds: 0,
    });

    const identity = createDefaultIdentityService({
      credentialProtectionKey,
      dataSource,
    });
    const administratorSession = await identity.issueSession({
      expiresInSeconds: 900,
      organizationId: fixture.organizationId,
      permissionVersion: 0,
      principalId: fixture.administratorPrincipalId,
      source: "PASSWORD",
    });
    const readOnlySession = await identity.issueSession({
      expiresInSeconds: 900,
      organizationId: fixture.organizationId,
      permissionVersion: 0,
      principalId: fixture.readOnlyPrincipalId,
      source: "PASSWORD",
    });
    return Object.freeze({
      administratorSessionToken: administratorSession.token,
      readOnlySessionToken: readOnlySession.token,
      paymentIntentId,
      refundIntentId,
    });
  } finally {
    await dataSource.destroy();
  }
}

export async function readStage5DeliveryBrowserDurableState(
  databasePath: string,
  intentIds: Readonly<{
    paymentIntentId: string;
    refundIntentId: string;
  }>,
) {
  const fixture = STAGE_5_DELIVERY_BROWSER_FIXTURE;
  const dataSource = fixtureDataSource(databasePath);
  await dataSource.initialize();
  try {
    const waitlist = await dataSource.getRepository("ReserbaseWaitlistEntry")
      .findOneByOrFail({ waitlistEntryId: fixture.waitlistEntryId });
    const occurrence = await dataSource.getRepository("ReserbaseOccurrence")
      .findOneByOrFail({ occurrenceId: fixture.occurrenceId });
    const promotedBookings = await dataSource.getRepository("ReserbaseBooking")
      .findBy({ occurrenceId: fixture.occurrenceId });
    const template = await dataSource.getRepository("ReserbaseNotificationTemplate")
      .findOneByOrFail({ templateId: fixture.notificationTemplateId });
    const webhook = await dataSource.getRepository("ReserbaseWebhookSubscription")
      .findOneByOrFail({ subscriptionId: fixture.webhookSubscriptionId });
    const retirements = await dataSource.getRepository("ReserbaseWebhookSecretRetirement")
      .findBy({ organizationId: fixture.organizationId, subscriptionId: fixture.webhookSubscriptionId });
    const retiredReferences = new Set(retirements.map(({ reference }) => reference));
    const payment = await dataSource.getRepository("ReserbasePaymentIntent")
      .findOneByOrFail({ paymentIntentId: intentIds.paymentIntentId });
    const refund = await dataSource.getRepository("ReserbaseRefundIntent")
      .findOneByOrFail({ refundIntentId: intentIds.refundIntentId });
    const deadLetter = await dataSource.getRepository("ReserbaseOutboxRecord")
      .findOneByOrFail({ eventId: fixture.deadLetterEventId });
    const outbox = await dataSource.getRepository("ReserbaseOutboxRecord")
      .findBy({ organizationId: fixture.organizationId });
    const audits = await dataSource.getRepository("ReserbaseAuditEntry")
      .findBy({ organizationId: fixture.organizationId });
    return Object.freeze({
      waitlist: { state: waitlist.state, offerExpiresAt: waitlist.offerExpiresAt },
      occurrence: {
        capacity: occurrence.capacity,
        reservedQuantity: occurrence.reservedQuantity,
      },
      promotedBookings: promotedBookings.map((booking) => ({
        createdByPrincipalId: booking.createdByPrincipalId,
        status: booking.status,
        partySize: booking.partySize,
        metadata: JSON.parse(booking.metadata),
      })),
      template: {
        revision: template.revision,
        lifecycleState: template.lifecycleState,
      },
      webhook: {
        state: webhook.state,
        currentSecretVersion: webhook.currentSecretVersion,
        previousSecretVersion: webhook.previousSecretVersion,
        hasPreviousSecretReference: webhook.previousSecretReference !== null,
        queuedRetirementCount: retiredReferences.size,
        retainsQueuedSecretReference: retiredReferences.has(webhook.currentSecretReference),
      },
      payment: { state: payment.state },
      refund: { state: refund.state },
      deadLetter: {
        state: deadLetter.state,
        cycleAttemptCount: deadLetter.cycleAttemptCount,
        leaseOwner: deadLetter.leaseOwner,
        leaseToken: deadLetter.leaseToken,
      },
      outbox: outbox.map((record) => ({
        eventType: record.eventType,
        aggregateType: record.aggregateType,
        aggregateId: record.aggregateId,
        state: record.state,
      })),
      auditActions: audits.map(({ action }) => action),
    });
  } finally {
    await dataSource.destroy();
  }
}
