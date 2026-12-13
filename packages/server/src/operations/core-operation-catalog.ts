import { types as utilTypes } from "node:util";

import {
  CORE_PUBLIC_PERMISSION_IDS,
  createPublicAuthorizationRequirement,
  createPublicPermission,
  type PublicAuthorizationRequirement,
  type PublicAuthorizationRequirementInput,
  type PublicPermissionId,
} from "@reserbase/core";

export type PublicOperationSuccess = "VALUE" | "CREATED" | "ACCEPTED" | "EMPTY";
export type PublicOperationResultPolicy = "APPLICATION" | "ONE_TIME_SECRET";
export type PublicOperationIdempotencyScope =
  | "NONE"
  | "PRINCIPAL_OR_SERVICE_PRINCIPAL";
export type PublicOperationAnonymousAccess =
  | { readonly allowed: false }
  | {
      readonly allowed: true;
      readonly requirement: "VISIBLE_OFFERING";
    };

export interface PublicOperationDefinition {
  readonly operationId: string;
  readonly authorization: PublicAuthorizationRequirement;
  readonly anonymousAccess: PublicOperationAnonymousAccess;
  readonly organizationContextRequired: boolean;
  readonly mutation: boolean;
  readonly idempotencyRequired: boolean;
  readonly idempotencyScope: PublicOperationIdempotencyScope;
  readonly resultPolicy: PublicOperationResultPolicy;
  readonly success: PublicOperationSuccess;
  readonly errorCodes: readonly string[];
  readonly scenarioIds: readonly string[];
}

export interface PublicOperationDefinitionInput {
  readonly operationId: string;
  readonly authorization: PublicAuthorizationRequirementInput;
  readonly anonymousAccess: PublicOperationAnonymousAccess;
  readonly organizationContextRequired: boolean;
  readonly mutation: boolean;
  readonly idempotencyRequired: boolean;
  readonly idempotencyScope: PublicOperationIdempotencyScope;
  readonly resultPolicy: PublicOperationResultPolicy;
  readonly success: PublicOperationSuccess;
  readonly errorCodes: readonly string[];
  readonly scenarioIds: readonly string[];
}

export interface PublicOperationCatalogInput {
  readonly definitions: readonly PublicOperationDefinition[];
  readonly expectedOperationIds: readonly string[];
  readonly idempotencyRequiredOperationIds: readonly string[];
  readonly registeredPermissionIds?: readonly string[];
}

const OPERATION_ID = /^[a-z][A-Za-z0-9]{0,63}(?:\.[a-z][A-Za-z0-9]{0,63}){1,3}$/;
const EXTENSION_OPERATION_ID = /^extension\.[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,63}\.[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]*$/;
const SCENARIO_ID = /^(?:MR|VS|SA|CL|MU|AC|CX|CC)-\d{2}$/;
const MAX_OPERATION_COUNT = 512;
const MAX_OPERATION_METADATA = 128;
const MAX_OPERATION_ID_LENGTH = 128;
const MAX_ERROR_CODE_LENGTH = 128;
const MAX_REGISTERED_PERMISSION_COUNT = 256;
const SUCCESS_CATEGORIES = new Set<unknown>([
  "VALUE",
  "CREATED",
  "ACCEPTED",
  "EMPTY",
]);
const IDEMPOTENCY_SCOPES = new Set<unknown>([
  "NONE",
  "PRINCIPAL_OR_SERVICE_PRINCIPAL",
]);
const RESULT_POLICIES = new Set<unknown>([
  "APPLICATION",
  "ONE_TIME_SECRET",
]);

function invalidOperation(reason: string): never {
  throw new TypeError(`Public operation ${reason}.`);
}

function snapshotRecord(
  input: unknown,
  label: string,
): Readonly<Record<string, unknown>> {
  if (
    typeof input !== "object"
    || input === null
    || Array.isArray(input)
    || utilTypes.isProxy(input)
  ) {
    invalidOperation(`${label} must be a plain data object`);
  }
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) {
    invalidOperation(`${label} must be a plain data object`);
  }
  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(input)) {
    if (
      typeof key !== "string"
      || key === "__proto__"
      || key === "constructor"
      || key === "prototype"
    ) {
      invalidOperation(`${label} contains an unsafe key`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      invalidOperation(`${label} must contain data properties only`);
    }
    snapshot[key] = descriptor.value;
  }
  return Object.freeze(snapshot);
}

function snapshotArray(
  input: unknown,
  label: string,
  maximumLength = MAX_OPERATION_METADATA,
): readonly unknown[] {
  if (
    typeof input !== "object"
    || input === null
    || !Array.isArray(input)
    || utilTypes.isProxy(input)
  ) {
    invalidOperation(`${label} must be a plain data array`);
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(input, "length");
  if (
    lengthDescriptor === undefined
    || !("value" in lengthDescriptor)
    || !Number.isSafeInteger(lengthDescriptor.value)
    || lengthDescriptor.value < 0
    || lengthDescriptor.value > maximumLength
  ) {
    invalidOperation(`${label} has an invalid length`);
  }
  const expectedKeys = new Set(["length"]);
  const snapshot: unknown[] = [];
  for (let index = 0; index < lengthDescriptor.value; index += 1) {
    const key = String(index);
    expectedKeys.add(key);
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      invalidOperation(`${label} must be a dense data array`);
    }
    snapshot.push(descriptor.value);
  }
  if (Reflect.ownKeys(input).some((key) => (
    typeof key !== "string" || !expectedKeys.has(key)
  ))) {
    invalidOperation(`${label} contains an unsafe property`);
  }
  return Object.freeze(snapshot);
}

