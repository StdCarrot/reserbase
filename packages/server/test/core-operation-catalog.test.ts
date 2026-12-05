import { describe, expect, test } from "vitest";

import { CORE_PUBLIC_PERMISSION_IDS } from "../../core/src/index.js";
import {
  CORE_OPERATION_CATALOG,
  CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS,
  CORE_OPERATION_IDS,
  createPublicOperationCatalog,
  createPublicOperationDefinition,
} from "../src/index.js";

const EXPECTED_OPERATION_IDS = [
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
] as const;

const REQUIRED_IDEMPOTENCY_IDS = new Set<string>([
  "systemOrganization.create",
  "scope.create",
  "membership.create",
  "resource.create",
  "resourcePool.create",
  "service.create",
  "serviceOffering.create",
  "occurrence.create",
  "booking.create",
  "booking.confirmHold",
  "booking.approve",
  "booking.reject",
  "booking.reschedule",
  "booking.cancel",
  "bookingSeries.create",
  "bookingSeries.editOccurrence",
  "bookingSeries.splitForward",
  "bookingSeries.editWhole",
  "waitlist.join",
  "waitlist.accept",
  "waitlist.promote",
  "webhookSubscription.test",
  "paymentIntent.create",
  "paymentIntent.cancel",
  "paymentIntent.reconcile",
  "refundIntent.createFull",
  "refundIntent.createPartial",
  "refundIntent.reconcile",
]);

const EXPECTED_IDEMPOTENCY_MAP = Object.freeze(Object.fromEntries(
  EXPECTED_OPERATION_IDS.map((operationId) => [
    operationId,
    REQUIRED_IDEMPOTENCY_IDS.has(operationId),
  ]),
));

const ONE_TIME_SECRET_OPERATION_IDS = new Set<string>([
  "oauthClient.create",
  "apiCredential.create",
  "applicationPassword.create",
  "webhookSubscription.create",
  "webhookSubscription.rotate",
]);

const FAMILY_SCENARIOS = {
  systemOrganization: ["CX-01"],
  organization: ["CX-01", "CX-02"],
  scope: ["MR-04", "CX-01", "CX-02"],
  membership: ["CX-01"],
  resource: ["MR-01", "MR-02", "MR-03", "MR-04", "CX-01", "CX-02", "CX-11"],
  resourcePool: ["MR-01", "MR-02", "MR-03", "MR-04", "CX-01", "CX-02", "CX-11"],
  service: ["MR-01", "MR-02", "MR-03", "MR-04", "CX-01", "CX-02", "CX-11"],
  serviceOffering: ["MR-01", "MR-02", "MR-03", "MR-04", "CX-01", "CX-02", "CX-11"],
  policy: ["CX-02"],
  schedule: ["MR-01", "MR-02", "MR-03", "AC-03", "CX-03"],
  availability: ["MR-01", "MR-02", "MR-03", "AC-03", "CX-03"],
  occurrence: ["MU-01", "MU-02", "AC-01", "AC-03"],
  booking: [
    "MR-02", "MR-03", "MR-04", "MR-05",
    "VS-04", "VS-05", "VS-06",
    "SA-01", "SA-02", "SA-03", "SA-04",
    "MU-01", "MU-02", "MU-03", "MU-04", "MU-05", "MU-06",
  ],
  bookingSeries: ["AC-02", "AC-05"],
  waitlist: ["MU-05", "AC-04"],
  webhookSubscription: ["CX-05", "CX-06"],
  paymentIntent: ["CX-04", "CX-05", "CX-06"],
  refundIntent: ["CX-04", "CX-05", "CX-06"],
  notificationTemplate: ["CX-04"],
  providerState: ["CX-04", "CX-05", "CX-06"],
  deadLetter: ["CX-04", "CX-05", "CX-06"],
  audit: ["MR-04", "CX-01", "CX-10"],
  user: ["CX-09"],
  authSession: ["CX-09"],
  multiFactor: ["CX-09"],
  oauthClient: ["CX-09"],
  signingKey: ["CX-09"],
  externalIdentity: ["CX-09"],
  apiCredential: ["CX-09"],
  applicationPassword: ["CX-09"],
} as const;

const ANONYMOUS_OPERATION_IDS = new Set<string>([
  "resource.list",
  "resource.read",
  "resourcePool.list",
  "resourcePool.read",
  "service.list",
  "service.read",
  "serviceOffering.list",
  "serviceOffering.read",
  "policy.readResolved",
  "availability.read",
  "occurrence.list",
  "occurrence.read",
]);

