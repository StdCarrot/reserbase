import { createHmac } from "node:crypto";

import {
  createAdminPublicClient,
} from "@reserbase/admin";
import {
  createBookingLifecyclePolicySnapshot,
  createOutboxFailureMetadata,
  requireOrganizationContext,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import {
  createTypeOrmOutboxRepository,
  createTypeOrmSystemAuditRepository,
  createTypeOrmTenancyRepositories,
  type SystemIdempotencyRecordRow,
} from "@reserbase/typeorm";
import {
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  PAYMENT_PROVIDER_CALLBACK_JOB_ID,
  PAYMENT_PROVIDER_JOB_ID,
  createBookingService,
} from "@reserbase/server";
import { renderToStaticMarkup } from "react-dom/server";
import type { DataSource } from "typeorm";
import { afterAll, describe, expect, test } from "vitest";

import {
  renderReferenceAdministration,
} from "../app/admin/reserbase/[[...path]]/page.js";
import {
  createReferencePaymentCallbackPost,
  POST as receiveReferencePaymentCallback,
} from "../app/api/reserbase/payments/callback/route.js";
import {
  destroyReferenceDataSource,
  initializeReferenceDataSource,
} from "../src/data-source.js";
import {
  REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
  createReferenceDeliveryComposition,
  createReferencePaymentWebhookSecret,
} from "../src/delivery-runtime.js";
import {
  referenceNextReserbase,
  referenceReserbase,
} from "../src/reserbase.js";
import { createReferenceWebhookSecretStore } from "../src/webhook-secret-store.js";

const permissions = Object.freeze([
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

function requestContext(input: Readonly<{
  organizationId?: string;
  permissionIds: readonly string[];
  principalId: string;
  requestId: string;
}>): ReserbaseRequestContext {
  return Object.freeze({
    principal: Object.freeze({
      kind: "principal" as const,
      principalId: input.principalId,
    }),
    ...(input.organizationId === undefined
      ? {}
      : { organizationId: input.organizationId }),
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze(input.permissionIds.map((permissionId) => (
      Object.freeze({ permissionId })
    ))),
    requestId: input.requestId,
  });
}

async function seedSystemAdministrator(
  dataSource: DataSource,
  principalId: string,
) {
  await dataSource.getRepository("ReserbasePrincipal").insert({
    kind: "principal",
    principalId,
  });
  await dataSource.getRepository("ReserbasePrincipalSystemRole").insert({
    principalId,
    role: "SYSTEM_ADMIN",
  });
}

function organizationCreateInvocation(input: Readonly<{
  displayName: string;
  idempotencyKey: string;
  organizationId: string;
  principalId: string;
  requestId: string;
}>) {
  return Object.freeze({
    context: requestContext({
      permissionIds: ["reserbase.system-organization.manage"],
      principalId: input.principalId,
      requestId: input.requestId,
    }),
    target: Object.freeze({}),
    arguments: Object.freeze([Object.freeze({
      displayName: input.displayName,
      idempotencyKey: input.idempotencyKey,
      organizationId: input.organizationId,
      state: "ACTIVE" as const,
    })]),
  });
}

async function expireSystemCreateIdempotency(
  dataSource: DataSource,
  principalId: string,
) {
  const records = dataSource.getRepository<SystemIdempotencyRecordRow>(
    "ReserbaseSystemIdempotencyRecord",
  );
  const existing = await records.findOneByOrFail({
    operationId: "systemOrganization.create",
    principalId,
  });
  const expiredAt = new Date("2000-01-01T00:00:00.000Z");
  await records.update({ claimId: existing.claimId }, { expiresAt: expiredAt });
  return Object.freeze({ ...existing, expiresAt: expiredAt });
}

function findSystemCreateIdempotency(
  dataSource: DataSource,
  principalId: string,
) {
  return dataSource.getRepository<SystemIdempotencyRecordRow>(
    "ReserbaseSystemIdempotencyRecord",
  )
    .findOneByOrFail({
      operationId: "systemOrganization.create",
      principalId,
    });
}

async function deliveryAuthorityAudits(
  dataSource: DataSource,
  organizationId: string,
) {
  const entries = await createTypeOrmSystemAuditRepository(dataSource).list({
    limit: 100,
  });
  return entries.filter((entry) => (
    entry.action === "membership.created"
    && entry.changeSummary.organizationId === organizationId
    && entry.changeSummary.principalId
      === REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID
  ));
}

describe("reference delivery administration", () => {
  afterAll(destroyReferenceDataSource);

  test("composes the bounded delivery jobs reported by provider administration", async () => {
    await initializeReferenceDataSource();
    const runtime = await referenceReserbase.resolveDeliveryRuntime();

    expect(referenceReserbase.server.jobExecution).toBeDefined();
    expect(runtime.registry.list().map(({ jobId }) => jobId)).toEqual([
      BOOKING_DOMAIN_DELIVERY_JOB_ID,
      PAYMENT_PROVIDER_JOB_ID,
      PAYMENT_PROVIDER_CALLBACK_JOB_ID,
    ]);
    expect(runtime.providerStates).toEqual([
      {
        providerId: "payment.reference",
        kind: "PAYMENT",
        required: false,
        state: "AVAILABLE",
        errorCode: null,
      },
      {
        providerId: "smtp",
        kind: "NOTIFICATION",
        required: false,
        state: "UNCONFIGURED",
        errorCode: "SMTP_NOT_CONFIGURED",
      },
      {
        providerId: "webhook",
        kind: "WEBHOOK",
        required: false,
        state: "AVAILABLE",
        errorCode: null,
      },
    ]);
  });

  test("rejects an unverified payment callback before durable work is queued", async () => {
    const dataSource = await initializeReferenceDataSource();
    const eventId = "reference-payment-callback-invalid";
    const response = await receiveReferencePaymentCallback(new Request(
      "https://example.test/api/reserbase/payments/callback",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-reserbase-payment-signature": "invalid",
        },
        body: JSON.stringify({ eventId }),
      },
    ));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: "PROVIDER_WEBHOOK_INVALID" },
    });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({
      eventId,
    })).resolves.toBe(0);
  });

  test("concurrently provisions first global authority and organization replays", async () => {
    const dataSource = await initializeReferenceDataSource();
    const systemAdministratorId = "reference-delivery-concurrent-system-admin";
    await seedSystemAdministrator(dataSource, systemAdministratorId);
    const firstOrganization = organizationCreateInvocation({
      displayName: "Reference concurrent delivery organization A",
      idempotencyKey: "reference-delivery-concurrent-create-a",
      organizationId: "reference-delivery-concurrent-organization-a",
      principalId: systemAdministratorId,
      requestId: "reference-delivery-concurrent-create-a",
    });
    const secondOrganization = organizationCreateInvocation({
      displayName: "Reference concurrent delivery organization B",
      idempotencyKey: "reference-delivery-concurrent-create-b",
      organizationId: "reference-delivery-concurrent-organization-b",
      principalId: systemAdministratorId,
      requestId: "reference-delivery-concurrent-create-b",
    });

    const createdFirst = await referenceReserbase.operations[
      "systemOrganization.create"
    ](firstOrganization);
    const createdSecond = await referenceReserbase.operations[
      "systemOrganization.create"
    ](secondOrganization);
    const firstAuditCountBeforeReprovision = (await deliveryAuthorityAudits(
      dataSource,
      "reference-delivery-concurrent-organization-a",
    )).length;
    const secondAuditCountBeforeReprovision = (await deliveryAuthorityAudits(
      dataSource,
      "reference-delivery-concurrent-organization-b",
    )).length;
    expect({
      firstAuditCountBeforeReprovision,
      secondAuditCountBeforeReprovision,
    }).toEqual({
      firstAuditCountBeforeReprovision: 1,
      secondAuditCountBeforeReprovision: 1,
    });
    await dataSource.getRepository("ReserbasePrincipal").delete({
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    });
    await expect(dataSource.getRepository("ReserbasePrincipal").countBy({
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toBe(0);
    await expect(dataSource.getRepository("ReserbaseMembership").countBy({
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toBe(0);

    const originalTransaction = dataSource.transaction.bind(dataSource);
    let activeTransactions = 0;
    let maximumActiveTransactions = 0;
    dataSource.transaction = (async (...arguments_: readonly unknown[]) => {
      activeTransactions += 1;
      maximumActiveTransactions = Math.max(
        maximumActiveTransactions,
        activeTransactions,
      );
      try {
        return await Reflect.apply(
          originalTransaction,
          dataSource,
          arguments_,
        ) as unknown;
      } finally {
        activeTransactions -= 1;
      }
    }) as typeof dataSource.transaction;
    const onboardingResults = await (async () => {
      try {
        return await Promise.allSettled([
          referenceReserbase.operations["systemOrganization.create"](
            firstOrganization,
          ),
          referenceReserbase.operations["systemOrganization.create"](
            secondOrganization,
          ),
        ]);
      } finally {
        dataSource.transaction = originalTransaction;
      }
    })();
    expect(onboardingResults.map(({ status }) => status)).toEqual([
      "fulfilled",
      "fulfilled",
    ]);
    expect(maximumActiveTransactions).toBe(1);
    expect(onboardingResults).toEqual([
      { status: "fulfilled", value: createdFirst },
      { status: "fulfilled", value: createdSecond },
    ]);
    const replayResults = await Promise.allSettled([
      referenceReserbase.operations["systemOrganization.create"](
        firstOrganization,
      ),
      referenceReserbase.operations["systemOrganization.create"](
        firstOrganization,
      ),
    ]);
    expect(replayResults).toEqual([
      { status: "fulfilled", value: createdFirst },
      { status: "fulfilled", value: createdFirst },
    ]);
    await expect(dataSource.getRepository("ReserbasePrincipal").countBy({
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toBe(1);
    const memberships = await dataSource.getRepository("ReserbaseMembership")
      .findBy({ principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID });
    expect(memberships).toHaveLength(2);
    expect(memberships).toEqual(expect.arrayContaining([
      expect.objectContaining({
        organizationId: "reference-delivery-concurrent-organization-a",
        permissionIds: [
          "reserbase.payment.manage",
          "reserbase.refund.manage",
        ],
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      }),
      expect.objectContaining({
        organizationId: "reference-delivery-concurrent-organization-b",
        permissionIds: [
          "reserbase.payment.manage",
          "reserbase.refund.manage",
        ],
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      }),
    ]));
    await expect(deliveryAuthorityAudits(
      dataSource,
      "reference-delivery-concurrent-organization-a",
    )).resolves.toHaveLength(firstAuditCountBeforeReprovision + 1);
    await expect(deliveryAuthorityAudits(
      dataSource,
      "reference-delivery-concurrent-organization-b",
    )).resolves.toHaveLength(secondAuditCountBeforeReprovision + 1);
  });

  test("accepts a verified callback through the reference route and queues its job", async () => {
    const dataSource = await initializeReferenceDataSource();
    const organizationId = "reference-payment-callback-organization";
    const systemAdministratorId = "reference-payment-callback-system-admin";
    const customerId = "reference-payment-callback-customer";
    const credentialProtectionKey = Uint8Array.from({ length: 32 }, () => 17);
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    await dataSource.getRepository("ReserbasePrincipal").insert({
      kind: "principal",
      principalId: customerId,
    });
    await seedSystemAdministrator(dataSource, systemAdministratorId);
    const organizationCreate = organizationCreateInvocation({
      displayName: "Reference payment callback organization",
      idempotencyKey: "reference-payment-callback-organization-create",
      organizationId,
      principalId: systemAdministratorId,
      requestId: "reference-payment-callback-system-create",
    });
    const createdOrganization = await referenceReserbase.operations[
      "systemOrganization.create"
    ](organizationCreate);
    await expect(referenceReserbase.operations["systemOrganization.create"](
      organizationCreate,
    )).resolves.toEqual(createdOrganization);

    const customerContext = requestContext({
      organizationId,
      permissionIds: [
        "reserbase.membership.manage",
        "reserbase.payment.create",
      ],
      principalId: customerId,
      requestId: "reference-payment-callback-customer",
    });
    const trustedCustomerContext = requireOrganizationContext(customerContext);
    await tenancy.memberships.insert(trustedCustomerContext, {
      assignedScopeNodeIds: [],
      membershipId: "reference-payment-callback-customer-membership",
      permissionIds: [
        "reserbase.membership.manage",
        "reserbase.payment.create",
      ],
      principalId: customerId,
      roles: ["ORG_ADMIN"],
      state: "ACTIVE",
    });
    await tenancy.scopeHierarchy.createScope(trustedCustomerContext, {
      displayName: "Reference payment callback location",
      kind: "LOCATION",
      parentScopeNodeId: null,
      scopeNodeId: "reference-payment-callback-location",
      state: "ACTIVE",
    });
    await tenancy.services.insert(trustedCustomerContext, {
      displayName: "Reference payment callback service",
      serviceId: "reference-payment-callback-service",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(trustedCustomerContext, {
      displayName: "Reference payment callback offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      priceDefinition: { amountMinor: 1_500, currency: "USD" },
      scopeNodeId: "reference-payment-callback-location",
      serviceId: "reference-payment-callback-service",
      serviceOfferingId: "reference-payment-callback-offering",
      state: "ACTIVE",
      visibility: "ORGANIZATION",
    });
    await createBookingService({ dataSource }).create(trustedCustomerContext, {
      auditEntryId: "reference-payment-callback-booking-created",
      booking: {
        allocations: [],
        bookingId: "reference-payment-callback-booking",
        bookingSeriesId: null,
        createdByPrincipalId: customerId,
        createdInstant: "2026-08-04T00:00:00.000Z",
        endInstant: "2027-08-04T11:00:00.000Z",
        externalIdentifiers: {},
        holdExpiresInstant: null,
        metadata: {},
        occurrenceId: null,
        organizationId,
        participantIds: [customerId],
        partySize: 1,
        policySnapshot: createBookingLifecyclePolicySnapshot({
          approvalRequirementId: null,
          assignmentRequirementIds: [],
          cancellationCutoffMinutes: null,
          paymentRequirementId: "payment",
          paymentTiming: "BEFORE_APPROVAL",
          refundPolicy: { mode: "FULL_OR_PARTIAL" },
          reschedulingCutoffMinutes: null,
        }),
        priceSnapshot: { amountMinor: 1_500, currency: "USD" },
        recurrenceId: null,
        scopeNodeId: "reference-payment-callback-location",
        serviceOfferingId: "reference-payment-callback-offering",
        startInstant: "2027-08-04T10:00:00.000Z",
        timeZone: "UTC",
        unmetRequirements: ["payment"],
      },
      idempotencyKey: "reference-payment-callback-booking-create",
    });
    const payment = await referenceReserbase.operations["paymentIntent.create"]({
      context: customerContext,
      target: { bookingId: "reference-payment-callback-booking" },
      arguments: [{
        bookingId: "reference-payment-callback-booking",
        idempotencyKey: "reference-payment-callback-intent-create",
      }],
    });
    const paymentIntentId = (
      payment.payload as Readonly<{ paymentIntentId: string }>
    ).paymentIntentId;
    const delivery = createReferenceDeliveryComposition({
      credentialProtectionKey,
      dataSource,
      async initializeDataSource() { return dataSource; },
      webhookSecrets: createReferenceWebhookSecretStore(
        credentialProtectionKey,
      ),
    });
    const event = {
      amountMinor: 1_500,
      currency: "USD",
      eventId: "reference-payment-callback-accepted",
      intentKind: "PAYMENT",
      kind: "CAPTURED",
      organizationId,
      providerReference: "reference_callback_provider",
      providerSequence: 1,
      reserbaseIntentId: paymentIntentId,
    } as const;
    const body = Buffer.from(JSON.stringify(event));
    const signature = createHmac(
      "sha256",
      createReferencePaymentWebhookSecret(credentialProtectionKey),
    ).update(body).digest("hex");
    const post = createReferencePaymentCallbackPost(
      delivery.resolveRuntime,
    );

    const response = await post(new Request(
      "https://example.test/api/reserbase/payments/callback",
      {
        method: "POST",
        headers: { "x-reserbase-payment-signature": signature },
        body,
      },
    ));

    const callbackOutboxCount = await dataSource.getRepository(
      "ReserbaseOutboxRecord",
    ).countBy({ eventId: event.eventId });
    expect({ status: response.status, callbackOutboxCount }).toEqual({
      status: 202,
      callbackOutboxCount: 1,
    });
    await expect(response.json()).resolves.toEqual({
      eventId: event.eventId,
      state: "AVAILABLE",
    });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord")
      .findOneByOrFail({ eventId: event.eventId }))
      .resolves.toMatchObject({
        jobId: PAYMENT_PROVIDER_CALLBACK_JOB_ID,
        state: "AVAILABLE",
      });
    await expect(dataSource.getRepository("ReserbasePrincipal").countBy({
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toBe(1);
    const deliveryMembershipRepository = dataSource.getRepository(
      "ReserbaseMembership",
    );
    await expect(deliveryMembershipRepository.countBy({
      organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toBe(1);
    const deliveryMembership = await deliveryMembershipRepository
      .findOneByOrFail({
        organizationId,
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      });
    expect(deliveryMembership).toMatchObject({
      permissionIds: [
        "reserbase.payment.manage",
        "reserbase.refund.manage",
      ],
      roles: ["ORG_ADMIN"],
      state: "ACTIVE",
    });
    await expect(deliveryAuthorityAudits(dataSource, organizationId))
      .resolves.toMatchObject([{
        actorPrincipalId: systemAdministratorId,
        requestId: "reference-payment-callback-system-create",
        action: "membership.created",
        target: {
          type: "membership",
          id: deliveryMembership.membershipId,
        },
        changeSummary: {
          operationId: "systemOrganization.create",
          organizationId,
          principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
          roles: ["ORG_ADMIN"],
          permissionIds: [
            "reserbase.payment.manage",
            "reserbase.refund.manage",
          ],
          assignedScopeNodeIds: [],
        },
      }]);
    await expect(dataSource.getRepository(
      "ReserbaseMembershipScopeAssignment",
    ).countBy({
      organizationId,
      membershipId: deliveryMembership.membershipId,
    })).resolves.toBe(0);

    await expect(referenceReserbase.operations["membership.deactivate"]({
      context: customerContext,
      target: { scopeNodeIds: ["reference-payment-callback-location"] },
      arguments: [{
        idempotencyKey: "reference-payment-callback-delivery-revoke",
        membershipId: deliveryMembership.membershipId,
      }],
    })).resolves.toMatchObject({ category: "EMPTY", payload: null });
    const revokedEvent = Object.freeze({
      ...event,
      eventId: "reference-payment-callback-after-revocation",
      providerSequence: 2,
    });
    const revokedBody = Buffer.from(JSON.stringify(revokedEvent));
    const revokedSignature = createHmac(
      "sha256",
      createReferencePaymentWebhookSecret(credentialProtectionKey),
    ).update(revokedBody).digest("hex");
    const revokedResponse = await post(new Request(
      "https://example.test/api/reserbase/payments/callback",
      {
        method: "POST",
        headers: { "x-reserbase-payment-signature": revokedSignature },
        body: revokedBody,
      },
    ));
    const revokedCallbackOutboxCount = await dataSource.getRepository(
      "ReserbaseOutboxRecord",
    ).countBy({ eventId: revokedEvent.eventId });
    expect({
      status: revokedResponse.status,
      callbackOutboxCount: revokedCallbackOutboxCount,
    }).toEqual({ status: 403, callbackOutboxCount: 0 });
    await expect(deliveryMembershipRepository.findOneByOrFail({
      organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toMatchObject({
      membershipId: deliveryMembership.membershipId,
      state: "INACTIVE",
    });
    await expect(referenceReserbase.operations["systemOrganization.create"](
      organizationCreate,
    )).rejects.toThrow(/delivery service authority.*required active scope/iu);
    await expect(deliveryAuthorityAudits(dataSource, organizationId))
      .resolves.toHaveLength(1);
    await expect(deliveryMembershipRepository.findBy({
      organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toMatchObject([{
      membershipId: deliveryMembership.membershipId,
      state: "INACTIVE",
    }]);
  });

  test("retries delivery provisioning after interrupted organization onboarding", async () => {
    const dataSource = await initializeReferenceDataSource();
    const systemAdministratorId = "reference-delivery-interrupted-system-admin";
    const organizationId = "reference-delivery-interrupted-organization";
    await seedSystemAdministrator(dataSource, systemAdministratorId);
    const invocation = organizationCreateInvocation({
      displayName: "Reference interrupted delivery organization",
      idempotencyKey: "reference-delivery-interrupted-create",
      organizationId,
      principalId: systemAdministratorId,
      requestId: "reference-delivery-interrupted-create",
    });
    const triggerName = "reject_interrupted_delivery_audit";
    const systemAuditTable = dataSource.getMetadata(
      "ReserbaseSystemAuditEntry",
    ).tablePath;
    await dataSource.query(
      `CREATE TRIGGER "${triggerName}" `
        + `BEFORE INSERT ON "${systemAuditTable}" `
        + "WHEN NEW.\"action\" = 'membership.created' "
        + "BEGIN SELECT RAISE(ABORT, "
        + "'interrupted reference delivery audit'); END",
    );
    let interrupted: unknown;
    try {
      await referenceReserbase.operations["systemOrganization.create"](
        invocation,
      );
    } catch (error) {
      interrupted = error;
    } finally {
      await dataSource.query(`DROP TRIGGER "${triggerName}"`);
    }
    expect(interrupted).toMatchObject({
      message: expect.stringContaining(
        "interrupted reference delivery audit",
      ),
    });
    await expect(dataSource.getRepository("ReserbaseOrganization").countBy({
      organizationId,
    })).resolves.toBe(1);
    await expect(dataSource.getRepository("ReserbaseMembership").countBy({
      organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toBe(0);
    await expect(deliveryAuthorityAudits(dataSource, organizationId))
      .resolves.toHaveLength(0);

    const completedBeforeMismatch = await findSystemCreateIdempotency(
      dataSource,
      systemAdministratorId,
    );
    expect(completedBeforeMismatch.status).toBe("COMPLETED");
    expect(completedBeforeMismatch.outcome).toEqual(expect.any(String));
    const mismatchedInvocation = organizationCreateInvocation({
      displayName: "Mismatched interrupted delivery organization",
      idempotencyKey: "reference-delivery-interrupted-create",
      organizationId,
      principalId: systemAdministratorId,
      requestId: "reference-delivery-interrupted-mismatch",
    });
    await expect(referenceReserbase.operations["systemOrganization.create"](
      mismatchedInvocation,
    )).rejects.toBeDefined();
    await expect(dataSource.getRepository("ReserbaseOrganization")
      .findOneByOrFail({ organizationId }))
      .resolves.toMatchObject({
        displayName: "Reference interrupted delivery organization",
        state: "ACTIVE",
      });
    await expect(dataSource.getRepository("ReserbaseMembership").countBy({
      organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toBe(0);
    const mismatchClaim = await findSystemCreateIdempotency(
      dataSource,
      systemAdministratorId,
    );
    expect(mismatchClaim).toEqual(completedBeforeMismatch);

    const expiredBeforeRecovery = await expireSystemCreateIdempotency(
      dataSource,
      systemAdministratorId,
    );
    expect(expiredBeforeRecovery).toMatchObject({
      claimId: completedBeforeMismatch.claimId,
      status: "COMPLETED",
      outcome: completedBeforeMismatch.outcome,
      expiresAt: new Date("2000-01-01T00:00:00.000Z"),
    });
    const replayed = await referenceReserbase.operations[
      "systemOrganization.create"
    ](invocation);
    await expect(referenceReserbase.operations["systemOrganization.create"](
      invocation,
    )).resolves.toEqual(replayed);
    await expect(dataSource.getRepository("ReserbasePrincipal").countBy({
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toBe(1);
    const memberships = await dataSource.getRepository("ReserbaseMembership")
      .findBy({
        organizationId,
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      });
    expect(memberships).toMatchObject([{
      permissionIds: [
        "reserbase.payment.manage",
        "reserbase.refund.manage",
      ],
      roles: ["ORG_ADMIN"],
      state: "ACTIVE",
    }]);
    await expect(dataSource.getRepository("ReserbaseSystemAuditEntry").countBy({
      action: "system_organization.created",
      targetId: organizationId,
    })).resolves.toBe(1);
    await expect(deliveryAuthorityAudits(dataSource, organizationId))
      .resolves.toHaveLength(1);
    const recoveryClaim = await findSystemCreateIdempotency(
      dataSource,
      systemAdministratorId,
    );
    expect(recoveryClaim.claimId).not.toBe(expiredBeforeRecovery.claimId);
    expect(recoveryClaim.status).toBe("COMPLETED");
    expect(recoveryClaim.expiresAt.getTime()).toBeGreaterThan(Date.now());
    await expireSystemCreateIdempotency(dataSource, systemAdministratorId);
    await expect(referenceReserbase.operations["systemOrganization.create"](
      invocation,
    )).rejects.toBeDefined();
    await expect(deliveryAuthorityAudits(dataSource, organizationId))
      .resolves.toHaveLength(1);
  });

  test.each([
    "missing permission",
    "extra permission",
    "wrong role",
    "unexpected scope assignment",
    "wrong deterministic membership identity",
  ] as const)("fails closed for delivery authority with %s", async (mismatch) => {
    const dataSource = await initializeReferenceDataSource();
    const suffix = ({
      "missing permission": "missing",
      "extra permission": "extra",
      "wrong role": "role",
      "unexpected scope assignment": "scope",
      "wrong deterministic membership identity": "identity",
    } as const)[mismatch];
    const systemAdministratorId = `reference-delivery-${suffix}-admin`;
    const organizationId = `reference-delivery-${suffix}-organization`;
    await seedSystemAdministrator(dataSource, systemAdministratorId);
    const invocation = organizationCreateInvocation({
      displayName: `Reference delivery ${mismatch} organization`,
      idempotencyKey: `reference-delivery-${suffix}-create`,
      organizationId,
      principalId: systemAdministratorId,
      requestId: `reference-delivery-${suffix}-create`,
    });
    await referenceReserbase.operations["systemOrganization.create"](invocation);
    const memberships = dataSource.getRepository("ReserbaseMembership");
    let membership = await memberships.findOneByOrFail({
      organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    });
    if (mismatch === "missing permission") {
      await memberships.update({
        organizationId,
        membershipId: membership.membershipId,
      }, { permissionIds: ["reserbase.payment.manage"] });
    } else if (mismatch === "extra permission") {
      await memberships.update({
        organizationId,
        membershipId: membership.membershipId,
      }, {
        permissionIds: [
          "reserbase.payment.manage",
          "reserbase.refund.manage",
          "reserbase.provider.read",
        ],
      });
    } else if (mismatch === "wrong role") {
      await memberships.update({
        organizationId,
        membershipId: membership.membershipId,
      }, { roles: ["CUSTOMER"] });
    } else if (mismatch === "unexpected scope assignment") {
      const context = requireOrganizationContext(requestContext({
        organizationId,
        permissionIds: [],
        principalId: systemAdministratorId,
        requestId: `reference-delivery-${suffix}-scope`,
      }));
      await createTypeOrmTenancyRepositories(dataSource).scopeHierarchy
        .createScope(context, {
          displayName: "Unexpected delivery scope",
          kind: "LOCATION",
          parentScopeNodeId: null,
          scopeNodeId: `reference-delivery-${suffix}-scope`,
          state: "ACTIVE",
        });
      await dataSource.getRepository(
        "ReserbaseMembershipScopeAssignment",
      ).insert({
        membershipId: membership.membershipId,
        organizationId,
        scopeNodeId: `reference-delivery-${suffix}-scope`,
      });
    } else {
      await memberships.update({
        organizationId,
        membershipId: membership.membershipId,
      }, { membershipId: `reference-delivery-${suffix}-wrong` });
      membership = await memberships.findOneByOrFail({
        organizationId,
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      });
    }
    const beforeMembership = await memberships.findBy({
      organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    });
    const beforeAssignments = await dataSource.getRepository(
      "ReserbaseMembershipScopeAssignment",
    ).findBy({ organizationId, membershipId: membership.membershipId });

    await expect(referenceReserbase.operations["systemOrganization.create"](
      invocation,
    )).rejects.toThrow(/delivery service authority.*required active scope/iu);
    await expect(memberships.findBy({
      organizationId,
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    })).resolves.toEqual(beforeMembership);
    await expect(dataSource.getRepository(
      "ReserbaseMembershipScopeAssignment",
    ).findBy({ organizationId, membershipId: membership.membershipId }))
      .resolves.toEqual(beforeAssignments);
    await expect(deliveryAuthorityAudits(dataSource, organizationId))
      .resolves.toHaveLength(1);
  });

  test("uses public operations for provider state, templates, attempts, and replay", async () => {
    const dataSource = await initializeReferenceDataSource();
    const organizationId = "reference-delivery-administration-organization";
    const principalId = "reference-delivery-administration-user";
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    await tenancy.systemOrganizations.insert({
      displayName: "Reference delivery administration organization",
      organizationId,
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbasePrincipal").insert({
      kind: "principal",
      principalId,
    });
    await tenancy.memberships.insert(requireOrganizationContext({
      principal: { kind: "principal", principalId },
      organizationId,
      locale: "en",
      timeZone: "UTC",
      permissions: permissions.map((permissionId) => ({ permissionId })),
      requestId: "reference-delivery-administration-seed",
    } as never), {
      assignedScopeNodeIds: [],
      membershipId: "reference-delivery-administration-membership",
      permissionIds: permissions,
      principalId,
      roles: ["ORG_ADMIN"],
      state: "ACTIVE",
    });
    const session = await referenceReserbase.authAdapter.identity.issueSession({
      expiresInSeconds: 300,
      organizationId,
      permissionVersion: 0,
      principalId,
      source: "PASSWORD",
    });
    const authenticatedFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const authenticated = new Request(request, {
        headers: new Headers([
          ...request.headers,
          ["cookie", `reserbase_session=${session.token}`],
        ]),
      });
      const handler = referenceNextReserbase[
        request.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
      ];
      return handler(authenticated);
    };
    const client = createAdminPublicClient({
      apiBaseUrl: "https://example.test/api/reserbase/v1",
      organizationId,
      fetch: authenticatedFetch,
      createIdempotencyKey: () => "reference-delivery-administration-mutation",
    });

    const providerPage = await client.query("providerState.list", {
      query: { limit: 10 },
    });
    expect(providerPage).toEqual({
      items: [
        {
          providerId: "payment.reference",
          kind: "PAYMENT",
          required: false,
          state: "AVAILABLE",
          errorCode: null,
        },
        {
          providerId: "smtp",
          kind: "NOTIFICATION",
          required: false,
          state: "UNCONFIGURED",
          errorCode: "SMTP_NOT_CONFIGURED",
        },
        {
          providerId: "webhook",
          kind: "WEBHOOK",
          required: false,
          state: "AVAILABLE",
          errorCode: null,
        },
      ],
      nextCursor: null,
    });
    expect(JSON.stringify(providerPage)).not.toMatch(/password|secret|token/iu);

    await expect(client.createMutation("notificationTemplate.put").submit({
      path: { templateId: "booking-created-en" },
      body: {
        eventType: "booking.created",
        locale: "en",
        revision: 1,
        lifecycleState: "ACTIVE",
        subject: "Booking created",
        text: "Booking {{bookingId}} was created.",
        html: null,
      },
    })).resolves.toMatchObject({
      templateId: "booking-created-en",
      revision: 1,
    });
    await expect(client.query("notificationTemplate.list", {
      query: { limit: 10 },
    })).resolves.toMatchObject({
      items: [{ templateId: "booking-created-en", lifecycleState: "ACTIVE" }],
      nextCursor: null,
    });

    const outbox = createTypeOrmOutboxRepository(dataSource);
    await outbox.append({
      schemaVersion: 1,
      eventId: "reference-delivery-dead-letter",
      eventType: "booking.created",
      scope: { kind: "ORGANIZATION", organizationId },
      aggregate: { type: "booking", id: "booking-delivery-dead-letter" },
      payload: { state: "COMMITTED" },
      jobId: "delivery.reference-administration",
      attemptLimit: 1,
    });
    const [claimed] = await outbox.claim({
      jobId: "delivery.reference-administration",
      batchSize: 1,
      attemptLimit: 1,
      leaseOwner: "reference-delivery-worker",
      leaseDurationSeconds: 30,
    });
    await outbox.retry({
      eventId: claimed!.eventId,
      leaseOwner: "reference-delivery-worker",
      leaseToken: claimed!.leaseToken,
      failure: createOutboxFailureMetadata("CLASSIFIED_PERMANENT_JOB_ERROR"),
      retryDelaySeconds: 0,
    });
    const inspected = await client.query("deadLetter.read", {
      path: { eventId: "reference-delivery-dead-letter" },
    });
    expect(inspected).toMatchObject({
      record: { state: "DEAD_LETTER", attemptCount: 1 },
      attempts: [{
        attemptNumber: 1,
        outcome: "DEAD_LETTER",
        errorCode: "CLASSIFIED_PERMANENT_JOB_ERROR",
      }],
      nextRetryAt: null,
    });
    expect(JSON.stringify(inspected)).not.toMatch(/leaseOwner|leaseToken|password|secret/iu);
    await expect(client.createMutation("deadLetter.replay").submit({
      path: { eventId: "reference-delivery-dead-letter" },
      body: {},
    })).resolves.toMatchObject({ state: "AVAILABLE", attemptCount: 1 });

    const html = renderToStaticMarkup(renderReferenceAdministration({
      path: ["dead-letters"],
      session: {
        authenticated: true,
        principalId,
        organizationId,
        locale: "en",
        timeZone: "UTC",
        requestId: "reference-delivery-administration-page",
        capabilities: {
          waitlistManage: true,
          webhookRead: true,
          webhookManage: true,
          paymentManage: true,
          refundManage: true,
          notificationRead: true,
          notificationManage: true,
          providerRead: true,
          deadLetterRead: true,
          deadLetterManage: true,
        },
      },
    }));
    for (const path of [
      "waitlists",
      "webhooks",
      "payments",
      "refunds",
      "notification-templates",
      "provider-state",
      "dead-letters",
    ]) expect(html).toContain(`/admin/reserbase/${path}`);
    expect(html).toContain("I confirm this dead-letter replay.");
    expect(html).not.toMatch(/reserbase_session|leaseToken|password/iu);
  });
});