function requireExactKeys(
  record: Readonly<Record<string, unknown>>,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): void {
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  const actual = Object.keys(record);
  if (
    requiredKeys.some((key) => !actual.includes(key))
    || actual.some((key) => !allowed.has(key))
  ) {
    invalidOperation("definition has an invalid shape");
  }
}

function snapshotUniqueStrings(
  input: unknown,
  label: string,
  pattern: RegExp,
  allowEmpty = false,
  maximumCount = MAX_OPERATION_METADATA,
  maximumStringLength?: number,
): readonly string[] {
  const values = snapshotArray(input, label, maximumCount);
  if (!allowEmpty && values.length === 0) {
    invalidOperation(`${label} must not be empty`);
  }
  const strings = values.map((value) => {
    if (
      typeof value !== "string"
      || (maximumStringLength !== undefined && value.length > maximumStringLength)
      || !pattern.test(value)
    ) {
      return invalidOperation(`${label} contains an invalid identifier`);
    }
    return value;
  });
  if (new Set(strings).size !== strings.length) {
    invalidOperation(`${label} contains a duplicate identifier`);
  }
  return Object.freeze(strings);
}

function snapshotAnonymousAccess(input: unknown): PublicOperationAnonymousAccess {
  const anonymous = snapshotRecord(input, "anonymous access");
  if (anonymous.allowed === false) {
    requireExactKeys(anonymous, ["allowed"]);
    return Object.freeze({ allowed: false });
  }
  if (
    anonymous.allowed === true
    && anonymous.requirement === "VISIBLE_OFFERING"
  ) {
    requireExactKeys(anonymous, ["allowed", "requirement"]);
    return Object.freeze({
      allowed: true,
      requirement: "VISIBLE_OFFERING",
    });
  }
  return invalidOperation("anonymous access is invalid");
}

export function createPublicOperationDefinition(
  input: PublicOperationDefinitionInput,
): PublicOperationDefinition {
  const definition = snapshotRecord(input, "definition");
  requireExactKeys(definition, [
    "operationId",
    "authorization",
    "anonymousAccess",
    "organizationContextRequired",
    "mutation",
    "idempotencyRequired",
    "idempotencyScope",
    "resultPolicy",
    "success",
    "errorCodes",
    "scenarioIds",
  ]);
  if (
    typeof definition.operationId !== "string"
    || definition.operationId.length > MAX_OPERATION_ID_LENGTH
    || !(definition.operationId.startsWith("extension.")
      ? EXTENSION_OPERATION_ID.test(definition.operationId)
      : OPERATION_ID.test(definition.operationId))
  ) {
    invalidOperation("identifier is invalid");
  }
  if (
    typeof definition.organizationContextRequired !== "boolean"
    || typeof definition.mutation !== "boolean"
    || typeof definition.idempotencyRequired !== "boolean"
  ) {
    invalidOperation("boolean metadata is invalid");
  }
  if (!SUCCESS_CATEGORIES.has(definition.success)) {
    invalidOperation("success category is invalid");
  }
  if (!IDEMPOTENCY_SCOPES.has(definition.idempotencyScope)) {
    invalidOperation("idempotency scope is invalid");
  }
  if (!RESULT_POLICIES.has(definition.resultPolicy)) {
    invalidOperation("result policy is invalid");
  }

  const authorization = createPublicAuthorizationRequirement(
    definition.authorization as PublicAuthorizationRequirementInput,
  );
  const anonymousAccess = snapshotAnonymousAccess(definition.anonymousAccess);
  const hasOrganizationAuthority = authorization.alternatives.some(
    ({ authority }) => authority.kind !== "SYSTEM",
  );
  const hasSystemAuthority = authorization.alternatives.some(
    ({ authority }) => authority.kind === "SYSTEM",
  );
  if (
    hasOrganizationAuthority
    && !hasSystemAuthority
    && !definition.organizationContextRequired
  ) {
    invalidOperation("organization context is required for organization authority");
  }
  if (anonymousAccess.allowed && !definition.organizationContextRequired) {
    invalidOperation("anonymous access requires organization context");
  }
  if (anonymousAccess.allowed && definition.mutation) {
    invalidOperation("public mutation cannot allow anonymous access");
  }
  if (
    definition.idempotencyRequired
    && (
      !definition.mutation
      || definition.idempotencyScope !== "PRINCIPAL_OR_SERVICE_PRINCIPAL"
    )
  ) {
    invalidOperation("required idempotency needs a scoped mutation");
  }
  const oneTimeSecret = definition.resultPolicy === "ONE_TIME_SECRET";
  if (
    oneTimeSecret
    && (
      !definition.mutation
      || definition.idempotencyRequired
      || definition.idempotencyScope !== "NONE"
    )
  ) {
    invalidOperation("one-time secret result policy is invalid");
  }
  if (
    !oneTimeSecret
    && definition.mutation
      !== (definition.idempotencyScope === "PRINCIPAL_OR_SERVICE_PRINCIPAL")
  ) {
    invalidOperation("idempotency scope must classify mutation execution");
  }

  return Object.freeze({
    operationId: definition.operationId,
    authorization,
    anonymousAccess,
    organizationContextRequired: definition.organizationContextRequired,
    mutation: definition.mutation,
    idempotencyRequired: definition.idempotencyRequired,
    idempotencyScope: definition.idempotencyScope as PublicOperationIdempotencyScope,
    resultPolicy: definition.resultPolicy as PublicOperationResultPolicy,
    success: definition.success as PublicOperationSuccess,
    errorCodes: snapshotUniqueStrings(
      definition.errorCodes,
      "error codes",
      ERROR_CODE,
      false,
      MAX_OPERATION_METADATA,
      MAX_ERROR_CODE_LENGTH,
    ),
    scenarioIds: snapshotUniqueStrings(
      definition.scenarioIds,
      "scenario identifiers",
      SCENARIO_ID,
    ),
  });
}