const AUTH_ERRORS = [
  "AUTHENTICATED_PRINCIPAL_REQUIRED",
  "AUTHORIZATION_DENIED",
] as const;
const ORGANIZATION_ERRORS = [
  ...AUTH_ERRORS,
  "ORGANIZATION_CONTEXT_REQUIRED",
] as const;
const TENANT_TARGET_ERRORS = [
  ...ORGANIZATION_ERRORS,
  "TENANT_RECORD_NOT_FOUND",
] as const;
const MUTATION_ERRORS = [
  "VALIDATION_FAILED",
  "IDEMPOTENCY_CONFLICT",
  "IDEMPOTENCY_IN_PROGRESS",
] as const;
const ORGANIZATION_MUTATION_ERRORS = [
  ...ORGANIZATION_ERRORS,
  ...MUTATION_ERRORS,
] as const;
const TENANT_TARGET_MUTATION_ERRORS = [
  ...TENANT_TARGET_ERRORS,
  ...MUTATION_ERRORS,
] as const;
const SYSTEM_MUTATION_ERRORS = [
  ...AUTH_ERRORS,
  ...MUTATION_ERRORS,
] as const;
const SYSTEM_RECORD_MUTATION_ERRORS = [
  ...SYSTEM_MUTATION_ERRORS,
  "SYSTEM_RECORD_NOT_FOUND",
] as const;
const SYSTEM_ISSUANCE_ERRORS = [
  ...AUTH_ERRORS,
  "VALIDATION_FAILED",
  "IDEMPOTENCY_NOT_SUPPORTED",
] as const;
const ORGANIZATION_ISSUANCE_ERRORS = [
  ...ORGANIZATION_ERRORS,
  "VALIDATION_FAILED",
  "IDEMPOTENCY_NOT_SUPPORTED",
] as const;
const SYSTEM_TARGET_ERRORS = [
  ...AUTH_ERRORS,
  "ORGANIZATION_NOT_FOUND",
] as const;
const SYSTEM_TARGET_MUTATION_ERRORS = [
  ...SYSTEM_TARGET_ERRORS,
  ...MUTATION_ERRORS,
] as const;
const RESERVATION_ERRORS = [
  "POLICY_VALUE_UNRESOLVED",
  "SCHEDULE_NOT_AVAILABLE",
  "INVENTORY_CAPACITY_CONFLICT",
  "INVENTORY_CONTENTION",
] as const;
const ASSIGNMENT_ERROR = ["RESOURCE_ASSIGNMENT_CONFLICT"] as const;
const OCCURRENCE_RESERVATION_ERROR = ["OCCURRENCE_NOT_ELIGIBLE"] as const;
const OCCURRENCE_RELEASE_ERRORS = [
  "OCCURRENCE_INVENTORY_ALREADY_RELEASED",
  "OCCURRENCE_INVENTORY_RELEASE_CONFLICT",
] as const;

