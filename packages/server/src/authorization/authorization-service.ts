import { types as utilTypes } from "node:util";

import {
  StableError,
  createOrganizationMembership,
  createOrganizationOperationScope,
  createPublicPermission,
  createSystemOperationScope,
  requireIdentifier,
  requireOrganizationContext,
  type OperationScope,
  type OrganizationMembership,
  type OrganizationOperationScope,
  type PublicAuthorizationStateRepository,
  type PublicAuthorizationAlternative,
  type PublicAuthorityRequirement,
  type PublicCatalogAuthorizationTarget,
  type ReserbaseRequestContext,
} from "@reserbase/core";

import {
  createPublicOperationDefinition,
  type PublicOperationDefinition,
} from "../operations/core-operation-catalog.js";

const MAX_AUTHORIZATION_TARGET_IDS = 256;
const MAX_RESOLVED_PERMISSIONS = 256;

export type {
  PublicAuthorizationStateRepository,
  PublicCatalogAuthorizationTarget,
} from "@reserbase/core";

export interface PublicAuthorizationTarget {
  readonly scopeNodeIds?: readonly string[];
  readonly resourceIds?: readonly string[];
  readonly catalogTarget?: PublicCatalogAuthorizationTarget;
  readonly bookingId?: string;
  readonly occurrenceId?: string;
  readonly bookingSeriesId?: string;
  readonly waitlistEntryId?: string;
  readonly visibleServiceOfferingId?: string;
}

export interface PublicAuthorizationService {
  authorize(
    context: ReserbaseRequestContext,
    definition: PublicOperationDefinition,
    target: PublicAuthorizationTarget,
  ): Promise<OperationScope>;
}

function invalid(label: string, reason: string): never {
  throw new TypeError(`${label} ${reason}.`);
}

function denial(): StableError {
  return new StableError(
    "AUTHORIZATION_DENIED",
    "The public operation is not authorized.",
  );
}

function authenticatedPrincipalRequired(): StableError {
  return new StableError(
    "AUTHENTICATED_PRINCIPAL_REQUIRED",
    "An authenticated principal is required.",
  );
}

function snapshotRecord(
  value: unknown,
  label: string,
  allowedKeys: readonly string[],
): Readonly<Record<string, unknown>> {
  if (
    typeof value !== "object"
    || value === null
    || utilTypes.isProxy(value)
    || Array.isArray(value)
  ) {
    return invalid(label, "must be a plain data record");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return invalid(label, "must be a plain data record");
  }
  const allowed = new Set(allowedKeys);
  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      return invalid(label, "has invalid fields");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      return invalid(label, "must contain data properties only");
    }
    snapshot[key] = descriptor.value;
  }
  return Object.freeze(snapshot);
}

function snapshotArray(
  value: unknown,
  label: string,
  maximumLength: number,
): readonly unknown[] {
  if (
    typeof value !== "object"
    || value === null
    || utilTypes.isProxy(value)
    || !Array.isArray(value)
  ) {
    return invalid(label, "must be a plain data array");
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
  if (
    lengthDescriptor === undefined
    || !("value" in lengthDescriptor)
    || !Number.isSafeInteger(lengthDescriptor.value)
    || lengthDescriptor.value < 0
    || lengthDescriptor.value > maximumLength
  ) {
    return invalid(label, "has an invalid length");
  }
  const expected = new Set(["length"]);
  const snapshot: unknown[] = [];
  for (let index = 0; index < lengthDescriptor.value; index += 1) {
    const key = String(index);
    expected.add(key);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      return invalid(label, "must be a dense data array");
    }
    snapshot.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).some((key) => (
    typeof key !== "string" || !expected.has(key)
  ))) {
    return invalid(label, "has invalid fields");
  }
  return Object.freeze(snapshot);
}

function snapshotIdentifiers(
  value: unknown,
  label: string,
): readonly string[] {
  if (value === undefined) {
    return Object.freeze([]);
  }
  const identifiers = snapshotArray(
    value,
    label,
    MAX_AUTHORIZATION_TARGET_IDS,
  ).map(requireIdentifier);
  if (new Set(identifiers).size !== identifiers.length) {
    return invalid(label, "must not contain duplicate identifiers");
  }
  return Object.freeze(identifiers);
}