export function createPublicOperationCatalog(
  input: PublicOperationCatalogInput,
): readonly PublicOperationDefinition[] {
  const catalogInput = snapshotRecord(input, "catalog");
  requireExactKeys(catalogInput, [
    "definitions",
    "expectedOperationIds",
    "idempotencyRequiredOperationIds",
  ], ["registeredPermissionIds"]);
  const definitions = snapshotArray(
    catalogInput.definitions,
    "operation definitions",
    MAX_OPERATION_COUNT,
  ).map((definition) => createPublicOperationDefinition(
    definition as PublicOperationDefinitionInput,
  ));
  const operationIds = definitions.map(({ operationId }) => operationId);
  if (new Set(operationIds).size !== operationIds.length) {
    invalidOperation("catalog contains a duplicate operation identifier");
  }
  const expectedOperationIds = snapshotUniqueStrings(
    catalogInput.expectedOperationIds,
    "expected operation identifiers",
    OPERATION_ID,
    true,
    MAX_OPERATION_COUNT,
    MAX_OPERATION_ID_LENGTH,
  );
  if (
    operationIds.length !== expectedOperationIds.length
    || operationIds.some((operationId, index) => (
      operationId !== expectedOperationIds[index]
    ))
  ) {
    invalidOperation("catalog does not match the expected operation identifiers");
  }

  const requiredIds = snapshotUniqueStrings(
    catalogInput.idempotencyRequiredOperationIds,
    "required idempotency operation identifiers",
    OPERATION_ID,
    true,
    MAX_OPERATION_COUNT,
    MAX_OPERATION_ID_LENGTH,
  );
  const requiredIdSet = new Set(requiredIds);
  if (
    requiredIds.some((operationId) => !operationIds.includes(operationId))
    || definitions.some(({ operationId, idempotencyRequired }) => (
      idempotencyRequired !== requiredIdSet.has(operationId)
    ))
  ) {
    invalidOperation("catalog idempotency classification is incomplete");
  }

  const registeredIds = snapshotUniqueStrings(
    catalogInput.registeredPermissionIds ?? CORE_PUBLIC_PERMISSION_IDS,
    "registered permission identifiers",
    /^reserbase\.[a-z0-9.-]+$/,
    true,
    MAX_REGISTERED_PERMISSION_COUNT,
  );
  const registeredIdSet = new Set(
    registeredIds.map((permissionId) => createPublicPermission(permissionId).permissionId),
  );
  for (const definition of definitions) {
    for (const alternative of definition.authorization.alternatives) {
      if (alternative.permissionIds.some((permissionId) => (
        !registeredIdSet.has(permissionId)
      ))) {
        invalidOperation("catalog contains an unregistered permission");
      }
    }
  }
  return Object.freeze(definitions);
}

export const CORE_OPERATION_IDS = Object.freeze([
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
] as const);

export type CoreOperationId = (typeof CORE_OPERATION_IDS)[number];

const REQUIRED_IDEMPOTENCY_OPERATION_IDS = Object.freeze([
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
] as const satisfies readonly CoreOperationId[]);
const REQUIRED_IDEMPOTENCY_OPERATION_ID_SET = new Set<string>(
  REQUIRED_IDEMPOTENCY_OPERATION_IDS,
);

export const CORE_OPERATION_IDEMPOTENCY_REQUIREMENTS = Object.freeze(
  Object.fromEntries(CORE_OPERATION_IDS.map((operationId) => [
    operationId,
    REQUIRED_IDEMPOTENCY_OPERATION_ID_SET.has(operationId),
  ])) as Readonly<Record<CoreOperationId, boolean>>,
);

const ALL_ORGANIZATION_ROLES = [
  "ORG_ADMIN",
  "MANAGER",
  "EMPLOYEE",
  "CUSTOMER",
] as const;
const MANAGER_ROLES = ["ORG_ADMIN", "MANAGER"] as const;
const RESOURCE_MANAGER_ROLES = ["ORG_ADMIN", "MANAGER", "EMPLOYEE"] as const;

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

type CoreOperationFamily = keyof typeof FAMILY_SCENARIOS;

function authorization(
  ...alternatives: PublicAuthorizationRequirementInput["alternatives"]
): PublicAuthorizationRequirementInput {
  return { alternatives };
}

