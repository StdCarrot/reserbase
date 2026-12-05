import { createDefaultIdentityService } from "@reserbase/auth";
import {
  CORE_PUBLIC_PERMISSION_IDS,
  createApplicationResult,
  createPublicCursorQuery,
  createSchedule,
  createScheduleOwnerReference,
  createSystemOperationScope,
  requireOrganizationContext,
  StableError,
  type ReserbaseRequestContext,
} from "@reserbase/core";
import {
  CORE_OPERATION_CATALOG,
  CORE_OPERATION_IDS,
  type CoreOperationId,
  type CoreOperationServices,
} from "@reserbase/server";
import {
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import { afterAll, describe, expect, test, vi } from "vitest";

import {
  destroyReferenceDataSource,
  initializeReferenceDataSource,
} from "../src/data-source.js";
import { referenceReserbase } from "../src/reserbase.js";
import {
  createLazyAuthorizedOperationServices,
  createReferenceOperationServices,
  requireReferenceOperationBindings,
} from "../src/reserbase-operations.js";
import { createReferenceWebhookSecretStore } from "../src/webhook-secret-store.js";
import { createReferenceBookingTestWindow } from "./support/booking-test-window.js";

const CURRENT_CORE_OPERATION_IDS = Object.freeze([
  "systemOrganization.list",
  "systemOrganization.read",
  "systemOrganization.create",
  "systemOrganization.update",
  "systemOrganization.deactivate",
  "organization.read",
  "organization.update",
  "scope.list",
  "scope.read",
  "scope.create",
  "scope.update",
  "scope.move",
  "scope.deactivate",
  "membership.list",
  "membership.read",
  "membership.create",
  "membership.update",
  "membership.deactivate",
  "resource.list",
  "resource.read",
  "resource.create",
  "resource.update",
  "resource.deactivate",
  "resourcePool.list",
  "resourcePool.read",
  "resourcePool.create",
  "resourcePool.update",
  "resourcePool.deactivate",
  "service.list",
  "service.read",
  "service.create",
  "service.update",
  "service.deactivate",
  "serviceOffering.list",
  "serviceOffering.read",
  "serviceOffering.create",
  "serviceOffering.update",
  "serviceOffering.deactivate",
  "policy.readResolved",
  "policy.putOverride",
  "policy.removeOverride",
  "schedule.read",
  "schedule.replace",
  "availability.read",
  "occurrence.list",
  "occurrence.read",
  "occurrence.create",
  "occurrence.update",
  "occurrence.deactivate",
  "booking.list",
  "booking.read",
  "booking.create",
  "booking.confirmHold",
  "booking.approve",
  "booking.reject",
  "booking.assign",
  "booking.reassign",
  "booking.reschedule",
  "booking.changePartySize",
  "booking.cancel",
  "booking.complete",
  "booking.markNoShow",
  "bookingSeries.read",
  "bookingSeries.create",
  "bookingSeries.editOccurrence",
  "bookingSeries.splitForward",
  "bookingSeries.editWhole",
  "waitlist.join",
  "waitlist.readOwn",
  "waitlist.leave",
  "waitlist.accept",
  "waitlist.listManaged",
  "waitlist.promote",
  "webhookSubscription.create",
  "webhookSubscription.read",
  "webhookSubscription.update",
  "webhookSubscription.disable",
  "webhookSubscription.rotate",
  "webhookSubscription.test",
  "webhookSubscription.inspect",
  "paymentIntent.create",
  "paymentIntent.cancel",
  "paymentIntent.reconcile",
  "refundIntent.createFull",
  "refundIntent.createPartial",
  "refundIntent.reconcile",
  "notificationTemplate.list",
  "notificationTemplate.read",
  "notificationTemplate.put",
  "notificationTemplate.disable",
  "providerState.list",
  "deadLetter.list",
  "deadLetter.read",
  "deadLetter.replay",
  "audit.list",
  "audit.read",
  "user.list",
  "user.create",
  "authSession.list",
  "authSession.revoke",
  "multiFactor.read",
  "multiFactor.reset",
  "oauthClient.list",
  "oauthClient.create",
  "oauthClient.revoke",
  "signingKey.list",
  "signingKey.rotate",
  "signingKey.revoke",
  "externalIdentity.list",
  "externalIdentity.link",
  "externalIdentity.revoke",
  "apiCredential.list",
  "apiCredential.create",
  "apiCredential.revoke",
  "applicationPassword.list",
  "applicationPassword.create",
  "applicationPassword.revoke",
] as const satisfies readonly CoreOperationId[]);

const SYSTEM_SCOPED_OPERATION_FAMILIES = new Set([
  "systemOrganization",
  "audit",
  "user",
  "authSession",
  "multiFactor",
  "oauthClient",
  "signingKey",
  "externalIdentity",
]);

function context(input: Readonly<{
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

describe("reference public operation composition", () => {
  afterAll(destroyReferenceDataSource);

  test("authorizes before retryable family-scoped single-flight initialization", async () => {
    let authorizationAttempts = 0;
    const initializeAuthorization = vi.fn(async () => {
      authorizationAttempts += 1;
      if (authorizationAttempts === 1) {
        throw new Error("authorization initialization failed");
      }
      return Object.freeze({
        async authorize(request: ReserbaseRequestContext) {
          if (request.principal.kind === "anonymous") {
            throw new StableError(
              "AUTHENTICATED_PRINCIPAL_REQUIRED",
              "An authenticated principal is required.",
            );
          }
          return createSystemOperationScope({
            principal: request.principal,
            requestId: request.requestId,
          });
        },
      });
    });
    const familyAttempts = new Map<string, number>();
    const initializeFamily = vi.fn(async (family: string) => {
      const attempts = (familyAttempts.get(family) ?? 0) + 1;
      familyAttempts.set(family, attempts);
      if (family === "signingKey" && attempts === 1) {
        throw new Error("signing-key family initialization failed");
      }
      return Object.freeze(Object.fromEntries(
        CORE_OPERATION_IDS
          .filter((operationId) => operationId.startsWith(`${family}.`))
          .map((operationId) => [
            operationId.slice(operationId.indexOf(".") + 1),
            async () => createApplicationResult({
              category: "VALUE",
              payload: operationId,
            }),
          ]),
      ));
    });
    const operations = createLazyAuthorizedOperationServices({
      initializeAuthorization,
      initializeFamily,
    });
    const principalContext = context({
      permissionIds: CORE_PUBLIC_PERMISSION_IDS,
      principalId: "single-flight-principal",
      requestId: "single-flight-request",
    });
    const anonymousContext: ReserbaseRequestContext = Object.freeze({
      principal: Object.freeze({ kind: "anonymous" as const }),
      locale: "en",
      timeZone: "UTC",
      permissions: Object.freeze([]),
      requestId: "single-flight-anonymous",
    });

    await expect(operations["systemOrganization.list"]({
      context: principalContext,
      target: {},
    })).rejects.toThrow("authorization initialization failed");
    await expect(operations["systemOrganization.list"]({
      context: anonymousContext,
      target: {},
    })).rejects.toMatchObject({
      code: "AUTHENTICATED_PRINCIPAL_REQUIRED",
    });
    expect(initializeAuthorization).toHaveBeenCalledTimes(2);
    expect(initializeFamily).not.toHaveBeenCalled();

    await expect(operations["signingKey.list"]({
      context: principalContext,
      target: {},
    })).rejects.toThrow("signing-key family initialization failed");
    await expect(Promise.all([
      operations["signingKey.list"]({
        context: principalContext,
        target: {},
      }),
      operations["signingKey.list"]({
        context: principalContext,
        target: {},
      }),
    ])).resolves.toEqual([
      expect.objectContaining({ category: "VALUE" }),
      expect.objectContaining({ category: "VALUE" }),
    ]);
    expect(familyAttempts.get("signingKey")).toBe(2);
    expect(initializeFamily).toHaveBeenCalledTimes(2);

    await expect(operations["systemOrganization.list"]({
      context: principalContext,
      target: {},
    })).resolves.toMatchObject({ category: "VALUE" });
    expect(familyAttempts.get("systemOrganization")).toBe(1);
    expect(familyAttempts.get("signingKey")).toBe(2);
  });

  test("composes only the authorized family with retryable single-flight initialization", async () => {
    const dataSource = await initializeReferenceDataSource();
    const credentialProtectionKey = Uint8Array.from(Buffer.alloc(32, 61));
    const principalId = "reference-family-composition-admin";
    await dataSource.getRepository("ReserbasePrincipal").upsert({
      kind: "principal",
      principalId,
    }, ["principalId"]);
    await dataSource.getRepository("ReserbasePrincipalSystemRole").upsert({
      principalId,
      role: "SYSTEM_ADMIN",
    }, ["principalId", "role"]);
    const organizationId = "reference-family-composition-organization";
    const organizationContext = context({
      organizationId,
      permissionIds: CORE_PUBLIC_PERMISSION_IDS,
      principalId,
      requestId: "reference-family-composition-organization-request",
    });
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    await tenancy.systemOrganizations.insert({
      displayName: "Reference family composition organization",
      organizationId,
      state: "ACTIVE",
    });
    await tenancy.scopeHierarchy.createScope(
      requireOrganizationContext(organizationContext),
      {
        displayName: "Reference family composition scope",
        kind: "LOCATION",
        parentScopeNodeId: null,
        scopeNodeId: "reference-family-composition-scope",
        state: "ACTIVE",
      },
    );
    await tenancy.memberships.insert(
      requireOrganizationContext(organizationContext),
      {
        assignedScopeNodeIds: ["reference-family-composition-scope"],
        membershipId: "reference-family-composition-membership",
        permissionIds: CORE_PUBLIC_PERMISSION_IDS,
        principalId,
        roles: ["ORG_ADMIN"],
        state: "ACTIVE",
      },
    );
    await tenancy.resources.insert(requireOrganizationContext(organizationContext), {
      resourceId: "reference-family-composition-resource",
      primaryScopeNodeId: "reference-family-composition-scope",
      additionalScopeNodeIds: [],
      displayName: "Reference family resource",
      ownership: { kind: "ORGANIZATION" },
      capacity: { state: "VALUE", value: 1 },
      state: "ACTIVE",
    });
    const resolveExchangeCredentials = vi.fn(async () => {
      throw new Error("exchange credentials must remain unresolved");
    });
    const resolveOAuthManagement = vi.fn(async () => {
      throw new Error("OAuth management must remain unresolved");
    });
    const resolveProviderStates = vi.fn(async () => Object.freeze([]));
    const operations = createReferenceOperationServices({
      credentialProtectionKey,
      dataSource,
      identity: createDefaultIdentityService({
        credentialProtectionKey,
        dataSource,
      }),
      async initializeDataSource() {
        return dataSource;
      },
      resolveExchangeCredentials,
      resolveOAuthManagement,
      resolveProviderStates,
      webhookSecrets: createReferenceWebhookSecretStore(credentialProtectionKey),
    });
    const requestContext = context({
      permissionIds: CORE_PUBLIC_PERMISSION_IDS,
      principalId,
      requestId: "reference-family-composition-request",
    });
    const anonymousContext: ReserbaseRequestContext = Object.freeze({
      principal: Object.freeze({ kind: "anonymous" as const }),
      locale: "en",
      timeZone: "UTC",
      permissions: Object.freeze([]),
      requestId: "reference-family-composition-anonymous",
    });

    await expect(operations["systemOrganization.list"]({
      context: anonymousContext,
      target: {},
    })).rejects.toMatchObject({
      code: "AUTHENTICATED_PRINCIPAL_REQUIRED",
    });

    const originalGetRepository = dataSource.getRepository.bind(dataSource);
    let organizationRepositoryAttempts = 0;
    const getRepository = vi.spyOn(dataSource, "getRepository")
      .mockImplementation(((target: Parameters<typeof dataSource.getRepository>[0]) => {
        if (target === "ReserbaseOrganization") {
          organizationRepositoryAttempts += 1;
          if (organizationRepositoryAttempts === 1) {
            throw new Error("system organization family initialization failed");
          }
        }
        return originalGetRepository(target);
      }) as typeof dataSource.getRepository);
    try {
      await expect(operations["systemOrganization.list"]({
        context: requestContext,
        target: {},
        arguments: [createPublicCursorQuery({})],
      })).rejects.toThrow("system organization family initialization failed");
      await expect(Promise.all([
        operations["systemOrganization.list"]({
          context: requestContext,
          target: {},
          arguments: [createPublicCursorQuery({})],
        }),
        operations["systemOrganization.list"]({
          context: requestContext,
          target: {},
          arguments: [createPublicCursorQuery({})],
        }),
      ])).resolves.toEqual([
        expect.objectContaining({ category: "VALUE" }),
        expect.objectContaining({ category: "VALUE" }),
      ]);
      expect(organizationRepositoryAttempts).toBe(2);
      const systemOrganizationRepositories = getRepository.mock.calls.map(
        ([target]) => target,
      );
      for (const unrelatedRepository of [
        "ReserbaseApiCredential",
        "ReserbaseOAuthClient",
        "ReserbaseResource",
        "ReserbaseService",
      ]) {
        expect(systemOrganizationRepositories).not.toContain(
          unrelatedRepository,
        );
      }
      expect(resolveExchangeCredentials).not.toHaveBeenCalled();
      expect(resolveOAuthManagement).not.toHaveBeenCalled();
      expect(resolveProviderStates).not.toHaveBeenCalled();

      getRepository.mockClear();
      await expect(operations["resource.list"]({
        context: organizationContext,
        target: { scopeNodeIds: ["reference-family-composition-scope"] },
        arguments: [createPublicCursorQuery({})],
      })).resolves.toMatchObject({
        category: "VALUE",
        payload: { items: [expect.objectContaining({ resourceId: "reference-family-composition-resource" })] },
      });
      const catalogRepositories = getRepository.mock.calls.map(
        ([target]) => target,
      );
      for (const unrelatedRepository of [
        "ReserbaseResourcePool",
        "ReserbaseService",
        "ReserbaseServiceOffering",
      ]) {
        expect(catalogRepositories).not.toContain(unrelatedRepository);
      }
      expect(resolveExchangeCredentials).not.toHaveBeenCalled();
      expect(resolveOAuthManagement).not.toHaveBeenCalled();
      expect(resolveProviderStates).not.toHaveBeenCalled();
    } finally {
      getRepository.mockRestore();
      await destroyReferenceDataSource();
    }
  });

  test("rejects swapped owners and generic placeholder bindings", () => {
    const expected = Object.freeze(Object.fromEntries(
      CURRENT_CORE_OPERATION_IDS.map((operationId) => [
        operationId,
        async () => createApplicationResult({
          category: "VALUE",
          payload: operationId,
        }),
      ]),
    )) as unknown as CoreOperationServices;
    const swapped = Object.freeze({
      ...expected,
      "resource.list": expected["resourcePool.list"],
    });
    const placeholder = async () => createApplicationResult({
      category: "VALUE",
      payload: "placeholder",
    });
    const generic = Object.freeze(Object.fromEntries(
      CURRENT_CORE_OPERATION_IDS.map((operationId) => [
        operationId,
        placeholder,
      ]),
    )) as unknown as CoreOperationServices;

    expect(() => requireReferenceOperationBindings(swapped, expected)).toThrow(
      "Reference operation resource.list is not bound to its owning service.",
    );
    expect(() => requireReferenceOperationBindings(generic, expected)).toThrow(
      "Reference operation systemOrganization.list is not bound to its owning service.",
    );
  });

  test("matches the current catalog and returns each operation's exact authorization outcome", async () => {
    expect(CORE_OPERATION_IDS).toEqual(CURRENT_CORE_OPERATION_IDS);
    const operations = referenceReserbase.server.operations;
    expect(operations).toBeDefined();
    expect(Object.keys(operations ?? {})).toEqual(CURRENT_CORE_OPERATION_IDS);
    expect(new Set(Object.values(operations ?? {})).size).toBe(
      CURRENT_CORE_OPERATION_IDS.length,
    );

    const anonymous: ReserbaseRequestContext = Object.freeze({
      principal: Object.freeze({ kind: "anonymous" as const }),
      locale: "en",
      timeZone: "UTC",
      permissions: Object.freeze([]),
      requestId: "reference-operation-anonymous",
    });
    const organizationless = context({
      permissionIds: [],
      principalId: "reference-operation-organizationless",
      requestId: "reference-operation-organizationless",
    });
    for (const operationId of CURRENT_CORE_OPERATION_IDS) {
      const family = operationId.slice(0, operationId.indexOf("."));
      const systemScoped = SYSTEM_SCOPED_OPERATION_FAMILIES.has(family);
      const expected = systemScoped
        ? {
            code: "AUTHENTICATED_PRINCIPAL_REQUIRED",
            message: "An authenticated principal is required.",
          }
        : {
            code: "ORGANIZATION_CONTEXT_REQUIRED",
            message: "An active organization context is required.",
          };
      const definition = CORE_OPERATION_CATALOG.find((candidate) => (
        candidate.operationId === operationId
      ));
      expect(
        definition?.errorCodes,
        `${operationId} must declare its expected authorization outcome`,
      ).toContain(expected.code);
      let failure: unknown;
      try {
        await operations![operationId]({
          context: systemScoped ? anonymous : organizationless,
          target: {},
        });
      } catch (error) {
        failure = error;
      }
      expect(
        failure,
        `${operationId} must return its declared authorization outcome`,
      ).toMatchObject(expected);
      expect(JSON.stringify(failure)).not.toMatch(
        /placeholder|not available|not composed/iu,
      );
    }
  });

  test("returns domain results across system, organization, booking, OAuth, signing-key, and exchange families", async () => {
    const window = createReferenceBookingTestWindow();
    const dataSource = await initializeReferenceDataSource();
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    const principalId = "reference-operation-admin";
    const organizationId = "reference-operation-organization";
    const organizationPermissionIds = CORE_PUBLIC_PERMISSION_IDS;
    await dataSource.getRepository("ReserbasePrincipal").insert({
      kind: "principal",
      principalId,
    });
    await dataSource.getRepository("ReserbasePrincipalSystemRole").insert({
      principalId,
      role: "SYSTEM_ADMIN",
    });
    await tenancy.systemOrganizations.insert({
      displayName: "Reference operation organization",
      organizationId,
      state: "ACTIVE",
    });
    const organizationRequestContext = context({
      organizationId,
      permissionIds: organizationPermissionIds,
      principalId,
      requestId: "reference-operation-organization-request",
    });
    const organizationContext = requireOrganizationContext(
      organizationRequestContext,
    );
    await tenancy.scopeHierarchy.createScope(organizationContext, {
      displayName: "Reference operation location",
      kind: "LOCATION",
      parentScopeNodeId: null,
      scopeNodeId: "reference-operation-location",
      state: "ACTIVE",
    });
    await tenancy.memberships.insert(organizationContext, {
      assignedScopeNodeIds: [],
      membershipId: "reference-operation-membership",
      permissionIds: organizationPermissionIds,
      principalId,
      roles: ["ORG_ADMIN"],
      state: "ACTIVE",
    });
    await tenancy.services.insert(organizationContext, {
      displayName: "Reference operation service",
      serviceId: "reference-operation-service",
      state: "ACTIVE",
    });
    await tenancy.serviceOfferings.insert(organizationContext, {
      displayName: "Reference operation offering",
      inventoryMode: "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      priceDefinition: null,
      scopeNodeId: "reference-operation-location",
      serviceId: "reference-operation-service",
      serviceOfferingId: "reference-operation-offering",
      state: "ACTIVE",
      visibility: "ORGANIZATION",
    });
    await tenancy.policyAssignments.put(organizationContext, {
      owner: {
        organizationId,
        kind: "ORGANIZATION",
        ownerId: organizationId,
      },
      policyKey: "reference-operation-policy",
      value: { state: "VALUE", value: true },
    });
    await createTypeOrmScheduleRepository(dataSource).replace(
      organizationContext,
      createScheduleOwnerReference({
        kind: "OFFERING",
        ownerId: "reference-operation-offering",
      }),
      createSchedule({
        timeZone: "UTC",
        rules: [{
          weekdays: [1, 2, 3, 4, 5, 6, 7],
          intervals: [{ startTime: "00:00", endTime: "23:59" }],
        }],
        exceptions: [],
        startIncrementMinutes: 30,
        duration: { kind: "FIXED", minutes: 60 },
        setupBufferMinutes: 0,
        cleanupBufferMinutes: 0,
        leadTimeMinutes: 0,
        bookingHorizonMinutes: 525_600,
      }),
    );

    const systemContext = context({
      permissionIds: CORE_PUBLIC_PERMISSION_IDS,
      principalId,
      requestId: "reference-operation-system-request",
    });
    const operations = referenceReserbase.server.operations!;
    await expect(operations["systemOrganization.list"]({
      context: systemContext,
      target: {},
      arguments: [createPublicCursorQuery({})],
    })).resolves.toMatchObject({
      category: "VALUE",
      payload: {
        items: [expect.objectContaining({ organizationId })],
      },
    });
    await expect(operations["organization.read"]({
      context: organizationRequestContext,
      target: {},
    })).resolves.toMatchObject({
      category: "VALUE",
      payload: { organizationId },
    });
    const bookingResult = await operations["booking.create"]({
      context: organizationRequestContext,
      target: {},
      arguments: [{
        serviceOfferingId: "reference-operation-offering",
        requestedTime: {
          kind: "ON_DEMAND",
          startInstant: window.startInstant,
          endInstant: window.endInstant,
          timeZone: "UTC",
        },
        partySize: 1,
        participantIds: [],
        resourceSelections: [],
        idempotencyKey: "reference-operation-booking-create",
      }],
    });
    expect(bookingResult).toMatchObject({
      category: "CREATED",
      payload: {
        bookingId: expect.any(String),
        status: "CONFIRMED",
      },
    });
    const bookingId = (
      bookingResult.payload as Readonly<{ bookingId: string }>
    ).bookingId;
    async function listBookings(principalId: string) {
      const session = await referenceReserbase.authAdapter.identity.issueSession({
        organizationId, principalId, source: "PASSWORD", permissionVersion: 0, expiresInSeconds: 600,
      });
      const response = await referenceReserbase.server.handle(new Request(
        "http://localhost:3000/api/reserbase/v1/bookings?limit=2",
        { headers: { cookie: `__Host-reserbase.session=${session.token}` } },
      ));
      expect(response.status).toBe(200);
      return response.json();
    }
    for (const role of ["CUSTOMER", "MANAGER", "EMPLOYEE"] as const) {
      const principalId = `reference-booking-list-${role.toLowerCase()}`;
      await dataSource.getRepository("ReserbasePrincipal").insert({ kind: "principal", principalId });
      await tenancy.memberships.insert(organizationContext, {
        membershipId: principalId, principalId, roles: [role], state: "ACTIVE",
        assignedScopeNodeIds: role === "MANAGER" ? ["reference-operation-location"] : [],
        permissionIds: [role === "CUSTOMER" ? "reserbase.booking.read" : "reserbase.booking.manage"],
      });
      await expect(listBookings(principalId)).resolves.toMatchObject({
        items: role === "MANAGER" ? [expect.objectContaining({ bookingId })] : [],
      });
    }
    await expect(listBookings(principalId)).resolves.toMatchObject({
      items: [expect.objectContaining({ bookingId })],
    });
    await expect(operations["oauthClient.create"]({
      context: systemContext,
      target: {},
      arguments: [{
        clientId: "reference-operation-client",
        clientType: "PUBLIC",
        redirectUris: ["https://client.example/callback"],
        grantTypes: ["authorization_code"],
        scopes: ["openid"],
      }],
    })).resolves.toMatchObject({
      resource: { clientId: "reference-operation-client" },
      secret: null,
    });
    await expect(operations["signingKey.rotate"]({
      context: systemContext,
      target: {},
      arguments: [{
        overlapSeconds: 900,
        idempotencyKey: "reference-operation-signing-key-rotate",
      }],
    })).resolves.toMatchObject({
      category: "CREATED",
      payload: { keyId: expect.any(String) },
    });
    await expect(operations["apiCredential.create"]({
      context: { ...organizationRequestContext, authenticationMethod: "interactive" },
      target: {},
      arguments: [{
        label: "Reference operation credential",
        scopes: ["api:read"],
        subjectKind: "USER",
      }],
    })).resolves.toMatchObject({
      resource: { credentialId: expect.any(String) },
      secret: expect.any(String),
    });
    const webhookIssuance = await operations["webhookSubscription.create"]({
      context: organizationRequestContext,
      target: {},
      arguments: [{
        subscriptionId: "reference-operation-webhook",
        endpointUrl: "https://hooks.example.test/reference",
        eventTypes: ["booking.created"],
      }],
    });
    expect(webhookIssuance).toMatchObject({
      resource: {
        subscriptionId: "reference-operation-webhook",
        signingVersion: 1,
      },
      secret: expect.stringMatching(/^whsec_/u),
    });
    const webhookTestInvocation = {
      context: organizationRequestContext,
      target: {},
      arguments: [{
        subscriptionId: "reference-operation-webhook",
        idempotencyKey: "reference-operation-webhook-test",
      }],
    } as const;
    const firstWebhookTest = await operations["webhookSubscription.test"](
      webhookTestInvocation,
    );
    const replayedWebhookTest = await operations["webhookSubscription.test"](
      webhookTestInvocation,
    );
    expect(firstWebhookTest).toEqual(replayedWebhookTest);
    expect(firstWebhookTest).toMatchObject({
      category: "ACCEPTED",
      payload: { eventId: expect.stringMatching(/^[a-f0-9]{64}$/u) },
    });
    await expect(dataSource.getRepository("ReserbaseOutboxRecord").countBy({
      eventType: "webhook.test",
      organizationId,
    })).resolves.toBe(1);

    const seriesResult = await operations["bookingSeries.create"]({
      context: organizationRequestContext,
      target: {},
      arguments: [{
        serviceOfferingId: "reference-operation-offering",
        firstLocalDate: window.localDate,
        localStartTime: "13:00",
        durationMinutes: 60,
        timeZone: "UTC",
        recurrence: {
          frequency: "WEEKLY", intervalWeeks: 1,
          byWeekday: [new Date(window.startInstant).getUTCDay() || 7],
          boundary: { kind: "COUNT", count: 2 },
        },
        exclusionRecurrenceIds: [], occurrenceIds: [], participantIds: [], resourceSelections: [], partySize: 1,
        idempotencyKey: "reference-operation-series-create",
      }],
    });
    expect(seriesResult).toMatchObject({ category: "CREATED", payload: { bookingSeriesId: expect.any(String) } });
    const { bookingSeriesId } = seriesResult.payload as Readonly<{ bookingSeriesId: string }>;
    const organizationTarget = {
      scopeNodeIds: ["reference-operation-location"],
    } as const;
    const query = createPublicCursorQuery({});
    const probes = [
      {
        family: "systemOrganization",
        operationId: "systemOrganization.list",
        context: systemContext,
        target: {},
        arguments: [query],
      },
      {
        family: "organization",
        operationId: "organization.read",
        context: organizationRequestContext,
        target: {},
      },
      {
        family: "scope",
        operationId: "scope.list",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [query],
      },
      {
        family: "membership",
        operationId: "membership.list",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [query],
      },
      {
        family: "resource",
        operationId: "resource.list",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [query],
      },
      {
        family: "resourcePool",
        operationId: "resourcePool.list",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [query],
      },
      {
        family: "service",
        operationId: "service.list",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [query],
      },
      {
        family: "serviceOffering",
        operationId: "serviceOffering.list",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [query],
      },
      {
        family: "policy",
        operationId: "policy.readResolved",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [{ policyKey: "reference-operation-policy" }],
      },
      {
        family: "schedule",
        operationId: "schedule.read",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [createScheduleOwnerReference({
          kind: "OFFERING",
          ownerId: "reference-operation-offering",
        })],
      },
      {
        family: "availability",
        operationId: "availability.read",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [{
          serviceOfferingId: "reference-operation-offering",
          startLocalDate: window.localDate,
          endLocalDate: window.localDate,
          durationMinutes: 60,
          displayTimeZone: "UTC",
        }],
      },
      {
        family: "occurrence",
        operationId: "occurrence.list",
        context: organizationRequestContext,
        target: organizationTarget,
        arguments: [query],
      },
      {
        family: "booking",
        operationId: "booking.list",
        context: organizationRequestContext,
        target: { bookingId },
        arguments: [query],
      },
      {
        family: "bookingSeries",
        operationId: "bookingSeries.read",
        context: organizationRequestContext,
        target: {},
        arguments: [bookingSeriesId],
      },
      {
        family: "waitlist",
        operationId: "waitlist.listManaged",
        context: organizationRequestContext,
        target: {},
        arguments: [query],
      },
      {
        family: "webhookSubscription",
        operationId: "webhookSubscription.read",
        context: organizationRequestContext,
        target: {},
        arguments: ["reference-operation-webhook"],
      },
      {
        family: "paymentIntent",
        operationId: "paymentIntent.create",
        context: organizationRequestContext,
        target: { bookingId },
        arguments: [{
          bookingId,
          idempotencyKey: "reference-operation-payment-probe",
        }],
        errorCode: "PAYMENT_NOT_REQUIRED",
      },
      {
        family: "refundIntent",
        operationId: "refundIntent.reconcile",
        context: organizationRequestContext,
        target: {},
        arguments: [{
          refundIntentId: "reference-operation-missing-refund",
          idempotencyKey: "reference-operation-refund-probe",
        }],
        errorCode: "AUTHORIZATION_DENIED",
      },
      {
        family: "notificationTemplate",
        operationId: "notificationTemplate.list",
        context: organizationRequestContext,
        target: {},
        arguments: [query],
      },
      {
        family: "providerState",
        operationId: "providerState.list",
        context: organizationRequestContext,
        target: {},
        arguments: [query],
      },
      {
        family: "deadLetter",
        operationId: "deadLetter.list",
        context: organizationRequestContext,
        target: {},
        arguments: [query],
      },
      {
        family: "audit",
        operationId: "audit.list",
        context: systemContext,
        target: {},
        arguments: [query],
      },
      {
        family: "user",
        operationId: "user.list",
        context: systemContext,
        target: {},
        arguments: [query],
      },
      {
        family: "authSession",
        operationId: "authSession.list",
        context: systemContext,
        target: {},
        arguments: [query],
      },
      {
        family: "multiFactor",
        operationId: "multiFactor.read",
        context: systemContext,
        target: {},
        arguments: [principalId],
      },
      {
        family: "oauthClient",
        operationId: "oauthClient.list",
        context: systemContext,
        target: {},
        arguments: [query],
      },
      {
        family: "signingKey",
        operationId: "signingKey.list",
        context: systemContext,
        target: {},
        arguments: [query],
      },
      {
        family: "externalIdentity",
        operationId: "externalIdentity.list",
        context: systemContext,
        target: {},
        arguments: [query],
      },
      {
        family: "apiCredential",
        operationId: "apiCredential.list",
        context: organizationRequestContext,
        target: {},
      },
      {
        family: "applicationPassword",
        operationId: "applicationPassword.list",
        context: organizationRequestContext,
        target: {},
      },
    ] as const;
    expect(probes.map(({ family }) => family)).toEqual([
      ...new Set(CURRENT_CORE_OPERATION_IDS.map((operationId) => (
        operationId.slice(0, operationId.indexOf("."))
      ))),
    ]);
    for (const probe of probes) {
      const invocation = {
        context: probe.context,
        target: probe.target,
        ...("arguments" in probe ? { arguments: probe.arguments } : {}),
      };
      if ("errorCode" in probe) {
        await expect(
          operations[probe.operationId](invocation),
          `${probe.family} probe must produce its expected error`,
        ).rejects.toMatchObject({ code: probe.errorCode });
      } else {
        try {
          await expect(
            operations[probe.operationId](invocation),
            `${probe.family} probe must reach its owning handler`,
          ).resolves.toMatchObject({ category: "VALUE" });
        } catch (error) {
          throw new Error(
            `${probe.family} probe did not reach its owning handler`,
            { cause: error },
          );
        }
      }
    }
  });
});
