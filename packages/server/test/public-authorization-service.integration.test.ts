import { describe, expect, test } from "vitest";

import {
  createOrganizationMembership,
  requireCreatedOperationScope,
  requireCreatedSchedule,
  type OrganizationMembership,
  type OrganizationOperationScope,
  type ReserbaseRequestContext,
  type SystemOperationScope,
} from "@reserbase/core";
import {
  CORE_OPERATION_CATALOG,
  CORE_ROUTES,
  coreRouteArguments,
  createPublicAuthorizationService,
  type PublicAuthorizationStateRepository,
  type PublicAuthorizationTarget,
} from "../src/index.js";

function operation(operationId: string) {
  const definition = CORE_OPERATION_CATALOG.find((candidate) => (
    candidate.operationId === operationId
  ));
  if (definition === undefined) {
    throw new TypeError(`Missing test operation ${operationId}.`);
  }
  return definition;
}

function requestContext(input: Readonly<{
  organizationId?: string;
  permissionIds?: readonly string[];
  principalId?: string;
}> = {}): ReserbaseRequestContext {
  return Object.freeze({
    principal: input.principalId === undefined
      ? Object.freeze({ kind: "anonymous" as const })
      : Object.freeze({
          kind: "principal" as const,
          principalId: input.principalId,
        }),
    ...(input.organizationId === undefined
      ? {}
      : { organizationId: input.organizationId }),
    locale: "en",
    timeZone: "UTC",
    permissions: Object.freeze((input.permissionIds ?? []).map((permissionId) => (
      Object.freeze({ permissionId })
    ))),
    requestId: "request-1",
  });
}

function membership(input: Readonly<{
  permissionIds: readonly string[];
  principalId?: string;
  roles: OrganizationMembership["roles"];
  scopeIds?: readonly string[];
  state?: OrganizationMembership["state"];
}>): OrganizationMembership {
  return createOrganizationMembership({
    membershipId: `membership-${input.principalId ?? "principal-1"}`,
    organizationId: "organization-1",
    principalId: input.principalId ?? "principal-1",
    roles: input.roles,
    assignedScopeNodeIds: input.scopeIds ?? [],
    permissionIds: input.permissionIds,
    state: input.state ?? "ACTIVE",
  });
}

class AuthorizationStateFixture implements PublicAuthorizationStateRepository {
  systemAdministrators = new Set<string>();
  organizationActive = true;
  currentMembership: OrganizationMembership | null = null;
  membershipReads = 0;
  scopeTargetsExist = true;
  managedScopes = true;
  resourceTargetsExist = true;
  managerResources = true;
  employeeResources = true;
  catalogOwner = false;
  bookingOwnerOrParticipant = false;
  bookingSeriesOwner = false;
  waitlistOwner = false;
  offeringVisible = false;
  offeringScope: string | null = null;

  async hasSystemAdministrator(principalId: string) {
    return this.systemAdministrators.has(principalId);
  }

  async hasActiveOrganization(_scope: OrganizationOperationScope) {
    return this.organizationActive;
  }

  async findMembership(
    _scope: OrganizationOperationScope,
    _principalId: string,
  ) {
    this.membershipReads += 1;
    return this.currentMembership;
  }

  async containsEveryScope(
    _scope: OrganizationOperationScope,
    _scopeNodeIds: readonly string[],
  ) {
    return this.scopeTargetsExist;
  }

  async isEveryScopeWithin(
    _scope: OrganizationOperationScope,
    _ancestorScopeNodeIds: readonly string[],
    _scopeNodeIds: readonly string[],
  ) {
    return this.managedScopes;
  }

  async findOfferingScope(_scope: OrganizationOperationScope, _offeringId: string) {
    return this.offeringScope;
  }

  async containsEveryResource(
    _scope: OrganizationOperationScope,
    _resourceIds: readonly string[],
  ) {
    return this.resourceTargetsExist;
  }

  async isEveryResourceWithin(
    _scope: OrganizationOperationScope,
    _ancestorScopeNodeIds: readonly string[],
    _resourceIds: readonly string[],
  ) {
    return this.managerResources;
  }

  async isEveryResourceOwnedOrAssignedTo(
    _scope: OrganizationOperationScope,
    _principalId: string,
    _resourceIds: readonly string[],
  ) {
    return this.employeeResources;
  }

