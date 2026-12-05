import {
  createApplicationResult,
  createFixedOccurrenceWaitlistTarget,
  createPublicCursorQuery,
  createWaitlistEntry,
  requireOrganizationContext,
  type ApplicationResult,
  type OperationScope,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import {
  CORE_OPERATION_IDS,
  createBookingQueryService,
  createCatalogService,
  createCredentialOperationServices,
  createCoreOperationServices,
  createIdentityOperationServices,
  createMembershipService,
  createOneTimeSecretIssuance,
  createOAuthManagementOperationServices,
  createOccurrenceService,
  createPolicyService,
  createScheduleAvailabilityService,
  createScopeService,
  createWaitlistService,
  type CoreOperationId,
  type OrganizationMutationInput,
  type OrganizationMutationSupport,
  type OneTimeSecretIssuance,
  type PublicOperationHandler,
  type PublicOperationResult,
} from "../src/index.js";

const principalId = "principal-contract";
const context = requireOrganizationContext({
  principal: { kind: "principal", principalId },
  organizationId: "organization-contract",
  locale: "en",
  timeZone: "UTC",
  permissions: [],
  requestId: "request-contract",
});
const query = createPublicCursorQuery({ limit: 2 });

const PREVIOUSLY_PROVEN_OPERATION_IDS = Object.freeze([
  "systemOrganization.list",
  "systemOrganization.read",
  "systemOrganization.create",
  "systemOrganization.update",
  "systemOrganization.deactivate",
  "organization.read",
  "organization.update",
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
  "bookingSeries.create",
  "bookingSeries.editOccurrence",
  "bookingSeries.splitForward",
  "bookingSeries.editWhole",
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
] as const satisfies readonly CoreOperationId[]);

const CORRECTIVE_OPERATION_IDS = Object.freeze([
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
  "bookingSeries.read",
  "waitlist.join",
  "waitlist.readOwn",
  "waitlist.leave",
  "waitlist.accept",
  "waitlist.listManaged",
  "waitlist.promote",
] as const satisfies readonly CoreOperationId[]);

const CORRECTIVE_MUTATION_IDS = Object.freeze([
  "scope.create",
  "scope.update",
  "scope.move",
  "scope.deactivate",
  "membership.create",
  "membership.update",
  "membership.deactivate",
  "resource.create",
  "resource.update",
  "resource.deactivate",
  "resourcePool.create",
  "resourcePool.update",
  "resourcePool.deactivate",
  "service.create",
  "service.update",
  "service.deactivate",
  "serviceOffering.create",
  "serviceOffering.update",
  "serviceOffering.deactivate",
  "policy.putOverride",
  "policy.removeOverride",
  "schedule.replace",
  "occurrence.create",
  "occurrence.update",
  "occurrence.deactivate",
  "waitlist.join",
  "waitlist.leave",
] as const satisfies readonly CoreOperationId[]);

function value(label: string) {
  return Object.freeze({ label });
}

function page(label: string) {
  return Object.freeze({
    items: Object.freeze([value(label)]),
    nextCursor: null,
  });
}

function requireOrganizationScope(scope: OperationScope) {
  expect(scope).toMatchObject({
    kind: "ORGANIZATION",
    organizationId: context.organizationId,
  });
}

function provenElsewhere(): PublicOperationHandler {
  return async () => createApplicationResult({
    category: "VALUE",
    payload: null,
  });
}

function issuanceProvenElsewhere(): PublicOperationHandler<
  OneTimeSecretIssuance
> {
  return async () => createOneTimeSecretIssuance({
    resource: Object.freeze({
      clientId: "fixture-client",
      clientType: "CONFIDENTIAL",
    }),
    secret: "fixture-client-secret",
  });
}

function mutationHarness() {
  const inputs: OrganizationMutationInput[] = [];
  const support: OrganizationMutationSupport = Object.freeze({
    async execute(
      suppliedContext: TrustedOrganizationContext,
      input: OrganizationMutationInput,
    ) {
      expect(suppliedContext).toBe(context);
      inputs.push(input);
      const payload = await input.run();
      return createApplicationResult({
        category: input.category,
        payload: input.category === "EMPTY" ? null : payload,
      });
    },
  });
  return { inputs, support };
}

function mutableRepository(label: string) {
  return {
    insert: vi.fn(async () => value(`${label}.created`)),
    update: vi.fn(async () => value(`${label}.updated`)),
    deactivate: vi.fn(async () => value(`${label}.deactivated`)),
  };
}

describe("public operation service contracts", () => {
  test("binds every identity and credential operation to its concrete factory", () => {
    const systemMutationExecutor = {
      execute: vi.fn(async (_scope, execution) => (
        createApplicationResult(await execution.run())
      )),
    };
    const systemAudit = {
      append: vi.fn(async () => ({ auditEntryId: "system-audit" })),
    };
    const identity = createIdentityOperationServices({
      audit: systemAudit as never,
      identity: {
        async listUserPage() {
          return { items: [], nextCursor: null };
        },
        async createUser({ principalId }) {
          return { principalId };
        },
        async listSessionPage() {
          return { items: [], nextCursor: null };
        },
        async revokeSession() {},
        async readMultiFactor({ principalId }) {
          return { principalId, totpEnabled: false };
        },
        async resetMultiFactor() {},
      },
      mutationExecutor: systemMutationExecutor,
    });
    const oauth = createOAuthManagementOperationServices({
      audit: systemAudit as never,
      mutationExecutor: systemMutationExecutor,
      oauthClients: {
        async list() {
          return { items: [], nextCursor: null };
        },
        async register({ clientId }) {
          return { clientId };
        },
        async revoke() { return true; },
      },
      signingKeys: {
        async list() {
          return { items: [], nextCursor: null };
        },
        async rotate() {
          return { keyId: "key-created" };
        },
        async revoke() { return true; },
      },
      externalIdentities: {
        async list() {
          return { items: [], nextCursor: null };
        },
        async link(input) {
          return {
            externalIdentityId: "external-identity-created",
            issuer: input.issuer,
            principalId: input.principalId,
            createdAt: "2026-08-01T00:00:00.000Z",
            revokedAt: null,
          };
        },
        async revoke() { return true; },
      },
    });
    const organizationMutation = mutationHarness();
    const credential = createCredentialOperationServices({
      audit: {
        async append(suppliedContext, input) {
          return {
            ...input,
            organizationId: suppliedContext.organizationId,
            actorPrincipalId: principalId,
            requestId: suppliedContext.requestId,
            timestamp: "2026-08-01T00:00:00.000Z",
          };
        },
        async list() { return []; },
      },
      credentials: {
        async listApiCredentials() {
          return [];
        },
        async createApiCredential() {
          return {
            credential: { credentialId: "api-credential-created" },
            secret: "api-secret",
          };
        },
        async revokeApiCredential() {
          return true;
        },
        async listApplicationPasswords() {
          return [];
        },
        async createApplicationPassword() {
          return {
            credential: {
              applicationPasswordId: "application-password-created",
            },
            secret: "application-password-secret",
          };
        },
        async revokeApplicationPassword() {
          return true;
        },
      },
      mutations: organizationMutation.support,
    });
    const other = () => provenElsewhere();
    const operations = createCoreOperationServices({
      systemOrganization: {
        list: other(), read: other(), create: other(), update: other(),
        deactivate: other(),
      },
      organization: { read: other(), update: other() },
      scope: {
        list: other(), read: other(), create: other(), update: other(),
        move: other(), deactivate: other(),
      },
      membership: {
        list: other(), read: other(), create: other(), update: other(),
        deactivate: other(),
      },
      resource: {
        list: other(), read: other(), create: other(), update: other(),
        deactivate: other(),
      },
      resourcePool: {
        list: other(), read: other(), create: other(), update: other(),
        deactivate: other(),
      },
      service: {
        list: other(), read: other(), create: other(), update: other(),
        deactivate: other(),
      },
      serviceOffering: {
        list: other(), read: other(), create: other(), update: other(),
        deactivate: other(),
      },
      policy: {
        readResolved: other(), putOverride: other(), removeOverride: other(),
      },
      schedule: { read: other(), replace: other() },
      availability: { read: other() },
      occurrence: {
        list: other(), read: other(), create: other(), update: other(),
        deactivate: other(),
      },
      booking: {
        list: other(), read: other(), create: other(), approve: other(),
        reject: other(), assign: other(), reassign: other(),
        reschedule: other(), changePartySize: other(), cancel: other(),
        confirmHold: other(),
        complete: other(), markNoShow: other(),
      },
      bookingSeries: {
        read: other(), create: other(), editOccurrence: other(),
        splitForward: other(), editWhole: other(),
      },
      waitlist: {
        join: other(), readOwn: other(), leave: other(), accept: other(), listManaged: other(),
        promote: other(),
      },
      webhookSubscription: {
        create: issuanceProvenElsewhere(), read: other(), update: other(),
        disable: other(), rotate: issuanceProvenElsewhere(), test: other(),
        inspect: other(),
      },
      paymentIntent: { create: other(), cancel: other(), reconcile: other() },
      refundIntent: { createFull: other(), createPartial: other(), reconcile: other() },
      notificationTemplate: {
        list: other(), read: other(), put: other(), disable: other(),
      },
      providerState: { list: other() },
      deadLetter: { list: other(), read: other(), replay: other() },
      audit: { list: other(), read: other() },
      user: identity.user,
      authSession: identity.authSession,
      multiFactor: identity.multiFactor,
      oauthClient: oauth.oauthClient,
      signingKey: oauth.signingKey,
      externalIdentity: oauth.externalIdentity,
      apiCredential: credential.apiCredential,
      applicationPassword: credential.applicationPassword,
    });

    const expected = {
      "user.list": identity.user.list,
      "user.create": identity.user.create,
      "authSession.list": identity.authSession.list,
      "authSession.revoke": identity.authSession.revoke,
      "multiFactor.read": identity.multiFactor.read,
      "multiFactor.reset": identity.multiFactor.reset,
      "oauthClient.list": oauth.oauthClient.list,
      "oauthClient.create": oauth.oauthClient.create,
      "oauthClient.revoke": oauth.oauthClient.revoke,
      "signingKey.list": oauth.signingKey.list,
      "signingKey.rotate": oauth.signingKey.rotate,
      "signingKey.revoke": oauth.signingKey.revoke,
      "externalIdentity.list": oauth.externalIdentity.list,
      "externalIdentity.link": oauth.externalIdentity.link,
      "externalIdentity.revoke": oauth.externalIdentity.revoke,
      "apiCredential.list": credential.apiCredential.list,
      "apiCredential.create": credential.apiCredential.create,
      "apiCredential.revoke": credential.apiCredential.revoke,
      "applicationPassword.list": credential.applicationPassword.list,
      "applicationPassword.create": credential.applicationPassword.create,
      "applicationPassword.revoke": credential.applicationPassword.revoke,
    } as const satisfies Partial<Record<
      CoreOperationId,
      PublicOperationHandler<PublicOperationResult>
    >>;
    for (const [operationId, handler] of Object.entries(expected)) {
      expect(operations[operationId as CoreOperationId]).toBe(handler);
    }
    expect(Object.keys(operations)).toEqual(CORE_OPERATION_IDS);
  });

  test("executes the 49 previously unproven entries through concrete factories", async () => {
    const mutation = mutationHarness();
    const scopeQueries = {
      list: vi.fn(async (scope: OperationScope) => {
        requireOrganizationScope(scope);
        return page("scope.list");
      }),
      findById: vi.fn(async (scope: OperationScope) => {
        requireOrganizationScope(scope);
        return value("scope.read");
      }),
    };
    const scopeRecords = {
      updateDetails: vi.fn(async () => value("scope.updated")),
    };
    const scopeHierarchy = {
      createScope: vi.fn(async () => value("scope.created")),
      moveScope: vi.fn(async () => value("scope.moved")),
    };
    const scope = createScopeService({
      queries: scopeQueries,
      records: scopeRecords,
      hierarchy: scopeHierarchy,
      mutationSupport: mutation.support,
    } as never);

    const membershipQueries = {
      list: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return page("membership.list");
      }),
      findById: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("membership.read");
      }),
    };
    const membershipMutations = {
      insert: vi.fn(async () => value("membership.created")),
      update: vi.fn(async () => value("membership.updated")),
      deactivate: vi.fn(async () => value("membership.deactivated")),
    };
    const membership = createMembershipService({
      queries: membershipQueries,
      mutations: membershipMutations,
      mutationSupport: mutation.support,
    } as never);

    const catalogQueries = {
      listResources: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return page("resource.list");
      }),
      findResource: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("resource.read");
      }),
      listResourcePools: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return page("resourcePool.list");
      }),
      findResourcePool: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("resourcePool.read");
      }),
      listServices: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return page("service.list");
      }),
      findService: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("service.read");
      }),
      listServiceOfferings: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return page("serviceOffering.list");
      }),
      findServiceOffering: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("serviceOffering.read");
      }),
    };
    const resources = mutableRepository("resource");
    const resourcePools = mutableRepository("resourcePool");
    const catalogServices = mutableRepository("service");
    const serviceOfferings = mutableRepository("serviceOffering");
    const catalog = createCatalogService({
      queries: catalogQueries,
      resources,
      resourcePools,
      services: catalogServices,
      serviceOfferings,
      mutationSupport: mutation.support,
    } as never);

    const policyQueries = {
      readResolved: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("policy.readResolved");
      }),
    };
    const policyMutations = {
      put: vi.fn(async () => value("policy.putOverride")),
      remove: vi.fn(async () => value("policy.removeOverride")),
    };
    const policy = createPolicyService({
      queries: policyQueries,
      mutations: policyMutations,
      mutationSupport: mutation.support,
    } as never);

    const scheduleQueries = {
      readSchedule: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("schedule.read");
      }),
      readAvailability: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return [value("availability.read")];
      }),
    };
    const scheduleMutations = {
      replace: vi.fn(async () => value("schedule.replace")),
    };
    const scheduleAvailability = createScheduleAvailabilityService({
      queries: scheduleQueries,
      mutations: scheduleMutations,
      mutationSupport: mutation.support,
    } as never);

    const occurrenceRepository = {
      list: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return page("occurrence.list");
      }),
      findById: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("occurrence.read");
      }),
      insert: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("occurrence.created");
      }),
      update: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("occurrence.updated");
      }),
      deactivate: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("occurrence.deactivated");
      }),
    };
    const occurrence = createOccurrenceService({
      repository: occurrenceRepository,
      mutationSupport: mutation.support,
    } as never);

    const bookingQueries = {
      list: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return page("booking.list");
      }),
      findById: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("booking.read");
      }),
      findSeriesById: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return value("bookingSeries.read");
      }),
    };
    const bookingQuery = createBookingQueryService({
      repository: bookingQueries,
    } as never);

    const waitlistTarget = createFixedOccurrenceWaitlistTarget({
      kind: "FIXED_OCCURRENCE",
      serviceOfferingId: "offering-contract",
      scopeNodeId: "scope-contract",
      occurrenceId: "occurrence-contract",
      bookingSeriesId: null,
      recurrenceId: null,
      capacityState: "FINITE",
    });
    const existingWaitlistEntry = createWaitlistEntry({
      organizationId: context.organizationId,
      waitlistEntryId: "waitlist-existing",
      createdByPrincipalId: principalId,
      target: waitlistTarget,
      quantity: 1,
      promotionPolicy: "FIFO_HOLD",
      state: "WAITING",
      eligibility: { status: "ELIGIBLE" },
      offerExpiresAt: null,
      promotionClaim: null,
      createdAt: "2026-07-21T00:00:00.000Z",
      updatedAt: "2026-07-21T00:00:00.000Z",
    });
    const waitlistQueries = {
      findById: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return existingWaitlistEntry;
      }),
      listManaged: vi.fn(async (operationScope: OperationScope) => {
        requireOrganizationScope(operationScope);
        return page("waitlist.listManaged");
      }),
    };
    const waitlistMutations = {
      insertConfigured: vi.fn(async (_trustedContext: unknown, entry: unknown) => entry),
      compareAndSetRemoved: vi.fn(async (
        _trustedContext: unknown,
        input: Readonly<{ removedEntry: unknown }>,
      ) => input.removedEntry),
    };
    const waitlist = createWaitlistService({
      queries: waitlistQueries,
      mutations: waitlistMutations,
      databaseTime: vi.fn(async () => "2026-07-21T00:01:00.000Z"),
      mutationSupport: mutation.support,
      promotion: {
        accept: vi.fn(async () => createApplicationResult({
          category: "VALUE",
          payload: { state: "PROMOTED" },
        })),
        promote: vi.fn(async () => createApplicationResult({
          category: "ACCEPTED",
          payload: { state: "NO_CANDIDATE" },
        })),
      },
    } as never);

    const operations = createCoreOperationServices({
      systemOrganization: {
        list: provenElsewhere(),
        read: provenElsewhere(),
        create: provenElsewhere(),
        update: provenElsewhere(),
        deactivate: provenElsewhere(),
      },
      organization: {
        read: provenElsewhere(),
        update: provenElsewhere(),
      },
      scope,
      membership,
      resource: catalog.resource,
      resourcePool: catalog.resourcePool,
      service: catalog.service,
      serviceOffering: catalog.serviceOffering,
      policy,
      schedule: scheduleAvailability.schedule,
      availability: scheduleAvailability.availability,
      occurrence,
      booking: {
        list: bookingQuery.list,
        read: bookingQuery.read,
        create: provenElsewhere(),
        approve: provenElsewhere(),
        reject: provenElsewhere(),
        assign: provenElsewhere(),
        reassign: provenElsewhere(),
        reschedule: provenElsewhere(),
        changePartySize: provenElsewhere(),
        cancel: provenElsewhere(),
        confirmHold: provenElsewhere(),
        complete: provenElsewhere(),
        markNoShow: provenElsewhere(),
      },
      bookingSeries: {
        read: bookingQuery.readSeries,
        create: provenElsewhere(),
        editOccurrence: provenElsewhere(),
        splitForward: provenElsewhere(),
        editWhole: provenElsewhere(),
      },
      waitlist,
      webhookSubscription: {
        create: issuanceProvenElsewhere(),
        read: provenElsewhere(),
        update: provenElsewhere(),
        disable: provenElsewhere(),
        rotate: issuanceProvenElsewhere(),
        test: provenElsewhere(),
        inspect: provenElsewhere(),
      },
      paymentIntent: {
        create: provenElsewhere(), cancel: provenElsewhere(),
        reconcile: provenElsewhere(),
      },
      refundIntent: {
        createFull: provenElsewhere(), createPartial: provenElsewhere(),
        reconcile: provenElsewhere(),
      },
      notificationTemplate: {
        list: provenElsewhere(), read: provenElsewhere(),
        put: provenElsewhere(), disable: provenElsewhere(),
      },
      providerState: { list: provenElsewhere() },
      deadLetter: {
        list: provenElsewhere(), read: provenElsewhere(),
        replay: provenElsewhere(),
      },
      audit: {
        list: provenElsewhere(),
        read: provenElsewhere(),
      },
      user: {
        list: provenElsewhere(),
        create: provenElsewhere(),
      },
      authSession: {
        list: provenElsewhere(),
        revoke: provenElsewhere(),
      },
      multiFactor: {
        read: provenElsewhere(),
        reset: provenElsewhere(),
      },
      oauthClient: {
        list: provenElsewhere(),
        create: issuanceProvenElsewhere(),
        revoke: provenElsewhere(),
      },
      signingKey: {
        list: provenElsewhere(),
        rotate: provenElsewhere(),
        revoke: provenElsewhere(),
      },
      externalIdentity: {
        list: provenElsewhere(),
        link: provenElsewhere(),
        revoke: provenElsewhere(),
      },
      apiCredential: {
        list: provenElsewhere(),
        create: issuanceProvenElsewhere(),
        revoke: provenElsewhere(),
      },
      applicationPassword: {
        list: provenElsewhere(),
        create: issuanceProvenElsewhere(),
        revoke: provenElsewhere(),
      },
    });
    const executed: CoreOperationId[] = [];
    const invoke = async (
      operationId: (typeof CORRECTIVE_OPERATION_IDS)[number],
      ...arguments_: readonly unknown[]
    ): Promise<ApplicationResult> => {
      executed.push(operationId);
      const handler = operations[operationId] as unknown as (
        ...values: readonly unknown[]
      ) => Promise<ApplicationResult>;
      return handler(context, ...arguments_);
    };

    await invoke("scope.list", query);
    await invoke("scope.read", "scope-contract");
    await invoke("scope.create", {
      scopeNodeId: "scope-created",
      displayName: "Created scope",
      kind: "LOCATION",
      parentScopeNodeId: null,
      state: "ACTIVE",
      idempotencyKey: "scope-create-key",
    });
    await invoke("scope.update", {
      scopeNodeId: "scope-contract",
      displayName: "Updated scope",
      idempotencyKey: "scope-update-key",
    });
    await invoke("scope.move", {
      scopeNodeId: "scope-contract",
      newParentScopeNodeId: "scope-parent",
      idempotencyKey: "scope-move-key",
    });
    await invoke("scope.deactivate", {
      scopeNodeId: "scope-contract",
      idempotencyKey: "scope-deactivate-key",
    });

    await invoke("membership.list", query);
    await invoke("membership.read", "membership-contract");
    await invoke("membership.create", {
      membershipId: "membership-created",
      principalId: "principal-created",
      roles: ["EMPLOYEE"],
      assignedScopeNodeIds: [],
      permissionIds: [],
      state: "ACTIVE",
      idempotencyKey: "membership-create-key",
    });
    await invoke("membership.update", {
      membershipId: "membership-contract",
      roles: ["MANAGER"],
      assignedScopeNodeIds: ["scope-contract"],
      permissionIds: ["reserbase.catalog.read"],
      idempotencyKey: "membership-update-key",
    });
    await invoke("membership.deactivate", {
      membershipId: "membership-contract",
      idempotencyKey: "membership-deactivate-key",
    });

    const catalogInputs = [
      ["resource", { resourceId: "resource-created" }],
      ["resourcePool", { resourcePoolId: "pool-created" }],
      ["service", { serviceId: "service-created" }],
      ["serviceOffering", { serviceOfferingId: "offering-created" }],
    ] as const;
    for (const [family, createValue] of catalogInputs) {
      await invoke(`${family}.list`, query);
      await invoke(`${family}.read`, `${family}-contract`);
      await invoke(`${family}.create`, {
        value: createValue,
        idempotencyKey: `${family}-create-key`,
      });
      await invoke(`${family}.update`, {
        id: `${family}-contract`,
        value: { displayName: `${family} updated` },
        idempotencyKey: `${family}-update-key`,
      });
      await invoke(`${family}.deactivate`, {
        id: `${family}-contract`,
        idempotencyKey: `${family}-deactivate-key`,
      });
    }

    const policyOwner = {
      organizationId: context.organizationId,
      kind: "ORGANIZATION",
      ownerId: context.organizationId,
    } as const;
    await invoke("policy.readResolved", {
      owner: policyOwner,
      policyKey: "approval",
    });
    await invoke("policy.putOverride", {
      assignment: {
        owner: policyOwner,
        policyKey: "approval",
        value: { state: "VALUE", value: { required: true } },
      },
      idempotencyKey: "policy-put-key",
    });
    await invoke("policy.removeOverride", {
      owner: policyOwner,
      policyKey: "approval",
      idempotencyKey: "policy-remove-key",
    });

    const scheduleOwner = { kind: "OFFERING", ownerId: "offering-contract" };
    await invoke("schedule.read", scheduleOwner);
    await invoke("schedule.replace", {
      owner: scheduleOwner,
      schedule: value("schedule-value"),
      idempotencyKey: "schedule-replace-key",
    });
    await invoke("availability.read", {
      serviceOfferingId: "offering-contract",
      startLocalDate: "2026-07-22",
      endLocalDate: "2026-07-23",
      durationMinutes: 60,
      displayTimeZone: "UTC",
    });

    const occurrenceValue = {
      serviceOfferingId: "offering-contract",
      scopeNodeId: "scope-contract",
      startInstant: "2026-07-22T10:00:00.000Z",
      endInstant: "2026-07-22T11:00:00.000Z",
      timeZone: "UTC",
      capacityState: "FINITE",
      capacity: 2,
    } as const;
    await invoke("occurrence.list", query);
    await invoke("occurrence.read", "occurrence-contract");
    await invoke("occurrence.create", {
      occurrenceId: "occurrence-created",
      ...occurrenceValue,
      idempotencyKey: "occurrence-create-key",
    });
    await invoke("occurrence.update", {
      occurrenceId: "occurrence-contract",
      ...occurrenceValue,
      idempotencyKey: "occurrence-update-key",
    });
    await invoke("occurrence.deactivate", {
      occurrenceId: "occurrence-contract",
      idempotencyKey: "occurrence-deactivate-key",
    });

    await invoke("booking.list", query);
    await invoke("booking.read", "booking-contract");
    await invoke("bookingSeries.read", "series-contract");
    await invoke("waitlist.join", {
      target: waitlistTarget,
      quantity: 1,
      promotionPolicy: "FIFO_HOLD",
      idempotencyKey: "waitlist-join-key",
    });
    await invoke("waitlist.readOwn", "waitlist-existing");
    await invoke("waitlist.leave", {
      waitlistEntryId: "waitlist-existing",
      idempotencyKey: "waitlist-leave-key",
    });
    await invoke("waitlist.accept", {
      waitlistEntryId: "waitlist-existing",
      idempotencyKey: "waitlist-accept-key",
    });
    await invoke("waitlist.listManaged", query);
    await invoke("waitlist.promote", {
      waitlistEntryId: "waitlist-existing",
      idempotencyKey: "waitlist-promote-key",
    });

    expect(executed).toEqual(CORRECTIVE_OPERATION_IDS);
    expect(new Set([
      ...PREVIOUSLY_PROVEN_OPERATION_IDS,
      ...executed,
    ])).toEqual(new Set(CORE_OPERATION_IDS));
    expect(mutation.inputs.map(({ operationId }) => operationId))
      .toEqual(CORRECTIVE_MUTATION_IDS);
    expect(mutation.inputs.every(({ idempotencyKey }) => (
      typeof idempotencyKey === "string" && idempotencyKey.endsWith("-key")
    ))).toBe(true);
    expect(mutation.inputs.map(({ category }) => category)).toEqual([
      "CREATED", "VALUE", "VALUE", "EMPTY",
      "CREATED", "VALUE", "EMPTY",
      "CREATED", "VALUE", "EMPTY",
      "CREATED", "VALUE", "EMPTY",
      "CREATED", "VALUE", "EMPTY",
      "CREATED", "VALUE", "EMPTY",
      "VALUE", "EMPTY",
      "VALUE",
      "CREATED", "VALUE", "EMPTY",
      "CREATED", "EMPTY",
    ]);
    expect(mutation.inputs.every(({ action, target }) => (
      action.length > 0 && target.type.length > 0 && target.id.length > 0
    ))).toBe(true);

    expect(scopeHierarchy.createScope).toHaveBeenCalledOnce();
    expect(scopeHierarchy.moveScope).toHaveBeenCalledOnce();
    expect(scopeRecords.updateDetails).toHaveBeenCalledTimes(2);
    expect(membershipMutations.insert).toHaveBeenCalledOnce();
    expect(membershipMutations.update).toHaveBeenCalledOnce();
    expect(membershipMutations.deactivate).toHaveBeenCalledOnce();
    for (const repository of [
      resources,
      resourcePools,
      catalogServices,
      serviceOfferings,
    ]) {
      expect(repository.insert).toHaveBeenCalledOnce();
      expect(repository.update).toHaveBeenCalledOnce();
      expect(repository.deactivate).toHaveBeenCalledOnce();
    }
    expect(policyMutations.put).toHaveBeenCalledOnce();
    expect(policyMutations.remove).toHaveBeenCalledOnce();
    expect(scheduleMutations.replace).toHaveBeenCalledOnce();
    expect(occurrenceRepository.insert).toHaveBeenCalledOnce();
    expect(occurrenceRepository.update).toHaveBeenCalledOnce();
    expect(occurrenceRepository.deactivate).toHaveBeenCalledOnce();
    expect(waitlistMutations.insertConfigured).toHaveBeenCalledOnce();
    expect(waitlistMutations.compareAndSetRemoved).toHaveBeenCalledOnce();
  });

  test("returns the stable non-disclosing error for every nullable query family", async () => {
    const mutation = mutationHarness();
    const missing = vi.fn(async () => null);
    const scope = createScopeService({
      queries: { list: vi.fn(), findById: missing },
      records: {},
      hierarchy: {},
      mutationSupport: mutation.support,
    } as never);
    const membership = createMembershipService({
      queries: { list: vi.fn(), findById: missing },
      mutations: {},
      mutationSupport: mutation.support,
    } as never);
    const catalog = createCatalogService({
      queries: {
        listResources: vi.fn(),
        findResource: missing,
        listResourcePools: vi.fn(),
        findResourcePool: missing,
        listServices: vi.fn(),
        findService: missing,
        listServiceOfferings: vi.fn(),
        findServiceOffering: missing,
      },
      resources: {},
      resourcePools: {},
      services: {},
      serviceOfferings: {},
      mutationSupport: mutation.support,
    } as never);
    const scheduleAvailability = createScheduleAvailabilityService({
      queries: { readSchedule: missing, readAvailability: vi.fn() },
      mutations: {},
      mutationSupport: mutation.support,
    } as never);
    const occurrence = createOccurrenceService({
      repository: { list: vi.fn(), findById: missing },
      mutationSupport: mutation.support,
    } as never);
    const booking = createBookingQueryService({
      repository: {
        list: vi.fn(),
        findById: missing,
        findSeriesById: missing,
      },
    } as never);
    const waitlist = createWaitlistService({
      queries: { findById: missing, listManaged: vi.fn() },
      mutations: {},
      databaseTime: vi.fn(),
      mutationSupport: mutation.support,
      promotion: { promote: vi.fn() },
    } as never);

    const reads = [
      scope.read(context, "missing"),
      membership.read(context, "missing"),
      catalog.resource.read(context, "missing"),
      catalog.resourcePool.read(context, "missing"),
      catalog.service.read(context, "missing"),
      catalog.serviceOffering.read(context, "missing"),
      scheduleAvailability.schedule.read(context, {
        kind: "OFFERING",
        ownerId: "missing",
      }),
      occurrence.read(context, "missing"),
      booking.read(context, "missing"),
      booking.readSeries(context, "missing"),
      waitlist.readOwn(context, "missing"),
    ];
    for (const read of reads) {
      await expect(read).rejects.toMatchObject({
        code: "TENANT_RECORD_NOT_FOUND",
        message: "The requested record was not found.",
      });
    }
  });
});
