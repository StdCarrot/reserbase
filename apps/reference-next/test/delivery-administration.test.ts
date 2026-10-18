import { createHmac } from "node:crypto";

import {
  createAdminPublicClient,
} from "@reserbase/admin";
import {
  createOutboxFailureMetadata,
  requireOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmOutboxRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import {
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  PAYMENT_PROVIDER_CALLBACK_JOB_ID,
  PAYMENT_PROVIDER_JOB_ID,
} from "@reserbase/server";
import { renderToStaticMarkup } from "react-dom/server";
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

  test("accepts a verified callback through the reference route and queues its job", async () => {
    const dataSource = await initializeReferenceDataSource();
    const organizationId = "reference-payment-callback-organization";
    const permissionId = "reserbase.payment.manage";
    const credentialProtectionKey = Uint8Array.from({ length: 32 }, () => 17);
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    await tenancy.systemOrganizations.insert({
      displayName: "Reference payment callback organization",
      organizationId,
      state: "ACTIVE",
    });
    await dataSource.getRepository("ReserbasePrincipal").insert({
      kind: "principal",
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
    });
    await tenancy.memberships.insert(requireOrganizationContext({
      principal: {
        kind: "principal",
        principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      },
      organizationId,
      locale: "en",
      timeZone: "UTC",
      permissions: [{ permissionId }],
      requestId: "reference-payment-callback-service-seed",
    }), {
      assignedScopeNodeIds: [],
      membershipId: "reference-payment-callback-service-membership",
      permissionIds: [permissionId],
      principalId: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
      roles: ["ORG_ADMIN"],
      state: "ACTIVE",
    });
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
      reserbaseIntentId: "reference-payment-callback-intent",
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

    expect(response.status).toBe(202);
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