const EXPECTED_ERROR_CODE_MAP = {
  "systemOrganization.list": AUTH_ERRORS,
  "systemOrganization.read": SYSTEM_TARGET_ERRORS,
  "systemOrganization.create": SYSTEM_MUTATION_ERRORS,
  "systemOrganization.update": SYSTEM_TARGET_MUTATION_ERRORS,
  "systemOrganization.deactivate": SYSTEM_TARGET_MUTATION_ERRORS,
  "organization.read": [...ORGANIZATION_ERRORS, "ORGANIZATION_NOT_FOUND"],
  "organization.update": [
    ...ORGANIZATION_MUTATION_ERRORS,
    "ORGANIZATION_NOT_FOUND",
  ],
  "scope.list": ORGANIZATION_ERRORS,
  "scope.read": TENANT_TARGET_ERRORS,
  "scope.create": [
    ...ORGANIZATION_MUTATION_ERRORS,
    "SCOPE_CYCLE",
    "SCOPE_PARENT_NOT_FOUND",
  ],
  "scope.update": TENANT_TARGET_MUTATION_ERRORS,
  "scope.move": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "SCOPE_CYCLE",
    "SCOPE_PARENT_NOT_FOUND",
  ],
  "scope.deactivate": TENANT_TARGET_MUTATION_ERRORS,
  "membership.list": ORGANIZATION_ERRORS,
  "membership.read": TENANT_TARGET_ERRORS,
  "membership.create": TENANT_TARGET_MUTATION_ERRORS,
  "membership.update": TENANT_TARGET_MUTATION_ERRORS,
  "membership.deactivate": TENANT_TARGET_MUTATION_ERRORS,
  "resource.list": ORGANIZATION_ERRORS,
  "resource.read": TENANT_TARGET_ERRORS,
  "resource.create": TENANT_TARGET_MUTATION_ERRORS,
  "resource.update": TENANT_TARGET_MUTATION_ERRORS,
  "resource.deactivate": TENANT_TARGET_MUTATION_ERRORS,
  "resourcePool.list": ORGANIZATION_ERRORS,
  "resourcePool.read": TENANT_TARGET_ERRORS,
  "resourcePool.create": TENANT_TARGET_MUTATION_ERRORS,
  "resourcePool.update": TENANT_TARGET_MUTATION_ERRORS,
  "resourcePool.deactivate": TENANT_TARGET_MUTATION_ERRORS,
  "service.list": ORGANIZATION_ERRORS,
  "service.read": TENANT_TARGET_ERRORS,
  "service.create": TENANT_TARGET_MUTATION_ERRORS,
  "service.update": TENANT_TARGET_MUTATION_ERRORS,
  "service.deactivate": TENANT_TARGET_MUTATION_ERRORS,
  "serviceOffering.list": ORGANIZATION_ERRORS,
  "serviceOffering.read": TENANT_TARGET_ERRORS,
  "serviceOffering.create": TENANT_TARGET_MUTATION_ERRORS,
  "serviceOffering.update": TENANT_TARGET_MUTATION_ERRORS,
  "serviceOffering.deactivate": TENANT_TARGET_MUTATION_ERRORS,
  "policy.readResolved": [
    ...TENANT_TARGET_ERRORS,
    "POLICY_VALUE_UNRESOLVED",
  ],
  "policy.putOverride": TENANT_TARGET_MUTATION_ERRORS,
  "policy.removeOverride": TENANT_TARGET_MUTATION_ERRORS,
  "schedule.read": TENANT_TARGET_ERRORS,
  "schedule.replace": TENANT_TARGET_MUTATION_ERRORS,
  "availability.read": [
    ...TENANT_TARGET_ERRORS,
    "POLICY_VALUE_UNRESOLVED",
    "SCHEDULE_NOT_AVAILABLE",
  ],
  "occurrence.list": ORGANIZATION_ERRORS,
  "occurrence.read": TENANT_TARGET_ERRORS,
  "occurrence.create": TENANT_TARGET_MUTATION_ERRORS,
  "occurrence.update": TENANT_TARGET_MUTATION_ERRORS,
  "occurrence.deactivate": TENANT_TARGET_MUTATION_ERRORS,
  "booking.list": ORGANIZATION_ERRORS,
  "booking.read": TENANT_TARGET_ERRORS,
  "booking.create": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "BOOKING_EXTENSION_UNSUPPORTED",
    "EXTENSION_VALIDATION_TIMEOUT",
    ...RESERVATION_ERRORS,
    ...ASSIGNMENT_ERROR,
    ...OCCURRENCE_RESERVATION_ERROR,
    "OCCURRENCE_INTERVAL_CONFLICT",
  ],
  "booking.confirmHold": [...TENANT_TARGET_MUTATION_ERRORS, "BOOKING_HOLD_CONFIRMATION_CONFLICT", "INVENTORY_CONTENTION"],
  "booking.approve": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "SCHEDULE_NOT_AVAILABLE",
    "INVENTORY_CAPACITY_CONFLICT",
    "INVENTORY_CONTENTION",
    ...ASSIGNMENT_ERROR,
  ],
  "booking.reject": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "INVENTORY_CONTENTION",
    ...OCCURRENCE_RELEASE_ERRORS,
  ],
  "booking.assign": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "SCHEDULE_NOT_AVAILABLE",
    "INVENTORY_CAPACITY_CONFLICT",
    "INVENTORY_CONTENTION",
    ...ASSIGNMENT_ERROR,
  ],
  "booking.reassign": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "SCHEDULE_NOT_AVAILABLE",
    "INVENTORY_CAPACITY_CONFLICT",
    "INVENTORY_CONTENTION",
    ...ASSIGNMENT_ERROR,
  ],
  "booking.reschedule": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    ...RESERVATION_ERRORS,
    ...ASSIGNMENT_ERROR,
    ...OCCURRENCE_RESERVATION_ERROR,
    "OCCURRENCE_INTERVAL_CONFLICT",
    ...OCCURRENCE_RELEASE_ERRORS,
  ],
  "booking.changePartySize": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "INVENTORY_CAPACITY_CONFLICT",
    "INVENTORY_CONTENTION",
    ...ASSIGNMENT_ERROR,
    ...OCCURRENCE_RESERVATION_ERROR,
    ...OCCURRENCE_RELEASE_ERRORS,
  ],
  "booking.cancel": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "INVENTORY_CONTENTION",
    ...OCCURRENCE_RELEASE_ERRORS,
  ],
  "booking.complete": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "INVENTORY_CONTENTION",
    ...OCCURRENCE_RELEASE_ERRORS,
  ],
  "booking.markNoShow": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "INVENTORY_CONTENTION",
    ...OCCURRENCE_RELEASE_ERRORS,
  ],
  "bookingSeries.read": TENANT_TARGET_ERRORS,
  "bookingSeries.create": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "BOOKING_EXTENSION_UNSUPPORTED",
    "EXTENSION_VALIDATION_TIMEOUT",
    ...RESERVATION_ERRORS,
    ...ASSIGNMENT_ERROR,
    ...OCCURRENCE_RESERVATION_ERROR,
  ],
  "bookingSeries.editOccurrence": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "PAYMENT_STATE_CONFLICT",
    "BOOKING_EXTENSION_UNSUPPORTED",
    "EXTENSION_VALIDATION_TIMEOUT",
    ...RESERVATION_ERRORS,
    ...ASSIGNMENT_ERROR,
    ...OCCURRENCE_RESERVATION_ERROR,
    ...OCCURRENCE_RELEASE_ERRORS,
  ],
  "bookingSeries.splitForward": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "PAYMENT_STATE_CONFLICT",
    ...RESERVATION_ERRORS,
    ...ASSIGNMENT_ERROR,
    ...OCCURRENCE_RESERVATION_ERROR,
    ...OCCURRENCE_RELEASE_ERRORS,
  ],
  "bookingSeries.editWhole": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "PAYMENT_STATE_CONFLICT",
    "BOOKING_EXTENSION_UNSUPPORTED",
    "EXTENSION_VALIDATION_TIMEOUT",
    ...RESERVATION_ERRORS,
    ...ASSIGNMENT_ERROR,
    ...OCCURRENCE_RESERVATION_ERROR,
    ...OCCURRENCE_RELEASE_ERRORS,
  ],
  "waitlist.join": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "WAITLIST_NOT_AVAILABLE",
  ],
  "waitlist.readOwn": TENANT_TARGET_ERRORS,
  "waitlist.leave": TENANT_TARGET_MUTATION_ERRORS,
  "waitlist.accept": [...TENANT_TARGET_MUTATION_ERRORS, "WAITLIST_PROMOTION_CONFLICT"],
  "waitlist.listManaged": ORGANIZATION_ERRORS,
  "waitlist.promote": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    ...RESERVATION_ERRORS,
    ...ASSIGNMENT_ERROR,
    ...OCCURRENCE_RESERVATION_ERROR,
    "WAITLIST_ENTRY_NOT_FOUND",
    "WAITLIST_PROMOTION_CONFLICT",
  ],
  "webhookSubscription.create": [
    ...ORGANIZATION_ISSUANCE_ERRORS,
    "WEBHOOK_SUBSCRIPTION_CONFLICT",
  ],
  "webhookSubscription.read": [
    ...TENANT_TARGET_ERRORS,
    "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
  ],
  "webhookSubscription.update": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
  ],
  "webhookSubscription.disable": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
  ],
  "webhookSubscription.rotate": [
    ...ORGANIZATION_ISSUANCE_ERRORS,
    "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
    "WEBHOOK_SECRET_ROTATION_CONFLICT",
  ],
  "webhookSubscription.test": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
  ],
  "webhookSubscription.inspect": [
    ...TENANT_TARGET_ERRORS,
    "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
  ],
  "paymentIntent.create": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "PAYMENT_INTENT_CONFLICT",
    "PAYMENT_NOT_REQUIRED",
    "PAYMENT_NOT_READY",
  ],
  "paymentIntent.cancel": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "PAYMENT_INTENT_NOT_FOUND",
    "PAYMENT_STATE_CONFLICT",
  ],
  "paymentIntent.reconcile": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "PAYMENT_INTENT_NOT_FOUND",
  ],
  "refundIntent.createFull": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "PAYMENT_INTENT_NOT_FOUND",
    "PAYMENT_NOT_CAPTURED",
    "REFUND_NOT_ALLOWED",
    "REFUND_AMOUNT_EXCEEDED",
    "REFUND_INTENT_CONFLICT",
  ],
  "refundIntent.createPartial": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "PAYMENT_INTENT_NOT_FOUND",
    "PAYMENT_NOT_CAPTURED",
    "REFUND_NOT_ALLOWED",
    "REFUND_AMOUNT_EXCEEDED",
    "REFUND_INTENT_CONFLICT",
  ],
  "refundIntent.reconcile": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "REFUND_INTENT_NOT_FOUND",
  ],
  "notificationTemplate.list": ORGANIZATION_ERRORS,
  "notificationTemplate.read": TENANT_TARGET_ERRORS,
  "notificationTemplate.put": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "NOTIFICATION_TEMPLATE_CONFLICT",
  ],
  "notificationTemplate.disable": TENANT_TARGET_MUTATION_ERRORS,
  "providerState.list": ORGANIZATION_ERRORS,
  "deadLetter.list": ORGANIZATION_ERRORS,
  "deadLetter.read": [
    ...TENANT_TARGET_ERRORS,
    "OUTBOX_DEAD_LETTER_NOT_FOUND",
  ],
  "deadLetter.replay": [
    ...TENANT_TARGET_MUTATION_ERRORS,
    "OUTBOX_DEAD_LETTER_NOT_FOUND",
    "OUTBOX_REPLAY_FORBIDDEN",
  ],
  "audit.list": ORGANIZATION_ERRORS,
  "audit.read": TENANT_TARGET_ERRORS,
  "user.list": AUTH_ERRORS,
  "user.create": SYSTEM_MUTATION_ERRORS,
  "authSession.list": AUTH_ERRORS,
  "authSession.revoke": SYSTEM_MUTATION_ERRORS,
  "multiFactor.read": AUTH_ERRORS,
  "multiFactor.reset": SYSTEM_MUTATION_ERRORS,
  "oauthClient.list": AUTH_ERRORS,
  "oauthClient.create": SYSTEM_ISSUANCE_ERRORS,
  "oauthClient.revoke": SYSTEM_RECORD_MUTATION_ERRORS,
  "signingKey.list": AUTH_ERRORS,
  "signingKey.rotate": SYSTEM_MUTATION_ERRORS,
  "signingKey.revoke": SYSTEM_RECORD_MUTATION_ERRORS,
  "externalIdentity.list": AUTH_ERRORS,
  "externalIdentity.link": SYSTEM_MUTATION_ERRORS,
  "externalIdentity.revoke": SYSTEM_RECORD_MUTATION_ERRORS,
  "apiCredential.list": ORGANIZATION_ERRORS,
  "apiCredential.create": ORGANIZATION_ISSUANCE_ERRORS,
  "apiCredential.revoke": TENANT_TARGET_MUTATION_ERRORS,
  "applicationPassword.list": ORGANIZATION_ERRORS,
  "applicationPassword.create": ORGANIZATION_ISSUANCE_ERRORS,
  "applicationPassword.revoke": TENANT_TARGET_MUTATION_ERRORS,
} as const satisfies Record<
  (typeof EXPECTED_OPERATION_IDS)[number],
  readonly string[]