function optionalIdentifier(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    return requireIdentifier(value);
  } catch (error) {
    throw new TypeError(`${label} must be a valid identifier.`, { cause: error });
  }
}

function requireContextText(
  value: unknown,
  label: string,
  maximumLength?: number,
): string {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || (
      maximumLength !== undefined
      && Array.from(value).length > maximumLength
    )
  ) {
    return invalid(label, "must be a non-empty bounded string");
  }
  return value;
}

function optionalContextText(value: unknown, label: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireContextText(value, label);
}

function snapshotPrincipal(value: unknown) {
  const principal = snapshotRecord(
    value,
    "Request principal",
    ["kind", "principalId"],
  );
  if (principal.kind === "anonymous") {
    if (Object.keys(principal).length !== 1) {
      return invalid("Request principal", "has invalid fields");
    }
    return Object.freeze({ kind: "anonymous" as const });
  }
  if (principal.kind === "principal") {
    if (Object.keys(principal).length !== 2) {
      return invalid("Request principal", "has invalid fields");
    }
    return Object.freeze({
      kind: "principal" as const,
      principalId: requireIdentifier(principal.principalId),
    });
  }
  return invalid("Request principal", "has an invalid kind");
}

function snapshotCatalogTarget(
  value: unknown,
): PublicCatalogAuthorizationTarget | undefined {
  if (value === undefined) {
    return undefined;
  }
  const target = snapshotRecord(
    value,
    "Public catalog authorization target",
    ["kind", "principalId", "targetId"],
  );
  if (target.kind === "REQUEST_PRINCIPAL") {
    if (Object.keys(target).length !== 2) {
      return invalid("Public catalog authorization target", "has invalid fields");
    }
    return Object.freeze({
      kind: "REQUEST_PRINCIPAL",
      principalId: requireIdentifier(target.principalId),
    });
  }
  if (target.kind !== "RESOURCE" && target.kind !== "SERVICE_OFFERING") {
    return invalid("Public catalog authorization target", "has an invalid kind");
  }
  if (Object.keys(target).length !== 2) {
    return invalid("Public catalog authorization target", "has invalid fields");
  }
  return Object.freeze({
    kind: target.kind,
    targetId: requireIdentifier(target.targetId),
  });
}

function snapshotTarget(value: unknown): PublicAuthorizationTarget {
  const target = snapshotRecord(value, "Public authorization target", [
    "scopeNodeIds",
    "resourceIds",
    "catalogTarget",
    "bookingId",
    "occurrenceId",
    "bookingSeriesId",
    "waitlistEntryId",
    "visibleServiceOfferingId",
  ]);
  return Object.freeze({
    scopeNodeIds: snapshotIdentifiers(
      target.scopeNodeIds,
      "Public authorization scope identifiers",
    ),
    resourceIds: snapshotIdentifiers(
      target.resourceIds,
      "Public authorization resource identifiers",
    ),
    catalogTarget: snapshotCatalogTarget(target.catalogTarget),
    bookingId: optionalIdentifier(target.bookingId, "Booking identifier"),
    occurrenceId: optionalIdentifier(target.occurrenceId, "Occurrence identifier"),
    bookingSeriesId: optionalIdentifier(
      target.bookingSeriesId,
      "Booking series identifier",
    ),
    waitlistEntryId: optionalIdentifier(
      target.waitlistEntryId,
      "Waitlist entry identifier",
    ),
    visibleServiceOfferingId: optionalIdentifier(
      target.visibleServiceOfferingId,
      "Visible service offering identifier",
    ),
  });
}

