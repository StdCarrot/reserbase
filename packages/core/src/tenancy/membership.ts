import { snapshotPlainArray, snapshotPlainRecord } from "../internal/plain-data.js";

export type OrganizationRole = "ORG_ADMIN" | "MANAGER" | "EMPLOYEE" | "CUSTOMER";
export type OrganizationMembershipState = "ACTIVE" | "INACTIVE";

export interface OrganizationMembership {
  readonly membershipId: string;
  readonly organizationId: string;
  readonly principalId: string;
  readonly roles: readonly OrganizationRole[];
  readonly assignedScopeNodeIds: readonly string[];
  readonly state: OrganizationMembershipState;
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
}

function copyDenseArray<T>(
  value: unknown,
  field: string,
  validate: (entry: unknown) => asserts entry is T,
): readonly T[] {
  const snapshot = snapshotPlainArray(value, field);
  const copy: T[] = [];
  for (const entry of snapshot) {
    validate(entry);
    copy.push(entry);
  }
  return Object.freeze(copy);
}

function requireOrganizationRole(value: unknown): asserts value is OrganizationRole {
  if (
    value !== "ORG_ADMIN"
    && value !== "MANAGER"
    && value !== "EMPLOYEE"
    && value !== "CUSTOMER"
  ) {
    throw new TypeError("roles contains an invalid organization role.");
  }
}

function requireIdentifier(value: unknown): asserts value is string {
  requireText(value, "assignedScopeNodeIds");
}

function rejectDuplicates(values: readonly string[], field: string): void {
  if (new Set(values).size !== values.length) {
    throw new TypeError(`${field} must not contain duplicates.`);
  }
}

export function createOrganizationMembership(
  input: OrganizationMembership,
): OrganizationMembership {
  const snapshot = snapshotPlainRecord(input, "OrganizationMembership");
  const {
    membershipId,
    organizationId,
    principalId,
    state,
  } = snapshot;
  requireText(membershipId, "membershipId");
  requireText(organizationId, "organizationId");
  requireText(principalId, "principalId");
  if (state !== "ACTIVE" && state !== "INACTIVE") {
    throw new TypeError("state must be ACTIVE or INACTIVE.");
  }

  const roles = copyDenseArray(snapshot.roles, "roles", requireOrganizationRole);
  const assignedScopeNodeIds = copyDenseArray(
    snapshot.assignedScopeNodeIds,
    "assignedScopeNodeIds",
    requireIdentifier,
  );
  rejectDuplicates(roles, "roles");
  rejectDuplicates(assignedScopeNodeIds, "assignedScopeNodeIds");
  if (
    roles.includes("MANAGER")
    && !roles.includes("ORG_ADMIN")
    && assignedScopeNodeIds.length === 0
  ) {
    throw new TypeError("A manager membership requires an assigned scope.");
  }

  return Object.freeze({
    membershipId,
    organizationId,
    principalId,
    roles,
    assignedScopeNodeIds,
    state,
  });
}