>;

function familyOf(operationId: string): keyof typeof FAMILY_SCENARIOS {
  return operationId.slice(0, operationId.indexOf(".")) as keyof typeof FAMILY_SCENARIOS;
}

function validDefinitionInput() {
  return {
    operationId: "fixture.read",
    authorization: {
      alternatives: [{
        permissionIds: ["reserbase.organization.read"],
        authority: {
          kind: "ORGANIZATION" as const,
          roles: ["ORG_ADMIN" as const],
        },
      }],
    },
    anonymousAccess: { allowed: false as const },
    organizationContextRequired: true,
    mutation: false,
    idempotencyRequired: false,
    idempotencyScope: "NONE" as const,
    resultPolicy: "APPLICATION" as const,
    success: "VALUE" as const,
    errorCodes: ["AUTHORIZATION_DENIED", "TENANT_RECORD_NOT_FOUND"],
    scenarioIds: ["CX-01"],
  };
}

describe("core public operation catalog", () => {
  test("publishes the exact stable operation identifiers", () => {
    expect(CORE_OPERATION_IDS).toEqual(EXPECTED_OPERATION_IDS);
    expect(CORE_OPERATION_CATALOG.map(({ operationId }) => operationId))
      .toEqual(EXPECTED_OPERATION_IDS);
    expect(new Set(CORE_OPERATION_IDS).size).toBe(117);
    expect(Object.isFrozen(CORE_OPERATION_IDS)).toBe(true);
    expect(Object.isFrozen(CORE_OPERATION_CATALOG)).toBe(true);
  });

  test("publishes the complete closed idempotency truth map", () => {
    expect(CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS)
      .toEqual(EXPECTED_IDEMPOTENCY_MAP);
    expect(Object.keys(CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS))
      .toEqual(EXPECTED_OPERATION_IDS);
    expect(Object.values(CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS))
      .toHaveLength(117);
    expect(Object.values(CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS)
      .filter(Boolean)).toHaveLength(28);

    for (const operation of CORE_OPERATION_CATALOG) {
      expect(operation.idempotencyRequired)
        .toBe(EXPECTED_IDEMPOTENCY_MAP[operation.operationId]);
      if (operation.idempotencyRequired) {
        expect(operation.mutation).toBe(true);
      }
      expect(operation.idempotencyScope).toBe(
        ONE_TIME_SECRET_OPERATION_IDS.has(operation.operationId)
          ? "NONE"
          : operation.mutation
            ? "PRINCIPAL_OR_SERVICE_PRINCIPAL"
            : "NONE",
      );
    }
  });

  test("classifies exactly five one-time secret issuance operations", () => {
    const actual = Object.fromEntries(CORE_OPERATION_CATALOG.map((operation) => [
      operation.operationId,
      (operation as typeof operation & { resultPolicy?: string }).resultPolicy,
    ]));

    expect(actual).toEqual(Object.fromEntries(EXPECTED_OPERATION_IDS.map(
      (operationId) => [
        operationId,
        ONE_TIME_SECRET_OPERATION_IDS.has(operationId)
          ? "ONE_TIME_SECRET"
          : "APPLICATION",
      ],
    )));
    for (const operationId of ONE_TIME_SECRET_OPERATION_IDS) {
      const operation = CORE_OPERATION_CATALOG.find((candidate) => (
        candidate.operationId === operationId
      ));
      expect(operation).toMatchObject({
        idempotencyRequired: false,
        idempotencyScope: "NONE",
        mutation: true,
      });
      expect(operation?.errorCodes).toContain("IDEMPOTENCY_NOT_SUPPORTED");
      expect(operation?.errorCodes).not.toContain("IDEMPOTENCY_CONFLICT");
      expect(operation?.errorCodes).not.toContain("IDEMPOTENCY_IN_PROGRESS");
    }
  });

  test("publishes the exact operation-specific stable error-code map", () => {
    const actual = Object.fromEntries(CORE_OPERATION_CATALOG.map((operation) => [
      operation.operationId,
      operation.errorCodes,
    ]));

    expect(Object.keys(EXPECTED_ERROR_CODE_MAP)).toEqual(EXPECTED_OPERATION_IDS);
    expect(actual).toEqual(EXPECTED_ERROR_CODE_MAP);
  });

  test("records complete immutable authorization and application metadata", () => {
    const registeredPermissions = new Set<string>(CORE_PUBLIC_PERMISSION_IDS);
    const successCategories = new Set(["VALUE", "CREATED", "ACCEPTED", "EMPTY"]);
    const authorityKinds = new Set<string>();

    for (const operation of CORE_OPERATION_CATALOG) {
      expect(typeof operation.anonymousAccess.allowed).toBe("boolean");
      expect(operation.organizationContextRequired)
        .toBe(
          !operation.operationId.startsWith("systemOrganization.")
          && !operation.operationId.startsWith("audit.")
          && !operation.operationId.startsWith("user.")
          && !operation.operationId.startsWith("authSession.")
          && !operation.operationId.startsWith("multiFactor.")
          && !operation.operationId.startsWith("oauthClient.")
          && !operation.operationId.startsWith("signingKey.")
          && !operation.operationId.startsWith("externalIdentity."),
        );
      expect(operation.authorization.alternatives.length).toBeGreaterThan(0);
      expect(successCategories.has(operation.success)).toBe(true);
      expect(operation.errorCodes.length).toBeGreaterThan(0);
      expect(new Set(operation.errorCodes).size).toBe(operation.errorCodes.length);
      expect(operation.errorCodes.every((code) => /^[A-Z][A-Z0-9_]*$/.test(code)))
        .toBe(true);
      expect(operation.scenarioIds).toEqual(FAMILY_SCENARIOS[familyOf(operation.operationId)]);
      expect(operation.idempotencyScope).toBe(
        ONE_TIME_SECRET_OPERATION_IDS.has(operation.operationId)
          ? "NONE"
          : operation.mutation
            ? "PRINCIPAL_OR_SERVICE_PRINCIPAL"
            : "NONE",
      );
      expect(Object.isFrozen(operation)).toBe(true);
      expect(Object.isFrozen(operation.authorization)).toBe(true);
      expect(Object.isFrozen(operation.authorization.alternatives)).toBe(true);
      expect(Object.isFrozen(operation.errorCodes)).toBe(true);
      expect(Object.isFrozen(operation.scenarioIds)).toBe(true);

      for (const alternative of operation.authorization.alternatives) {
        expect(alternative.permissionIds.length).toBeGreaterThan(0);
        expect(new Set(alternative.permissionIds).size)
          .toBe(alternative.permissionIds.length);
        expect(alternative.permissionIds.every((permissionId) => (
          registeredPermissions.has(permissionId)
        ))).toBe(true);
        authorityKinds.add(alternative.authority.kind);
      }
    }

    expect(authorityKinds).toEqual(new Set([
      "SYSTEM",
      "ORGANIZATION",
      "SCOPE",
      "RESOURCE",
      "OWNERSHIP",
    ]));
  });

  test("limits anonymous reads to visible catalog and availability operations", () => {
    for (const operation of CORE_OPERATION_CATALOG) {
      expect(operation.anonymousAccess.allowed)
        .toBe(ANONYMOUS_OPERATION_IDS.has(operation.operationId));
      if (operation.anonymousAccess.allowed) {
        expect(operation.anonymousAccess.requirement).toBe("VISIBLE_OFFERING");
        expect(operation.mutation).toBe(false);
      }
    }
  });

  test("declares a scoped manager alternative for the managed waitlist", () => {
    const operation = CORE_OPERATION_CATALOG.find(({ operationId }) => (
      operationId === "waitlist.listManaged"
    ));

    expect(operation?.authorization.alternatives).toEqual([{
      permissionIds: ["reserbase.waitlist.manage"],
      authority: {
        kind: "SCOPE",
        roles: ["ORG_ADMIN", "MANAGER"],
        target: "TARGET_SCOPE",
      },
    }]);
  });

  test("keeps organization management and member publication checks separate", () => {
    for (const operationId of [
      "resource.create",
      "resource.update",
      "resource.deactivate",
      "serviceOffering.create",
      "serviceOffering.update",
      "serviceOffering.deactivate",
    ]) {
      const operation = CORE_OPERATION_CATALOG.find((entry) => (
        entry.operationId === operationId
      ));
      expect(operation?.authorization.alternatives).toEqual(expect.arrayContaining([
        expect.objectContaining({
          permissionIds: ["reserbase.catalog.manage"],
          authority: expect.objectContaining({ kind: "SCOPE" }),
        }),
        expect.objectContaining({
          permissionIds: ["reserbase.catalog.publish"],
          authority: {
            kind: "OWNERSHIP",
            relation: "CATALOG_PRINCIPAL_OWNER",
          },
        }),
      ]));
    }
  });

  test("pairs sensitive operation families with current-state authority", () => {
    const authorities = (operationId: string) => (
      CORE_OPERATION_CATALOG.find((entry) => entry.operationId === operationId)
        ?.authorization.alternatives.map(({ authority }) => authority.kind)
    );

    expect(authorities("systemOrganization.create")).toContain("SYSTEM");
    expect(authorities("organization.update")).toContain("ORGANIZATION");
    expect(authorities("scope.move")).toContain("SCOPE");
    expect(authorities("schedule.replace")).toContain("RESOURCE");
    expect(authorities("booking.read")).toContain("OWNERSHIP");
    expect(authorities("booking.approve")).toContain("RESOURCE");
    expect(authorities("notificationTemplate.put")).toContain("ORGANIZATION");
    expect(authorities("providerState.list")).toContain("ORGANIZATION");
    expect(authorities("deadLetter.replay")).toContain("ORGANIZATION");
    expect(authorities("audit.list")).toEqual(expect.arrayContaining(["SYSTEM", "SCOPE"]));
  });

  test("covers organization policy ownership and principal-owned schedules", () => {
    for (const operationId of ["policy.putOverride", "policy.removeOverride"]) {
      const operation = CORE_OPERATION_CATALOG.find((entry) => (
        entry.operationId === operationId
      ));
      expect(operation?.authorization.alternatives).toContainEqual({
        permissionIds: ["reserbase.policy.manage"],
        authority: {
          kind: "ORGANIZATION",
          roles: ["ORG_ADMIN"],
        },
      });
    }
    for (const operationId of ["schedule.read", "schedule.replace"]) {
      const operation = CORE_OPERATION_CATALOG.find((entry) => (
        entry.operationId === operationId
      ));
      expect(operation?.authorization.alternatives).toContainEqual({
        permissionIds: [
          operationId === "schedule.read"
            ? "reserbase.schedule.read"
            : "reserbase.schedule.manage",
        ],
        authority: {
          kind: "OWNERSHIP",
          relation: "CATALOG_PRINCIPAL_OWNER",
        },
      });
    }
  });

  test("requires the owner or authority over affected resources for existing booking series", () => {
    const resourceAlternative = {
      permissionIds: ["reserbase.booking-series.manage"],
      authority: {
        kind: "RESOURCE",
        roles: ["ORG_ADMIN", "MANAGER", "EMPLOYEE"],
        target: "EVERY_AFFECTED_RESOURCE",
      },
    };
    const readAlternatives = [
      {
        permissionIds: ["reserbase.booking-series.read"],
        authority: { kind: "OWNERSHIP", relation: "BOOKING_SERIES_OWNER" },
      },
      resourceAlternative,
    ];
    const editAlternatives = [
      {
        permissionIds: ["reserbase.booking-series.create"],
        authority: { kind: "OWNERSHIP", relation: "BOOKING_SERIES_OWNER" },
      },
      resourceAlternative,
    ];
    const createAlternatives = [
      {
        permissionIds: ["reserbase.booking-series.create"],
        authority: { kind: "OWNERSHIP", relation: "REQUEST_PRINCIPAL" },
      },
      {
        permissionIds: ["reserbase.booking-series.manage"],
        authority: {
          kind: "SCOPE",
          roles: ["ORG_ADMIN", "MANAGER"],
          target: "EVERY_AFFECTED_SCOPE",
        },
      },
      { ...resourceAlternative, authority: { ...resourceAlternative.authority, roles: ["EMPLOYEE"] } },
    ];

    for (const operationId of [
      "bookingSeries.read",
      "bookingSeries.create",
      "bookingSeries.editOccurrence",
      "bookingSeries.splitForward",
      "bookingSeries.editWhole",
    ] as const) {
      const operation = CORE_OPERATION_CATALOG.find((entry) => (
        entry.operationId === operationId
      ));
      expect(operation?.authorization.alternatives).toEqual(
        operationId === "bookingSeries.read"
          ? readAlternatives
          : operationId === "bookingSeries.create"
            ? createAlternatives
            : editAlternatives,
      );
    }
  });
});