  async isCatalogTargetOwnedBy(
    _scope: OrganizationOperationScope,
    _principalId: string,
    _target: Readonly<{
      kind: "RESOURCE" | "SERVICE_OFFERING";
      targetId: string;
    }>,
  ) {
    return this.catalogOwner;
  }

  async isBookingOwnedOrParticipatedBy(
    _scope: OrganizationOperationScope,
    _principalId: string,
    _bookingId: string,
  ) {
    return this.bookingOwnerOrParticipant;
  }

  async isBookingSeriesOwnedBy(
    _scope: OrganizationOperationScope,
    _principalId: string,
    _bookingSeriesId: string,
  ) {
    return this.bookingSeriesOwner;
  }

  async isWaitlistEntryOwnedBy(
    _scope: OrganizationOperationScope,
    _principalId: string,
    _waitlistEntryId: string,
  ) {
    return this.waitlistOwner;
  }

  async isOfferingVisible(
    _scope: OrganizationOperationScope,
    _principalId: string | null,
    _serviceOfferingId: string,
  ) {
    return this.offeringVisible;
  }
}

function expectOrganizationScope(
  scope: SystemOperationScope | OrganizationOperationScope,
) {
  expect(requireCreatedOperationScope(scope)).toBe(scope);
  expect(scope).toMatchObject({
    kind: "ORGANIZATION",
    organizationId: "organization-1",
    requestId: "request-1",
  });
}

test("schedule replacement validates a wire DTO before calling the typed repository", () => {
  const route = CORE_ROUTES.find(({ operationId }) => operationId === "schedule.replace")!;
  const input = {
    body: { schedule: {
      timeZone: "America/New_York",
      rules: [{ weekdays: [1], intervals: [{ startTime: "09:10", endTime: "17:10" }] }],
      exceptions: [], duration: { kind: "FIXED", minutes: 30 }, startIncrementMinutes: 30,
      setupBufferMinutes: 0, cleanupBufferMinutes: 0, leadTimeMinutes: 0, bookingHorizonMinutes: 10080,
    } },
    context: requestContext(),
    idempotencyKey: undefined,
    parameters: { ownerKind: "resources", ownerId: "room" },
    query: {},
  };
  const [command] = coreRouteArguments(route, input) as [{ schedule: Parameters<typeof requireCreatedSchedule>[0] }];
  expect(requireCreatedSchedule(command.schedule).timeZone).toBe("America/New_York");
  expect(() => coreRouteArguments(route, { ...input, body: { schedule: {} } })).toThrow(TypeError);
});