function alternative(
  permissionId: PublicPermissionId,
  authority: PublicAuthorizationRequirementInput["alternatives"][number]["authority"],
) {
  return { permissionIds: [permissionId], authority };
}

const systemRead = authorization(alternative(
  "reserbase.system-organization.read",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const systemManage = authorization(alternative(
  "reserbase.system-organization.manage",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const userRead = authorization(alternative(
  "reserbase.user.read",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const userManage = authorization(alternative(
  "reserbase.user.manage",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const authSessionRead = authorization(alternative(
  "reserbase.auth-session.read",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const authSessionManage = authorization(alternative(
  "reserbase.auth-session.manage",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const multiFactorRead = authorization(alternative(
  "reserbase.multi-factor.read",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const multiFactorManage = authorization(alternative(
  "reserbase.multi-factor.manage",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const oauthClientRead = authorization(alternative(
  "reserbase.oauth-client.read",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const oauthClientManage = authorization(alternative(
  "reserbase.oauth-client.manage",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const signingKeyRead = authorization(alternative(
  "reserbase.signing-key.read",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const signingKeyManage = authorization(alternative(
  "reserbase.signing-key.manage",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const externalIdentityRead = authorization(alternative(
  "reserbase.external-identity.read",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const externalIdentityManage = authorization(alternative(
  "reserbase.external-identity.manage",
  { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
));
const apiCredentialRead = authorization(alternative(
  "reserbase.api-credential.read",
  { kind: "OWNERSHIP", relation: "REQUEST_PRINCIPAL" },
));
const apiCredentialManage = authorization(alternative(
  "reserbase.api-credential.manage",
  { kind: "OWNERSHIP", relation: "REQUEST_PRINCIPAL" },
));
const applicationPasswordRead = authorization(alternative(
  "reserbase.application-password.read",
  { kind: "OWNERSHIP", relation: "REQUEST_PRINCIPAL" },
));
const applicationPasswordManage = authorization(alternative(
  "reserbase.application-password.manage",
  { kind: "OWNERSHIP", relation: "REQUEST_PRINCIPAL" },
));
const webhookRead = authorization(alternative(
  "reserbase.webhook.read",
  { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
));
const webhookManage = authorization(alternative(
  "reserbase.webhook.manage",
  { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
));
const organizationRead = authorization(alternative(
  "reserbase.organization.read",
  { kind: "ORGANIZATION", roles: ALL_ORGANIZATION_ROLES },
));
const organizationManage = authorization(alternative(
  "reserbase.organization.manage",
  { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
));
const scopeRead = authorization(alternative(
  "reserbase.scope.read",
  { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
));
const scopeManage = authorization(alternative(
  "reserbase.scope.manage",
  { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
));
const membershipRead = authorization(alternative(
  "reserbase.membership.read",
  { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
));
const membershipManage = authorization(alternative(
  "reserbase.membership.manage",
  { kind: "ORGANIZATION", roles: MANAGER_ROLES },
));
const catalogRead = authorization(alternative(
  "reserbase.catalog.read",
  { kind: "SCOPE", roles: ALL_ORGANIZATION_ROLES, target: "TARGET_SCOPE" },
));
const catalogManage = authorization(alternative(
  "reserbase.catalog.manage",
  { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
));
const catalogManageOrPublish = authorization(
  alternative(
    "reserbase.catalog.manage",
    { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
  ),
  alternative(
    "reserbase.catalog.publish",
    { kind: "OWNERSHIP", relation: "CATALOG_PRINCIPAL_OWNER" },
  ),
);
const policyRead = authorization(alternative(
  "reserbase.policy.read",
  { kind: "SCOPE", roles: ALL_ORGANIZATION_ROLES, target: "TARGET_SCOPE" },
));
const policyManage = authorization(
  alternative(
    "reserbase.policy.manage",
    { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
  ),
  alternative(
    "reserbase.policy.manage",
    { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
  ),
  alternative(
    "reserbase.policy.manage",
    {
      kind: "RESOURCE",
      roles: RESOURCE_MANAGER_ROLES,
      target: "TARGET_RESOURCE",
    },
  ),
  alternative(
    "reserbase.policy.manage",
    { kind: "OWNERSHIP", relation: "CATALOG_PRINCIPAL_OWNER" },
  ),
);
const scheduleRead = authorization(
  alternative(
    "reserbase.schedule.read",
    { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
  ),
  alternative(
    "reserbase.schedule.read",
    {
      kind: "RESOURCE",
      roles: RESOURCE_MANAGER_ROLES,
      target: "TARGET_RESOURCE",
    },
  ),
  alternative(
    "reserbase.schedule.read",
    { kind: "OWNERSHIP", relation: "CATALOG_PRINCIPAL_OWNER" },
  ),
);
const scheduleManage = authorization(
  alternative(
    "reserbase.schedule.manage",
    { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
  ),
  alternative(
    "reserbase.schedule.manage",
    {
      kind: "RESOURCE",
      roles: RESOURCE_MANAGER_ROLES,
      target: "TARGET_RESOURCE",
    },
  ),
  alternative(
    "reserbase.schedule.manage",
    { kind: "OWNERSHIP", relation: "CATALOG_PRINCIPAL_OWNER" },
  ),
);
const occurrenceRead = authorization(alternative(
  "reserbase.occurrence.read",
  { kind: "SCOPE", roles: ALL_ORGANIZATION_ROLES, target: "TARGET_SCOPE" },
));
const occurrenceManage = authorization(alternative(
  "reserbase.occurrence.manage",
  { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
));
const bookingRead = authorization(
  alternative(
    "reserbase.booking.read",
    { kind: "OWNERSHIP", relation: "BOOKING_CREATOR_OR_PARTICIPANT" },
  ),
  alternative(
    "reserbase.booking.manage",
    {
      kind: "RESOURCE",
      roles: RESOURCE_MANAGER_ROLES,
      target: "EVERY_AFFECTED_RESOURCE",
    },
  ),
);
const bookingCreate = authorization(alternative(
  "reserbase.booking.create",
  { kind: "OWNERSHIP", relation: "REQUEST_PRINCIPAL" },
));
const bookingConfirmHold = authorization(alternative(
  "reserbase.booking.create",
  { kind: "OWNERSHIP", relation: "BOOKING_CREATOR_OR_PARTICIPANT" },
));
const bookingApprove = authorization(alternative(
  "reserbase.booking.approve",
  {
    kind: "RESOURCE",
    roles: RESOURCE_MANAGER_ROLES,
    target: "EVERY_AFFECTED_RESOURCE",
  },
));
const bookingAssign = authorization(alternative(
  "reserbase.booking.assign",
  {
    kind: "RESOURCE",
    roles: RESOURCE_MANAGER_ROLES,
    target: "EVERY_AFFECTED_RESOURCE",
  },
));
const bookingOwnerOrManager = authorization(
  alternative(
    "reserbase.booking.create",
    { kind: "OWNERSHIP", relation: "BOOKING_CREATOR_OR_PARTICIPANT" },
  ),
  alternative(
    "reserbase.booking.manage",
    {
      kind: "RESOURCE",
      roles: RESOURCE_MANAGER_ROLES,
      target: "EVERY_AFFECTED_RESOURCE",
    },
  ),
);
const bookingManage = authorization(alternative(
  "reserbase.booking.manage",
  {
    kind: "RESOURCE",
    roles: RESOURCE_MANAGER_ROLES,
    target: "EVERY_AFFECTED_RESOURCE",
  },
));
const bookingSeriesRead = authorization(
  alternative(
    "reserbase.booking-series.read",
    { kind: "OWNERSHIP", relation: "BOOKING_SERIES_OWNER" },
  ),
  alternative(
    "reserbase.booking-series.manage",
    {
      kind: "RESOURCE",
      roles: RESOURCE_MANAGER_ROLES,
      target: "EVERY_AFFECTED_RESOURCE",
    },
  ),
);
const bookingSeriesCreate = authorization(
  alternative(
    "reserbase.booking-series.create",
    { kind: "OWNERSHIP", relation: "REQUEST_PRINCIPAL" },
  ),
  alternative(
    "reserbase.booking-series.manage",
    { kind: "SCOPE", roles: MANAGER_ROLES, target: "EVERY_AFFECTED_SCOPE" },
  ),
  alternative(
    "reserbase.booking-series.manage",
    {
      kind: "RESOURCE",
      roles: ["EMPLOYEE"],
      target: "EVERY_AFFECTED_RESOURCE",
    },
  ),
);
const bookingSeriesManage = authorization(
  alternative(
    "reserbase.booking-series.create",
    { kind: "OWNERSHIP", relation: "BOOKING_SERIES_OWNER" },
  ),
  alternative(
    "reserbase.booking-series.manage",
    {
      kind: "RESOURCE",
      roles: RESOURCE_MANAGER_ROLES,
      target: "EVERY_AFFECTED_RESOURCE",
    },
  ),
);
const waitlistJoin = authorization(alternative(
  "reserbase.waitlist.join",
  { kind: "OWNERSHIP", relation: "REQUEST_PRINCIPAL" },
));
const waitlistOwn = authorization(alternative(
  "reserbase.waitlist.read",
  { kind: "OWNERSHIP", relation: "WAITLIST_ENTRY_OWNER" },
));
const waitlistLeave = authorization(alternative(
  "reserbase.waitlist.join",
  { kind: "OWNERSHIP", relation: "WAITLIST_ENTRY_OWNER" },
));
const waitlistManage = authorization(alternative(
  "reserbase.waitlist.manage",
  { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
));
const waitlistPromote = waitlistManage;
const paymentManagement = alternative(
  "reserbase.payment.manage",
  { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
);
const paymentCreateOrManage = authorization(alternative(
  "reserbase.payment.create",
  { kind: "OWNERSHIP", relation: "BOOKING_CREATOR_OR_PARTICIPANT" },
), paymentManagement);
const paymentManage = authorization(paymentManagement);
const refundManage = authorization(alternative(
  "reserbase.refund.manage",
  { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
));
const notificationRead = authorization(alternative(
  "reserbase.notification.read",
  { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
));
const notificationManage = authorization(alternative(
  "reserbase.notification.manage",
  { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
));
const providerRead = authorization(alternative(
  "reserbase.provider.read",
  { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
));
const deadLetterRead = authorization(alternative(
  "reserbase.dead-letter.read",
  { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
));
const deadLetterManage = authorization(alternative(
  "reserbase.dead-letter.manage",
  { kind: "ORGANIZATION", roles: ["ORG_ADMIN"] },
));
const auditRead = authorization(
  alternative(
    "reserbase.audit.read",
    { kind: "SYSTEM", role: "SYSTEM_ADMIN" },
  ),
  alternative(
    "reserbase.audit.read",
    { kind: "SCOPE", roles: MANAGER_ROLES, target: "TARGET_SCOPE" },
  ),
);

const AUTH_ERRORS = [
  "AUTHENTICATED_PRINCIPAL_REQUIRED",
  "AUTHORIZATION_DENIED",
] as const;
const MUTATION_ERRORS = [
  "VALIDATION_FAILED",
  "IDEMPOTENCY_CONFLICT",
  "IDEMPOTENCY_IN_PROGRESS",
] as const;
const ORGANIZATION_ERRORS = [
  ...AUTH_ERRORS,
  "ORGANIZATION_CONTEXT_REQUIRED",
] as const;
const TENANT_TARGET_ERRORS = [
  ...ORGANIZATION_ERRORS,
  "TENANT_RECORD_NOT_FOUND",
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

const CORE_OPERATION_ERROR_CODES = {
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
} as const satisfies Record<CoreOperationId, readonly string[]>;

interface DefineCoreOperationOptions {
  readonly authorization: PublicAuthorizationRequirementInput;
  readonly mutation?: boolean;
  readonly anonymous?: boolean;
  readonly resultPolicy?: PublicOperationResultPolicy;
  readonly success?: PublicOperationSuccess;
}

const ONE_TIME_SECRET_OPERATION_IDS = new Set<CoreOperationId>([
  "oauthClient.create",
  "apiCredential.create",
  "applicationPassword.create",
  "webhookSubscription.create",
  "webhookSubscription.rotate",
]);

function defineCoreOperation(
  operationId: CoreOperationId,
  options: DefineCoreOperationOptions,
): PublicOperationDefinition {
  const mutation = options.mutation ?? false;
  const resultPolicy = options.resultPolicy
    ?? (ONE_TIME_SECRET_OPERATION_IDS.has(operationId)
      ? "ONE_TIME_SECRET"
      : "APPLICATION");
  const family = operationId.slice(0, operationId.indexOf(".")) as CoreOperationFamily;
  return createPublicOperationDefinition({
    operationId,
    authorization: options.authorization,
    anonymousAccess: options.anonymous
      ? { allowed: true, requirement: "VISIBLE_OFFERING" }
      : { allowed: false },
    organizationContextRequired:
      !operationId.startsWith("systemOrganization.")
      && !operationId.startsWith("audit.")
      && !operationId.startsWith("user.")
      && !operationId.startsWith("authSession.")
      && !operationId.startsWith("multiFactor.")
      && !operationId.startsWith("oauthClient.")
      && !operationId.startsWith("signingKey.")
      && !operationId.startsWith("externalIdentity."),
    mutation,
    idempotencyRequired: REQUIRED_IDEMPOTENCY_OPERATION_ID_SET.has(operationId),
    idempotencyScope: mutation && resultPolicy === "APPLICATION"
      ? "PRINCIPAL_OR_SERVICE_PRINCIPAL"
      : "NONE",
    resultPolicy,
    success: options.success ?? "VALUE",
    errorCodes: CORE_OPERATION_ERROR_CODES[operationId],
    scenarioIds: FAMILY_SCENARIOS[family],
  });
}

const CORE_OPERATION_DEFINITIONS = [
  defineCoreOperation("systemOrganization.list", { authorization: systemRead }),
  defineCoreOperation("systemOrganization.read", { authorization: systemRead }),
  defineCoreOperation("systemOrganization.create", {
    authorization: systemManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("systemOrganization.update", {
    authorization: systemManage, mutation: true,
  }),
  defineCoreOperation("systemOrganization.deactivate", {
    authorization: systemManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("organization.read", { authorization: organizationRead }),
  defineCoreOperation("organization.update", {
    authorization: organizationManage, mutation: true,
  }),
  defineCoreOperation("scope.list", { authorization: scopeRead }),
  defineCoreOperation("scope.read", { authorization: scopeRead }),
  defineCoreOperation("scope.create", {
    authorization: scopeManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("scope.update", { authorization: scopeManage, mutation: true }),
  defineCoreOperation("scope.move", { authorization: scopeManage, mutation: true }),
  defineCoreOperation("scope.deactivate", {
    authorization: scopeManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("membership.list", { authorization: membershipRead }),
  defineCoreOperation("membership.read", { authorization: membershipRead }),
  defineCoreOperation("membership.create", {
    authorization: membershipManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("membership.update", {
    authorization: membershipManage, mutation: true,
  }),
  defineCoreOperation("membership.deactivate", {
    authorization: membershipManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("resource.list", { authorization: catalogRead, anonymous: true }),
  defineCoreOperation("resource.read", { authorization: catalogRead, anonymous: true }),
  defineCoreOperation("resource.create", {
    authorization: catalogManageOrPublish, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("resource.update", {
    authorization: catalogManageOrPublish, mutation: true,
  }),
  defineCoreOperation("resource.deactivate", {
    authorization: catalogManageOrPublish, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("resourcePool.list", { authorization: catalogRead, anonymous: true }),
  defineCoreOperation("resourcePool.read", { authorization: catalogRead, anonymous: true }),
  defineCoreOperation("resourcePool.create", {
    authorization: catalogManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("resourcePool.update", {
    authorization: catalogManage, mutation: true,
  }),
  defineCoreOperation("resourcePool.deactivate", {
    authorization: catalogManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("service.list", { authorization: catalogRead, anonymous: true }),
  defineCoreOperation("service.read", { authorization: catalogRead, anonymous: true }),
  defineCoreOperation("service.create", {
    authorization: catalogManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("service.update", { authorization: catalogManage, mutation: true }),
  defineCoreOperation("service.deactivate", {
    authorization: catalogManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("serviceOffering.list", {
    authorization: catalogRead,
    anonymous: true,
  }),
  defineCoreOperation("serviceOffering.read", {
    authorization: catalogRead, anonymous: true,
  }),
  defineCoreOperation("serviceOffering.create", {
    authorization: catalogManageOrPublish, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("serviceOffering.update", {
    authorization: catalogManageOrPublish, mutation: true,
  }),
  defineCoreOperation("serviceOffering.deactivate", {
    authorization: catalogManageOrPublish, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("policy.readResolved", {
    authorization: policyRead, anonymous: true,
  }),
  defineCoreOperation("policy.putOverride", {
    authorization: policyManage, mutation: true,
  }),
  defineCoreOperation("policy.removeOverride", {
    authorization: policyManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("schedule.read", { authorization: scheduleRead }),
  defineCoreOperation("schedule.replace", {
    authorization: scheduleManage, mutation: true,
  }),
  defineCoreOperation("availability.read", {
    authorization: catalogRead, anonymous: true,
  }),
  defineCoreOperation("occurrence.list", {
    authorization: occurrenceRead, anonymous: true,
  }),
  defineCoreOperation("occurrence.read", {
    authorization: occurrenceRead, anonymous: true,
  }),
  defineCoreOperation("occurrence.create", {
    authorization: occurrenceManage,
    mutation: true,
    success: "CREATED",
  }),
  defineCoreOperation("occurrence.update", {
    authorization: occurrenceManage, mutation: true,
  }),
  defineCoreOperation("occurrence.deactivate", {
    authorization: occurrenceManage,
    mutation: true,
    success: "EMPTY",
  }),
  defineCoreOperation("booking.list", { authorization: authorization(
    alternative("reserbase.booking.read", { kind: "OWNERSHIP", relation: "REQUEST_PRINCIPAL" }),
    alternative("reserbase.booking.manage", {
      kind: "ORGANIZATION", roles: RESOURCE_MANAGER_ROLES,
    }),
  ) }),
  defineCoreOperation("booking.read", { authorization: bookingRead }),
  defineCoreOperation("booking.create", {
    authorization: bookingCreate,
    mutation: true,
    success: "CREATED",
  }),
  defineCoreOperation("booking.confirmHold", { authorization: bookingConfirmHold, mutation: true }),
  defineCoreOperation("booking.approve", {
    authorization: bookingApprove, mutation: true,
  }),
  defineCoreOperation("booking.reject", {
    authorization: authorization(alternative(
      "reserbase.booking.approve",
      { kind: "RESOURCE", roles: MANAGER_ROLES, target: "EVERY_AFFECTED_RESOURCE" },
    )),
    mutation: true,
  }),
  defineCoreOperation("booking.assign", {
    authorization: bookingAssign, mutation: true,
  }),
  defineCoreOperation("booking.reassign", {
    authorization: bookingAssign, mutation: true,
  }),
  defineCoreOperation("booking.reschedule", {
    authorization: bookingOwnerOrManager, mutation: true,
  }),
  defineCoreOperation("booking.changePartySize", {
    authorization: bookingOwnerOrManager, mutation: true,
  }),
  defineCoreOperation("booking.cancel", {
    authorization: bookingOwnerOrManager, mutation: true,
  }),
  defineCoreOperation("booking.complete", {
    authorization: bookingManage, mutation: true,
  }),
  defineCoreOperation("booking.markNoShow", {
    authorization: bookingManage, mutation: true,
  }),
  defineCoreOperation("bookingSeries.read", { authorization: bookingSeriesRead }),
  defineCoreOperation("bookingSeries.create", {
    authorization: bookingSeriesCreate,
    mutation: true,
    success: "CREATED",
  }),
  defineCoreOperation("bookingSeries.editOccurrence", {
    authorization: bookingSeriesManage, mutation: true,
  }),
  defineCoreOperation("bookingSeries.splitForward", {
    authorization: bookingSeriesManage, mutation: true,
  }),
  defineCoreOperation("bookingSeries.editWhole", {
    authorization: bookingSeriesManage, mutation: true,
  }),
  defineCoreOperation("waitlist.join", {
    authorization: waitlistJoin,
    mutation: true,
    success: "CREATED",
  }),
  defineCoreOperation("waitlist.readOwn", { authorization: waitlistOwn }),
  defineCoreOperation("waitlist.leave", {
    authorization: waitlistLeave, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("waitlist.accept", {
    authorization: waitlistLeave, mutation: true,
  }),
  defineCoreOperation("waitlist.listManaged", { authorization: waitlistManage }),
  defineCoreOperation("waitlist.promote", {
    authorization: waitlistPromote, mutation: true, success: "ACCEPTED",
  }),
  defineCoreOperation("webhookSubscription.create", {
    authorization: webhookManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("webhookSubscription.read", {
    authorization: webhookRead,
  }),
  defineCoreOperation("webhookSubscription.update", {
    authorization: webhookManage, mutation: true,
  }),
  defineCoreOperation("webhookSubscription.disable", {
    authorization: webhookManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("webhookSubscription.rotate", {
    authorization: webhookManage, mutation: true,
  }),
  defineCoreOperation("webhookSubscription.test", {
    authorization: webhookManage, mutation: true, success: "ACCEPTED",
  }),
  defineCoreOperation("webhookSubscription.inspect", {
    authorization: webhookRead,
  }),
  defineCoreOperation("paymentIntent.create", {
    authorization: paymentCreateOrManage, mutation: true, success: "ACCEPTED",
  }),
  defineCoreOperation("paymentIntent.cancel", {
    authorization: paymentCreateOrManage, mutation: true, success: "ACCEPTED",
  }),
  defineCoreOperation("paymentIntent.reconcile", {
    authorization: paymentManage, mutation: true, success: "ACCEPTED",
  }),
  defineCoreOperation("refundIntent.createFull", {
    authorization: refundManage, mutation: true, success: "ACCEPTED",
  }),
  defineCoreOperation("refundIntent.createPartial", {
    authorization: refundManage, mutation: true, success: "ACCEPTED",
  }),
  defineCoreOperation("refundIntent.reconcile", {
    authorization: refundManage, mutation: true, success: "ACCEPTED",
  }),
  defineCoreOperation("notificationTemplate.list", {
    authorization: notificationRead,
  }),
  defineCoreOperation("notificationTemplate.read", {
    authorization: notificationRead,
  }),
  defineCoreOperation("notificationTemplate.put", {
    authorization: notificationManage, mutation: true,
  }),
  defineCoreOperation("notificationTemplate.disable", {
    authorization: notificationManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("providerState.list", {
    authorization: providerRead,
  }),
  defineCoreOperation("deadLetter.list", {
    authorization: deadLetterRead,
  }),
  defineCoreOperation("deadLetter.read", {
    authorization: deadLetterRead,
  }),
  defineCoreOperation("deadLetter.replay", {
    authorization: deadLetterManage, mutation: true, success: "ACCEPTED",
  }),
  defineCoreOperation("audit.list", { authorization: auditRead }),
  defineCoreOperation("audit.read", { authorization: auditRead }),
  defineCoreOperation("user.list", { authorization: userRead }),
  defineCoreOperation("user.create", {
    authorization: userManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("authSession.list", {
    authorization: authSessionRead,
  }),
  defineCoreOperation("authSession.revoke", {
    authorization: authSessionManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("multiFactor.read", {
    authorization: multiFactorRead,
  }),
  defineCoreOperation("multiFactor.reset", {
    authorization: multiFactorManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("oauthClient.list", { authorization: oauthClientRead }),
  defineCoreOperation("oauthClient.create", {
    authorization: oauthClientManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("oauthClient.revoke", {
    authorization: oauthClientManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("signingKey.list", { authorization: signingKeyRead }),
  defineCoreOperation("signingKey.rotate", {
    authorization: signingKeyManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("signingKey.revoke", {
    authorization: signingKeyManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("externalIdentity.list", {
    authorization: externalIdentityRead,
  }),
  defineCoreOperation("externalIdentity.link", {
    authorization: externalIdentityManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("externalIdentity.revoke", {
    authorization: externalIdentityManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("apiCredential.list", {
    authorization: apiCredentialRead,
  }),
  defineCoreOperation("apiCredential.create", {
    authorization: apiCredentialManage, mutation: true, success: "CREATED",
  }),
  defineCoreOperation("apiCredential.revoke", {
    authorization: apiCredentialManage, mutation: true, success: "EMPTY",
  }),
  defineCoreOperation("applicationPassword.list", {
    authorization: applicationPasswordRead,
  }),
  defineCoreOperation("applicationPassword.create", {
    authorization: applicationPasswordManage,
    mutation: true,
    success: "CREATED",
  }),
  defineCoreOperation("applicationPassword.revoke", {
    authorization: applicationPasswordManage,
    mutation: true,
    success: "EMPTY",
  }),
] as const;

export const CORE_OPERATION_CATALOG = createPublicOperationCatalog({
  definitions: CORE_OPERATION_DEFINITIONS,
  expectedOperationIds: CORE_OPERATION_IDS,
  idempotencyRequiredOperationIds: REQUIRED_IDEMPOTENCY_OPERATION_IDS,
});

export const CORE_DELIVERY_OPERATION_FAMILIES = Object.freeze([
  "waitlist",
  "webhookSubscription",
  "paymentIntent",
  "refundIntent",
  "notificationTemplate",
  "providerState",
  "deadLetter",
] as const);
const deliveryOperationFamilies = new Set<string>(
  CORE_DELIVERY_OPERATION_FAMILIES,
);
export const CORE_DELIVERY_OPERATION_CATALOG = Object.freeze(
  CORE_OPERATION_CATALOG.filter(({ operationId }) => (
    deliveryOperationFamilies.has(operationId.slice(0, operationId.indexOf(".")))
  )),
);