describe("public operation definition validation", () => {
  test("rejects organization-owned operations without organization scope", () => {
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      organizationContextRequired: false,
    })).toThrow(/organization context/i);
  });

  test("allows mixed system and organization alternatives without unconditional organization context", () => {
    const definition = createPublicOperationDefinition({
      ...validDefinitionInput(),
      authorization: {
        alternatives: [
          {
            permissionIds: ["reserbase.audit.read"],
            authority: { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
          },
          {
            permissionIds: ["reserbase.audit.read"],
            authority: {
              kind: "SCOPE",
              roles: ["ORG_ADMIN", "MANAGER"],
              target: "TARGET_SCOPE",
            },
          },
        ],
      },
      organizationContextRequired: false,
    });

    expect(definition.organizationContextRequired).toBe(false);
  });

  test("requires trusted organization context for anonymous visible reads", () => {
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      authorization: {
        alternatives: [{
          permissionIds: ["reserbase.system-organization.read"],
          authority: { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
        }],
      },
      anonymousAccess: {
        allowed: true,
        requirement: "VISIBLE_OFFERING",
      },
      organizationContextRequired: false,
    })).toThrow(/anonymous.*organization context|organization context.*anonymous/i);
  });

  test("rejects unregistered and duplicate permissions", () => {
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      authorization: {
        alternatives: [{
          permissionIds: ["reserbase.fixture.read"],
          authority: {
            kind: "ORGANIZATION",
            roles: ["ORG_ADMIN"],
          },
        }],
      },
    })).toThrow(/permission/i);
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      authorization: {
        alternatives: [{
          permissionIds: [
            "reserbase.organization.read",
            "reserbase.organization.read",
          ],
          authority: {
            kind: "ORGANIZATION",
            roles: ["ORG_ADMIN"],
          },
        }],
      },
    })).toThrow(/duplicate/i);

    const extensionDefinition = createPublicOperationDefinition({
      ...validDefinitionInput(),
      authorization: {
        alternatives: [{
          permissionIds: ["reserbase.extension.vehicle-service.manage"],
          authority: {
            kind: "ORGANIZATION",
            roles: ["ORG_ADMIN"],
          },
        }],
      },
    });
    expect(() => createPublicOperationCatalog({
      definitions: [extensionDefinition],
      expectedOperationIds: ["fixture.read"],
      idempotencyRequiredOperationIds: [],
    })).toThrow(/unregistered permission/i);
    expect(() => createPublicOperationCatalog({
      definitions: [extensionDefinition],
      expectedOperationIds: ["fixture.read"],
      idempotencyRequiredOperationIds: [],
      registeredPermissionIds: [
        "reserbase.extension.vehicle-service.manage",
        "reserbase.extension.vehicle-service.manage",
      ],
    })).toThrow(/duplicate/i);
  });

  test("rejects public mutations and incomplete idempotency classification", () => {
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      anonymousAccess: {
        allowed: true,
        requirement: "VISIBLE_OFFERING",
      },
      mutation: true,
      idempotencyScope: "PRINCIPAL_OR_SERVICE_PRINCIPAL",
    })).toThrow(/anonymous|public mutation/i);
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      mutation: true,
      idempotencyRequired: true,
      idempotencyScope: "NONE",
    })).toThrow(/idempotency/i);
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      mutation: false,
      idempotencyRequired: true,
    })).toThrow(/idempotency|mutation/i);
  });

  test("rejects missing and additional required-idempotency entries", () => {
    const definition = createPublicOperationDefinition(validDefinitionInput());
    expect(() => createPublicOperationCatalog({
      definitions: [definition],
      expectedOperationIds: ["fixture.read"],
      idempotencyRequiredOperationIds: ["fixture.read"],
    })).toThrow(/idempotency/i);

    const requiredDefinition = createPublicOperationDefinition({
      ...validDefinitionInput(),
      operationId: "fixture.create",
      mutation: true,
      idempotencyRequired: true,
      idempotencyScope: "PRINCIPAL_OR_SERVICE_PRINCIPAL",
      success: "CREATED",
    });
    expect(() => createPublicOperationCatalog({
      definitions: [requiredDefinition],
      expectedOperationIds: ["fixture.create"],
      idempotencyRequiredOperationIds: [],
    })).toThrow(/idempotency/i);
  });

  test("rejects duplicate operation identifiers and incomplete catalog sets", () => {
    const definition = createPublicOperationDefinition(validDefinitionInput());
    expect(() => createPublicOperationCatalog({
      definitions: [definition, definition],
      expectedOperationIds: ["fixture.read"],
      idempotencyRequiredOperationIds: [],
    })).toThrow(/duplicate/i);
    expect(() => createPublicOperationCatalog({
      definitions: [definition],
      expectedOperationIds: ["fixture.read", "fixture.other"],
      idempotencyRequiredOperationIds: [],
    })).toThrow(/operation/i);
  });

  test("rejects incomplete success, error, scenario, and authorization metadata", () => {
    for (const overrides of [
      { authorization: { alternatives: [] } },
      { success: "OK" },
      { errorCodes: [] },
      { errorCodes: ["NOT_FOUND", "NOT_FOUND"] },
      { scenarioIds: [] },
      { scenarioIds: ["CX-01", "CX-01"] },
    ]) {
      expect(() => createPublicOperationDefinition({
        ...validDefinitionInput(),
        ...overrides,
      } as never)).toThrow(TypeError);
    }
  });

  test("enforces operation identifier segment and total-length bounds", () => {
    const segment = (length: number) => `a${"a".repeat(length - 1)}`;
    const maximumOperationId = [
      segment(31),
      segment(31),
      segment(31),
      segment(32),
    ].join(".");
    expect(maximumOperationId).toHaveLength(128);
    expect(createPublicOperationDefinition({
      ...validDefinitionInput(),
      operationId: maximumOperationId,
    }).operationId).toBe(maximumOperationId);
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      operationId: `${maximumOperationId}a`,
    })).toThrow(/identifier/i);
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      operationId: "a.b.c.d.e",
    })).toThrow(/identifier/i);
  });

  test("enforces metadata array and error-code length bounds", () => {
    const errorCodes = Array.from({ length: 128 }, (_, index) => `ERROR_${index}`);
    const scenarioIds = Array.from({ length: 128 }, (_, index) => (
      `${index < 100 ? "MR" : "VS"}-${String(index % 100).padStart(2, "0")}`
    ));
    const maximumErrorCode = "E".repeat(128);

    expect(createPublicOperationDefinition({
      ...validDefinitionInput(),
      errorCodes,
      scenarioIds,
    })).toMatchObject({ errorCodes, scenarioIds });
    expect(createPublicOperationDefinition({
      ...validDefinitionInput(),
      errorCodes: [maximumErrorCode],
    }).errorCodes).toEqual([maximumErrorCode]);
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      errorCodes: [...errorCodes, "ERROR_128"],
    })).toThrow(/length/i);
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      scenarioIds: [...scenarioIds, "SA-00"],
    })).toThrow(/length/i);
    expect(() => createPublicOperationDefinition({
      ...validDefinitionInput(),
      errorCodes: [`${maximumErrorCode}E`],
    })).toThrow(/identifier/i);
  });

  test("enforces the registered permission count bound", () => {
    const registeredPermissionIds = Array.from({ length: 256 }, (_, index) => (
      `reserbase.extension.fixture-${index}.read`
    ));
    const definition = createPublicOperationDefinition({
      ...validDefinitionInput(),
      authorization: {
        alternatives: [{
          permissionIds: [registeredPermissionIds[0]!],
          authority: { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
        }],
      },
    });

    expect(createPublicOperationCatalog({
      definitions: [definition],
      expectedOperationIds: ["fixture.read"],
      idempotencyRequiredOperationIds: [],
      registeredPermissionIds,
    })).toHaveLength(1);
    expect(() => createPublicOperationCatalog({
      definitions: [definition],
      expectedOperationIds: ["fixture.read"],
      idempotencyRequiredOperationIds: [],
      registeredPermissionIds: [
        ...registeredPermissionIds,
        "reserbase.extension.fixture-256.read",
      ],
    })).toThrow(/length/i);
  });
});