function snapshotRequestContext(value: unknown) {
  const context = snapshotRecord(value, "ReserbaseRequestContext", [
    "principal",
    "organizationId",
    "sessionId",
    "authenticationMethod",
    "locale",
    "timeZone",
    "permissions",
    "requestId",
  ]);
  if (
    !Object.hasOwn(context, "principal")
    || !Object.hasOwn(context, "locale")
    || !Object.hasOwn(context, "timeZone")
    || !Object.hasOwn(context, "permissions")
    || !Object.hasOwn(context, "requestId")
  ) {
    return invalid("ReserbaseRequestContext", "has invalid fields");
  }
  const principal = snapshotPrincipal(context.principal);
  const permissions = snapshotArray(
    context.permissions,
    "Resolved permissions",
    MAX_RESOLVED_PERMISSIONS,
  ).map((value) => {
    const permission = snapshotRecord(
      value,
      "Resolved permission",
      ["permissionId"],
    );
    if (Object.keys(permission).length !== 1) {
      return invalid("Resolved permission", "has invalid fields");
    }
    if (typeof permission.permissionId !== "string") {
      return invalid("Resolved permission", "has an invalid identifier");
    }
    return createPublicPermission(permission.permissionId).permissionId;
  });
  if (new Set(permissions).size !== permissions.length) {
    return invalid("Resolved permissions", "must not contain duplicates");
  }
  const organizationId = optionalIdentifier(
    context.organizationId,
    "Organization identifier",
  );
  const sessionId = optionalContextText(context.sessionId, "Session identifier");
  const authenticationMethod = context.authenticationMethod;
  if (authenticationMethod !== undefined
    && authenticationMethod !== "interactive" && authenticationMethod !== "delegated") {
    return invalid("Authentication method", "is invalid");
  }
  const safeContext: ReserbaseRequestContext = Object.freeze({
    principal,
    ...(organizationId === undefined ? {} : { organizationId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(authenticationMethod === undefined ? {} : { authenticationMethod }),
    locale: requireContextText(context.locale, "Locale"),
    timeZone: requireContextText(context.timeZone, "Time zone"),
    permissions: Object.freeze(permissions.map((permissionId) => Object.freeze({
      permissionId,
    }))),
    requestId: requireContextText(context.requestId, "Request identifier", 255),
  });
  return Object.freeze({
    context: safeContext,
    permissions: new Set<string>(permissions),
  });
}

function hasPermissions(
  permissionIds: readonly string[],
  permissions: ReadonlySet<string>,
): boolean {
  return permissionIds.every((permissionId) => permissions.has(permissionId));
}

async function scopeAuthorityMatches(
  state: PublicAuthorizationStateRepository,
  scope: OrganizationOperationScope,
  membership: OrganizationMembership,
  authority: Extract<PublicAuthorityRequirement, { kind: "SCOPE" }>,
  target: PublicAuthorizationTarget,
): Promise<boolean> {
  const scopeNodeIds = [...(target.scopeNodeIds ?? [])];
  if (target.occurrenceId !== undefined) {
    const storedScope = await state.findOccurrenceScope?.(scope, target.occurrenceId);
    if (storedScope === null || storedScope === undefined) return false;
    if (!scopeNodeIds.includes(storedScope)) scopeNodeIds.push(storedScope);
  }
  if (target.catalogTarget?.kind === "SERVICE_OFFERING") {
    const storedScope = await state.findOfferingScope?.(scope, target.catalogTarget.targetId);
    if (storedScope === null || storedScope === undefined) return false;
    if (!scopeNodeIds.includes(storedScope)) scopeNodeIds.push(storedScope);
  }
  const resourceId = target.catalogTarget?.kind === "RESOURCE"
    ? target.catalogTarget.targetId
    : undefined;
  if (
    (resourceId === undefined && scopeNodeIds.length === 0)
    || (resourceId !== undefined && await state.containsEveryResource(scope, [resourceId]) !== true)
    || (scopeNodeIds.length > 0 && await state.containsEveryScope(scope, scopeNodeIds) !== true)
  ) {
    return false;
  }
  const allowedRoles = new Set(authority.roles);
  if (allowedRoles.has("ORG_ADMIN") && membership.roles.includes("ORG_ADMIN")) {
    return true;
  }
  if (allowedRoles.has("MANAGER") && membership.roles.includes("MANAGER")) {
    const ancestors = membership.assignedScopeNodeIds;
    return ancestors.length > 0
      && (resourceId === undefined || await state.isEveryResourceWithin(scope, ancestors, [resourceId]) === true)
      && (scopeNodeIds.length === 0 || await state.isEveryScopeWithin(scope, ancestors, scopeNodeIds) === true);
  }
  return membership.roles.some((role) => allowedRoles.has(role));
}

async function resourceAuthorityMatches(
  state: PublicAuthorizationStateRepository,
  scope: OrganizationOperationScope,
  principalId: string,
  membership: OrganizationMembership,
  authority: Extract<PublicAuthorityRequirement, { kind: "RESOURCE" }>,
  target: PublicAuthorizationTarget,
): Promise<boolean> {
  const resourceIds = target.resourceIds ?? [];
  if (
    resourceIds.length === 0
    || await state.containsEveryResource(scope, resourceIds) !== true
  ) {
    return false;
  }
  const allowedRoles = new Set(authority.roles);
  if (allowedRoles.has("ORG_ADMIN") && membership.roles.includes("ORG_ADMIN")) {
    return true;
  }
  if (allowedRoles.has("MANAGER") && membership.roles.includes("MANAGER")) {
    if (
      membership.assignedScopeNodeIds.length > 0
      && await state.isEveryResourceWithin(
        scope,
        membership.assignedScopeNodeIds,
        resourceIds,
      ) === true
    ) {
      return true;
    }
  }
  return allowedRoles.has("EMPLOYEE")
    && membership.roles.includes("EMPLOYEE")
    && await state.isEveryResourceOwnedOrAssignedTo(
      scope,
      principalId,
      resourceIds,
    ) === true;
}

async function ownershipAuthorityMatches(
  state: PublicAuthorizationStateRepository,
  scope: OrganizationOperationScope,
  principalId: string,
  operationId: string,
  authority: Extract<PublicAuthorityRequirement, { kind: "OWNERSHIP" }>,
  target: PublicAuthorizationTarget,
): Promise<boolean> {
  switch (authority.relation) {
    case "REQUEST_PRINCIPAL":
      return true;
    case "CATALOG_PRINCIPAL_OWNER":
      if (target.catalogTarget?.kind === "REQUEST_PRINCIPAL") {
        return target.catalogTarget.principalId === principalId
          && (
            operationId === "resource.create"
            || operationId === "serviceOffering.create"
          );
      }
      return target.catalogTarget !== undefined
        && await state.isCatalogTargetOwnedBy(
          scope,
          principalId,
          target.catalogTarget,
        ) === true;
    case "BOOKING_CREATOR_OR_PARTICIPANT":
      return target.bookingId !== undefined
        && await state.isBookingOwnedOrParticipatedBy(
          scope,
          principalId,
          target.bookingId,
        ) === true;
    case "BOOKING_SERIES_OWNER":
      return target.bookingSeriesId !== undefined
        && await state.isBookingSeriesOwnedBy(
          scope,
          principalId,
          target.bookingSeriesId,
        ) === true;
    case "WAITLIST_ENTRY_OWNER":
      return target.waitlistEntryId !== undefined
        && await state.isWaitlistEntryOwnedBy(
          scope,
          principalId,
          target.waitlistEntryId,
        ) === true;
  }
}

async function organizationAlternativeMatches(
  state: PublicAuthorizationStateRepository,
  scope: OrganizationOperationScope,
  principalId: string,
  membership: OrganizationMembership,
  operationId: string,
  alternative: PublicAuthorizationAlternative,
  target: PublicAuthorizationTarget,
): Promise<boolean> {
  switch (alternative.authority.kind) {
    case "SYSTEM":
      return false;
    case "ORGANIZATION":
      return membership.roles.some((role) => (
        alternative.authority.kind === "ORGANIZATION"
        && alternative.authority.roles.includes(role)
      ));
    case "SCOPE":
      return scopeAuthorityMatches(
        state,
        scope,
        membership,
        alternative.authority,
        target,
      );
    case "RESOURCE":
      if (operationId === "booking.reject" && state.findBookingAuthorityTarget !== undefined) {
        if (target.bookingId === undefined) return false;
        const booking = await state.findBookingAuthorityTarget(scope, target.bookingId);
        if (booking === null) return false;
        const inScope = await scopeAuthorityMatches(state, scope, membership, {
          kind: "SCOPE",
          roles: alternative.authority.roles,
          target: "TARGET_SCOPE",
        }, { scopeNodeIds: [booking.scopeNodeId] });
        return inScope && (booking.resourceIds.length === 0 || await resourceAuthorityMatches(
          state, scope, principalId, membership, alternative.authority,
          { resourceIds: booking.resourceIds },
        ));
      }
      return resourceAuthorityMatches(
        state,
        scope,
        principalId,
        membership,
        alternative.authority,
        target,
      );
    case "OWNERSHIP":
      return ownershipAuthorityMatches(
        state,
        scope,
        principalId,
        operationId,
        alternative.authority,
        target,
      );
  }
}

function snapshotStateRepository(
  value: unknown,
): PublicAuthorizationStateRepository {
  if (typeof value !== "object" || value === null || utilTypes.isProxy(value)) {
    return invalid("Public authorization state repository", "is invalid");
  }
  const methodNames = [
    "hasSystemAdministrator",
    "hasActiveOrganization",
    "findMembership",
    "containsEveryScope",
    "isEveryScopeWithin",
    "containsEveryResource",
    "isEveryResourceWithin",
    "isEveryResourceOwnedOrAssignedTo",
    "isCatalogTargetOwnedBy",
    "isBookingOwnedOrParticipatedBy",
    "isBookingSeriesOwnedBy",
    "isWaitlistEntryOwnedBy",
    "isOfferingVisible",
  ] as const;
  if (methodNames.some((methodName) => (
    typeof (value as Record<string, unknown>)[methodName] !== "function"
  ))) {
    return invalid("Public authorization state repository", "is incomplete");
  }
  return value as PublicAuthorizationStateRepository;
}

export function createPublicAuthorizationService(config: Readonly<{
  state: PublicAuthorizationStateRepository;
}>): PublicAuthorizationService {
  const snapshot = snapshotRecord(
    config,
    "Public authorization service configuration",
    ["state"],
  );
  if (Object.keys(snapshot).length !== 1) {
    return invalid("Public authorization service configuration", "is invalid");
  }
  const state = snapshotStateRepository(snapshot.state);

  return Object.freeze<PublicAuthorizationService>({
    async authorize(contextInput, definitionInput, targetInput) {
      const request = snapshotRequestContext(contextInput);
      const definition = createPublicOperationDefinition(definitionInput);
      const target = snapshotTarget(targetInput);
      const principal = request.context.principal;
      if (principal.kind === "principal") {
        for (const alternative of definition.authorization.alternatives) {
          if (
            alternative.authority.kind === "SYSTEM"
            && hasPermissions(alternative.permissionIds, request.permissions)
            && await state.hasSystemAdministrator(principal.principalId) === true
          ) {
            return createSystemOperationScope({
              principal,
              requestId: request.context.requestId,
            });
          }
        }
      }

      let organizationScope: OrganizationOperationScope | null = null;
      if (
        definition.organizationContextRequired
        || request.context.organizationId !== undefined
      ) {
        const organizationContext = requireOrganizationContext(request.context);
        organizationScope = createOrganizationOperationScope(organizationContext);
      }

      const organizationActive = organizationScope !== null
        && await state.hasActiveOrganization(organizationScope) === true;
      if (
        organizationScope !== null
        && organizationActive
        && definition.anonymousAccess.allowed
        && target.visibleServiceOfferingId !== undefined
        && await state.isOfferingVisible(
          organizationScope,
          principal.kind === "principal" ? principal.principalId : null,
          target.visibleServiceOfferingId,
        ) === true
      ) {
        return organizationScope;
      }
      if (
        principal.kind === "anonymous"
        && definition.anonymousAccess.allowed
      ) {
        throw denial();
      }

      if (principal.kind !== "principal") {
        throw authenticatedPrincipalRequired();
      }
      if (
        organizationScope === null
        || !organizationActive
      ) {
        throw denial();
      }
      if ((definition.operationId === "apiCredential.create"
        || definition.operationId === "applicationPassword.create")
        && request.context.authenticationMethod !== "interactive") {
        throw denial();
      }

      const persisted = await state.findMembership(
        organizationScope,
        principal.principalId,
      );
      if (persisted === null) {
        throw denial();
      }
      const membership = createOrganizationMembership(persisted);
      if (
        membership.organizationId !== organizationScope.organizationId
        || membership.principalId !== principal.principalId
        || membership.state !== "ACTIVE"
      ) {
        throw denial();
      }
      const currentPermissions = new Set(membership.permissionIds);
      for (const alternative of definition.authorization.alternatives) {
        if (
          alternative.authority.kind !== "SYSTEM"
          && hasPermissions(alternative.permissionIds, request.permissions)
          && hasPermissions(alternative.permissionIds, currentPermissions)
          && await organizationAlternativeMatches(
            state,
            organizationScope,
            principal.principalId,
            membership,
            definition.operationId,
            alternative,
            target,
          )
        ) {
          return organizationScope;
        }
      }
      throw denial();
    },
  });
}