describe("public authorization service", () => {
  test("keeps a granted catalog read when an unrelated manager assignment is added", async () => {
    const state = new AuthorizationStateFixture();
    state.managedScopes = false;
    state.offeringScope = "scope-other";
    const permissionId = "reserbase.catalog.read";
    const context = requestContext({
      principalId: "principal-1", organizationId: "organization-1", permissionIds: [permissionId],
    });
    const service = createPublicAuthorizationService({ state });
    state.currentMembership = membership({ roles: ["MANAGER"], scopeIds: ["scope-root"], permissionIds: [permissionId] });
    const target = { catalogTarget: { kind: "SERVICE_OFFERING", targetId: "offering-1" } } as const;
    await expect(service.authorize(context, operation("serviceOffering.read"), target))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    state.currentMembership = membership({ roles: ["MANAGER", "CUSTOMER"], scopeIds: ["scope-root"], permissionIds: [permissionId] });
    expectOrganizationScope(await service.authorize(context, operation("serviceOffering.read"), target));
  });

  test("authorizes a scope collection while requiring an existing scope for detail", async () => {
    const state = new AuthorizationStateFixture();
    const permissionId = "reserbase.scope.read";
    state.currentMembership = membership({ roles: ["ORG_ADMIN"], permissionIds: [permissionId] });
    const context = requestContext({
      principalId: "principal-1", organizationId: "organization-1", permissionIds: [permissionId],
    });
    const service = createPublicAuthorizationService({ state });
    expectOrganizationScope(await service.authorize(context, operation("scope.list"), {}));
    await expect(service.authorize(context, operation("scope.read"), {}))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("carries linked catalog access to detail and collection handlers", async () => {
    const state = new AuthorizationStateFixture();
    const permissionIds = ["reserbase.catalog.read"];
    const context = requestContext({ principalId: "principal-1", organizationId: "organization-1", permissionIds });
    state.currentMembership = membership({ roles: ["CUSTOMER"], permissionIds });
    const authorization = createPublicAuthorizationService({ state: Object.assign(state, {
      async findRecordScopeIds() { return ["scope-root"]; },
    }) });
    for (const [family, kind] of [["service", "SERVICE"], ["resourcePool", "RESOURCE_POOL"]] as const) {
      await expect(authorization.authorize(context, operation(`${family}.list`), {}))
        .resolves.toMatchObject({ readAccess: { kind: "LINKED_CATALOG" } });
      await expect(authorization.authorize(context, operation(`${family}.read`), { recordScopeTarget: { kind, id: "record" } }))
        .resolves.toMatchObject({ readAccess: { kind: "LINKED_CATALOG" } });
    }
  });

  test("requires persisted targets for scoped series and finance operations", async () => {
    const state = new AuthorizationStateFixture();
    const permissions = ["reserbase.booking-series.manage", "reserbase.payment.manage", "reserbase.refund.manage", "reserbase.waitlist.manage"];
    state.currentMembership = membership({ roles: ["MANAGER"], scopeIds: ["scope-root"], permissionIds: permissions });
    const context = requestContext({ principalId: "principal-1", organizationId: "organization-1", permissionIds: permissions });
    const authorization = createPublicAuthorizationService({ state: Object.assign(state, {
      async findBookingSeriesAuthorityTarget() { return { scopeNodeIds: ["scope-root"], resourceIds: ["room"] }; },
      async findRecordScopeIds() { return ["scope-root"]; },
    }) });
    const operations = [
      ["bookingSeries.read", { bookingSeriesId: "series" }],
      ["paymentIntent.reconcile", { recordScopeTarget: { kind: "PAYMENT_INTENT", id: "payment" } }],
      ["refundIntent.createFull", { recordScopeTarget: { kind: "PAYMENT_INTENT", id: "payment" } }],
      ["refundIntent.reconcile", { recordScopeTarget: { kind: "REFUND_INTENT", id: "refund" } }],
      ["waitlist.promote", { recordScopeTarget: { kind: "WAITLIST_ENTRY", id: "entry" } }],
    ] as const;
    for (const [operationId, target] of operations) {
      state.managedScopes = true;
      expectOrganizationScope(await authorization.authorize(context, operation(operationId), target));
      state.managedScopes = false;
      await expect(authorization.authorize(context, operation(operationId), target))
        .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    }
    const incomplete = new AuthorizationStateFixture();
    incomplete.currentMembership = state.currentMembership;
    await expect(createPublicAuthorizationService({ state: incomplete })
      .authorize(context, operation("bookingSeries.read"), { bookingSeriesId: "series" }))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("binds the payment creation and cancellation grant to booking participation", async () => {
    const state = new AuthorizationStateFixture();
    const permissionIds = ["reserbase.payment.create"];
    const context = requestContext({ principalId: "principal-1", organizationId: "organization-1", permissionIds });
    state.currentMembership = membership({ roles: ["CUSTOMER"], permissionIds });
    const authorization = createPublicAuthorizationService({ state });
    const creation = operation("paymentIntent.create");
    const cancellation = operation("paymentIntent.cancel");
    const payment = { recordScopeTarget: { kind: "PAYMENT_INTENT", id: "payment-1" } } as const;

    await expect(authorization.authorize(context, creation, { bookingId: "booking-1" }))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    state.bookingOwnerOrParticipant = true;
    expectOrganizationScope(await authorization.authorize(context, creation, { bookingId: "booking-1" }));
    await expect(authorization.authorize(context, cancellation, { ...payment, bookingId: "booking-1" }))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });

    const withPayment = createPublicAuthorizationService({ state: Object.assign(state, {
      async findPaymentBookingId(_scope: OrganizationOperationScope, paymentIntentId: string) {
        return paymentIntentId === "payment-1" ? "booking-1" : null;
      },
    }) });
    expectOrganizationScope(await withPayment.authorize(context, cancellation, payment));
    state.bookingOwnerOrParticipant = false;
    await expect(withPayment.authorize(context, cancellation, payment))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("authorizes hold confirmation only for a current booking participant with the booking grant", async () => {
    const state = new AuthorizationStateFixture();
    const permissionIds = ["reserbase.booking.create"];
    const context = requestContext({ principalId: "principal-1", organizationId: "organization-1", permissionIds });
    const authorization = createPublicAuthorizationService({ state });
    const authorize = () => authorization.authorize(context, operation("booking.confirmHold"), { bookingId: "hold" });
    state.currentMembership = membership({ roles: ["CUSTOMER"], permissionIds });
    state.bookingOwnerOrParticipant = true;
    expectOrganizationScope(await authorize());
    state.bookingOwnerOrParticipant = false;
    await expect(authorize()).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    state.bookingOwnerOrParticipant = true;
    state.currentMembership = membership({ roles: ["CUSTOMER"], permissionIds: [] });
    await expect(authorize()).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });
  test("creates a system scope only after current SYSTEM_ADMIN verification", async () => {
    const state = new AuthorizationStateFixture();
    const service = createPublicAuthorizationService({ state });
    const context = requestContext({
      principalId: "principal-1",
      permissionIds: ["reserbase.system-organization.manage"],
    });

    await expect(service.authorize(
      context,
      operation("systemOrganization.create"),
      {},
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });

    state.systemAdministrators.add("principal-1");
    const scope = await service.authorize(
      context,
      operation("systemOrganization.create"),
      {},
    );
    expect(requireCreatedOperationScope(scope)).toBe(scope);
    expect(scope).toMatchObject({
      kind: "SYSTEM",
      principal: { kind: "principal", principalId: "principal-1" },
      requestId: "request-1",
    });
  });

  test("authorizes current organization administrators from active persisted membership", async () => {
    const state = new AuthorizationStateFixture();
    state.currentMembership = membership({
      roles: ["ORG_ADMIN"],
      permissionIds: ["reserbase.organization.manage"],
    });
    const service = createPublicAuthorizationService({ state });

    const scope = await service.authorize(
      requestContext({
        principalId: "principal-1",
        organizationId: "organization-1",
        permissionIds: ["reserbase.organization.manage"],
      }),
      operation("organization.update"),
      {},
    );
    expectOrganizationScope(scope);
  });

  test("requires both the request candidate and current organization permission", async () => {
    const state = new AuthorizationStateFixture();
    state.currentMembership = membership({
      roles: ["ORG_ADMIN"],
      permissionIds: ["reserbase.organization.manage"],
    });
    const service = createPublicAuthorizationService({ state });

    await expect(service.authorize(
      requestContext({
        principalId: "principal-1",
        organizationId: "organization-1",
      }),
      operation("organization.update"),
      {},
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });

    state.organizationActive = false;
    await expect(service.authorize(
      requestContext({
        principalId: "principal-1",
        organizationId: "organization-1",
        permissionIds: ["reserbase.organization.manage"],
      }),
      operation("organization.update"),
      {},
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("bounds manager scope authority to every target in the current subtree", async () => {
    const state = new AuthorizationStateFixture();
    state.currentMembership = membership({
      roles: ["MANAGER"],
      scopeIds: ["scope-root"],
      permissionIds: ["reserbase.scope.manage"],
    });
    const service = createPublicAuthorizationService({ state });
    const context = requestContext({
      principalId: "principal-1",
      organizationId: "organization-1",
      permissionIds: ["reserbase.scope.manage"],
    });
    const target = { scopeNodeIds: ["scope-child"] };

    expectOrganizationScope(await service.authorize(
      context,
      operation("scope.move"),
      target,
    ));

    state.managedScopes = false;
    await expect(service.authorize(
      context,
      operation("scope.move"),
      target,
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("authorizes booking rejection from persisted scope and allocations", async () => {
    const state = new AuthorizationStateFixture();
    state.currentMembership = membership({
      roles: ["MANAGER"],
      scopeIds: ["scope-root"],
      permissionIds: ["reserbase.booking.approve"],
    });
    const context = requestContext({
      principalId: "principal-1",
      organizationId: "organization-1",
      permissionIds: ["reserbase.booking.approve"],
    });
    let allocations: readonly string[] = ["committed-stylist"];
    const service = createPublicAuthorizationService({
      state: Object.assign(state, {
        async findBookingAuthorityTarget(scope: OrganizationOperationScope, bookingId: string) {
          return scope.organizationId === "organization-1" && bookingId === "booking-1"
            ? { scopeNodeId: "salon", resourceIds: allocations }
            : null;
        },
      }),
    });
    const target = { bookingId: "booking-1" };
    expectOrganizationScope(await service.authorize(context, operation("booking.reject"), target));
    state.managerResources = false;
    await expect(service.authorize(context, operation("booking.reject"), {
      ...target, resourceIds: ["untrusted-request-stylist"],
    })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    allocations = [];
    expectOrganizationScope(await service.authorize(context, operation("booking.reject"), target));
    state.managedScopes = false;
    await expect(service.authorize(context, operation("booking.reject"), target))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("requires organization administrators to resolve every scoped target", async () => {
    const state = new AuthorizationStateFixture();
    state.currentMembership = membership({
      roles: ["ORG_ADMIN"],
      permissionIds: ["reserbase.scope.read"],
    });
    state.scopeTargetsExist = false;
    const service = createPublicAuthorizationService({ state });

    await expect(service.authorize(
      requestContext({
        principalId: "principal-1",
        organizationId: "organization-1",
        permissionIds: ["reserbase.scope.read"],
      }),
      operation("scope.read"),
      { scopeNodeIds: ["other-organization-scope"] },
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("supports employee-owned or assigned resources without widening resource authority", async () => {
    const state = new AuthorizationStateFixture();
    state.currentMembership = membership({
      roles: ["EMPLOYEE"],
      permissionIds: ["reserbase.booking.assign"],
    });
    const service = createPublicAuthorizationService({ state: Object.assign(state, {
      async findBookingAuthorityTarget() { return { scopeNodeId: "scope-other", resourceIds: ["resource-1"] }; },
    }) });
    const context = requestContext({
      principalId: "principal-1",
      organizationId: "organization-1",
      permissionIds: ["reserbase.booking.assign"],
    });
    const target = { bookingId: "booking-1", resourceIds: ["resource-2"] };

    expectOrganizationScope(await service.authorize(
      context,
      operation("booking.assign"),
      target,
    ));

    state.employeeResources = false;
    await expect(service.authorize(
      context,
      operation("booking.assign"),
      target,
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });

    state.employeeResources = true;
    await expect(service.authorize(
      context,
      operation("booking.assign"),
      { resourceIds: [] },
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("authorizes customer booking participation and the remaining ownership relations", async () => {
    const state = new AuthorizationStateFixture();
    state.bookingOwnerOrParticipant = true;
    state.catalogOwner = true;
    state.bookingSeriesOwner = true;
    state.waitlistOwner = true;
    state.currentMembership = membership({
      roles: ["CUSTOMER"],
      permissionIds: [
        "reserbase.booking.read",
        "reserbase.catalog.publish",
        "reserbase.booking-series.read",
        "reserbase.waitlist.read",
      ],
    });
    const service = createPublicAuthorizationService({ state });
    const authorize = (
      operationId: string,
      permissionId: string,
      target: PublicAuthorizationTarget,
    ) => service.authorize(
      requestContext({
        principalId: "principal-1",
        organizationId: "organization-1",
        permissionIds: [permissionId],
      }),
      operation(operationId),
      target,
    );

    expectOrganizationScope(await authorize(
      "booking.read",
      "reserbase.booking.read",
      { bookingId: "booking-1" },
    ));
    expectOrganizationScope(await authorize(
      "resource.update",
      "reserbase.catalog.publish",
      { catalogTarget: { kind: "RESOURCE", targetId: "resource-1" } },
    ));
    expectOrganizationScope(await authorize(
      "bookingSeries.read",
      "reserbase.booking-series.read",
      { bookingSeriesId: "series-1" },
    ));
    expectOrganizationScope(await authorize(
      "waitlist.readOwn",
      "reserbase.waitlist.read",
      { waitlistEntryId: "waitlist-1" },
    ));

    expectOrganizationScope(await authorize(
      "resource.create",
      "reserbase.catalog.publish",
      {
        catalogTarget: {
          kind: "REQUEST_PRINCIPAL",
          principalId: "principal-1",
        },
      },
    ));
    await expect(authorize(
      "resource.create",
      "reserbase.catalog.publish",
      {
        catalogTarget: {
          kind: "REQUEST_PRINCIPAL",
          principalId: "other-principal",
        },
      },
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    await expect(authorize(
      "resource.update",
      "reserbase.catalog.publish",
      {
        catalogTarget: {
          kind: "REQUEST_PRINCIPAL",
          principalId: "principal-1",
        },
      },
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("allows anonymous access only through current visible-offering state", async () => {
    const state = new AuthorizationStateFixture();
    state.offeringVisible = true;
    const service = createPublicAuthorizationService({ state });
    const context = requestContext({ organizationId: "organization-1" });
    const target = { visibleServiceOfferingId: "offering-1" };

    expectOrganizationScope(await service.authorize(
      context,
      operation("availability.read"),
      target,
    ));

    state.offeringVisible = false;
    await expect(service.authorize(
      context,
      operation("availability.read"),
      target,
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("rejects inactive membership even when the request carries a stale permission", async () => {
    const state = new AuthorizationStateFixture();
    state.currentMembership = membership({
      roles: ["ORG_ADMIN"],
      state: "INACTIVE",
      permissionIds: ["reserbase.organization.manage"],
    });
    const service = createPublicAuthorizationService({ state });

    await expect(service.authorize(
      requestContext({
        principalId: "principal-1",
        organizationId: "organization-1",
        permissionIds: ["reserbase.organization.manage"],
      }),
      operation("organization.update"),
      {},
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("normalizes hidden and cross-organization targets to the same denial", async () => {
    const state = new AuthorizationStateFixture();
    state.currentMembership = membership({
      roles: ["MANAGER"],
      scopeIds: ["scope-root"],
      permissionIds: ["reserbase.scope.read"],
    });
    const service = createPublicAuthorizationService({ state });
    const context = requestContext({
      principalId: "principal-1",
      organizationId: "organization-1",
      permissionIds: ["reserbase.scope.read"],
    });

    state.scopeTargetsExist = false;
    await expect(service.authorize(
      context,
      operation("scope.read"),
      { scopeNodeIds: ["missing-scope"] },
    )).rejects.toMatchObject({
      code: "AUTHORIZATION_DENIED",
      message: "The public operation is not authorized.",
    });
    state.scopeTargetsExist = true;
    state.managedScopes = false;
    await expect(service.authorize(
      context,
      operation("scope.read"),
      { scopeNodeIds: ["other-organization-scope"] },
    )).rejects.toMatchObject({
      code: "AUTHORIZATION_DENIED",
      message: "The public operation is not authorized.",
    });
  });

  test("requires resource scope authority over the persisted target and every destination", async () => {
    const state = new AuthorizationStateFixture();
    const permissionIds = ["reserbase.catalog.manage", "reserbase.catalog.read"];
    state.currentMembership = membership({
      roles: ["MANAGER"], scopeIds: ["scope-root"], permissionIds,
    });
    const service = createPublicAuthorizationService({ state });
    const context = requestContext({
      principalId: "principal-1", organizationId: "organization-1", permissionIds,
    });
    const target = {
      catalogTarget: { kind: "RESOURCE" as const, targetId: "stored-room" },
    };

    expectOrganizationScope(await service.authorize(context, operation("resource.read"), target));
    expectOrganizationScope(await service.authorize(context, operation("resource.update"), target));
    state.managerResources = false;
    await expect(service.authorize(context, operation("resource.update"), {
      ...target, scopeNodeIds: ["allowed-destination"],
    })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    state.managerResources = true;
    state.managedScopes = false;
    await expect(service.authorize(context, operation("resource.update"), {
      ...target, scopeNodeIds: ["forbidden-destination"],
    })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    state.resourceTargetsExist = false;
    await expect(service.authorize(context, operation("resource.read"), target))
      .rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("resolves an offering policy against the stored organization scope", async () => {
    const state = new AuthorizationStateFixture();
    const permissionIds = ["reserbase.policy.read"];
    state.currentMembership = membership({
      roles: ["MANAGER"], scopeIds: ["scope-root"], permissionIds,
    });
    state.offeringScope = "stored-offering-scope";
    const authorization = createPublicAuthorizationService({ state });
    const context = requestContext({ principalId: "principal-1", organizationId: "organization-1", permissionIds });
    const target = {
      catalogTarget: { kind: "SERVICE_OFFERING" as const, targetId: "offering-1" },
    };
    expectOrganizationScope(await authorization.authorize(context, operation("policy.readResolved"), target));
    state.offeringScope = null;
    await expect(authorization.authorize(context, operation("policy.readResolved"), {
      ...target, scopeNodeIds: ["caller-selected-scope"],
    })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  });

  test("re-reads a publication grant and observes current revocation", async () => {
    const state = new AuthorizationStateFixture();
    state.catalogOwner = true;
    state.currentMembership = membership({
      roles: ["CUSTOMER"],
      permissionIds: ["reserbase.catalog.publish"],
    });
    const service = createPublicAuthorizationService({ state });
    const context = requestContext({
      principalId: "principal-1",
      organizationId: "organization-1",
      permissionIds: ["reserbase.catalog.publish"],
    });
    const target = {
      catalogTarget: { kind: "RESOURCE" as const, targetId: "resource-1" },
    };

    expectOrganizationScope(await service.authorize(
      context,
      operation("resource.update"),
      target,
    ));

    state.currentMembership = membership({
      roles: ["CUSTOMER"],
      permissionIds: [],
    });
    await expect(service.authorize(
      context,
      operation("resource.update"),
      target,
    )).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    expect(state.membershipReads).toBe(2);
  });

  test("rejects proxied and accessor-bearing inputs without invoking user code", async () => {
    const state = new AuthorizationStateFixture();
    const service = createPublicAuthorizationService({ state });
    let reads = 0;
    const proxiedContext = new Proxy(requestContext(), {
      get() {
        reads += 1;
        throw new Error("context get trap must not run");
      },
      ownKeys() {
        reads += 1;
        throw new Error("context ownKeys trap must not run");
      },
    });
    const accessorTarget = Object.defineProperty({}, "bookingId", {
      enumerable: true,
      get() {
        reads += 1;
        return "booking-1";
      },
    });
    const nestedPrincipalProxy = new Proxy(
      { kind: "principal" as const, principalId: "principal-1" },
      {
        get() {
          reads += 1;
          throw new Error("principal get trap must not run");
        },
        ownKeys() {
          reads += 1;
          throw new Error("principal ownKeys trap must not run");
        },
      },
    );
    const permissionWithAccessor = Object.defineProperty({}, "permissionId", {
      enumerable: true,
      get() {
        reads += 1;
        return "reserbase.booking.read";
      },
    });

    await expect(service.authorize(
      proxiedContext,
      operation("booking.read"),
      {},
    )).rejects.toThrow(TypeError);
    await expect(service.authorize(
      requestContext({
        principalId: "principal-1",
        organizationId: "organization-1",
        permissionIds: ["reserbase.booking.read"],
      }),
      operation("booking.read"),
      accessorTarget,
    )).rejects.toThrow(TypeError);
    await expect(service.authorize(
      {
        ...requestContext({ organizationId: "organization-1" }),
        principal: nestedPrincipalProxy,
      },
      operation("booking.read"),
      {},
    )).rejects.toThrow(TypeError);
    await expect(service.authorize(
      ({
        ...requestContext({
          principalId: "principal-1",
          organizationId: "organization-1",
        }),
        permissions: [permissionWithAccessor],
      }) as unknown as ReserbaseRequestContext,
      operation("booking.read"),
      {},
    )).rejects.toThrow(TypeError);
    expect(reads).toBe(0);
  });
});

test("occurrence mutations require the persisted scope even with an authorized destination", async () => {
  class OccurrenceAuthorizationFixture extends AuthorizationStateFixture {
    async findOccurrenceScope(scope: OrganizationOperationScope, occurrenceId: string) {
      return scope.organizationId === "organization-1" && occurrenceId === "occurrence-1"
        ? "scope-current"
        : null;
    }

    override async isEveryScopeWithin(
      _scope: OrganizationOperationScope,
      assigned: readonly string[],
      requested: readonly string[],
    ) {
      return requested.every((scopeId) => assigned.includes(scopeId));
    }
  }
  const state = new OccurrenceAuthorizationFixture();
  const permissionIds = ["reserbase.occurrence.manage"];
  const authorization = createPublicAuthorizationService({ state });
  const actor = requestContext({
    organizationId: "organization-1",
    principalId: "principal-1",
    permissionIds,
  });
  state.currentMembership = membership({
    permissionIds, roles: ["MANAGER"], scopeIds: ["scope-destination"],
  });
  await expect(authorization.authorize(actor, operation("occurrence.update"), {
    occurrenceId: "occurrence-1",
    scopeNodeIds: ["scope-destination"],
  })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  state.currentMembership = membership({
    permissionIds, roles: ["MANAGER"], scopeIds: ["scope-current"],
  });
  await expect(authorization.authorize(actor, operation("occurrence.deactivate"), {
    occurrenceId: "occurrence-1",
  })).resolves.toMatchObject({ kind: "ORGANIZATION", organizationId: "organization-1" });
  await expect(authorization.authorize(actor, operation("occurrence.deactivate"), {
    occurrenceId: "other-tenant-occurrence",
  })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
});
