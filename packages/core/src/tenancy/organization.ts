import { snapshotPlainRecord } from "../internal/plain-data.js";

export type OrganizationState = "ACTIVE" | "INACTIVE";

export interface Organization {
  readonly organizationId: string;
  readonly displayName: string;
  readonly state: OrganizationState;
}

export interface PrincipalSystemRoleAssignment {
  readonly principalId: string;
  readonly role: "SYSTEM_ADMIN";
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
}

function requireOrganizationState(value: unknown): asserts value is OrganizationState {
  if (value !== "ACTIVE" && value !== "INACTIVE") {
    throw new TypeError("state must be ACTIVE or INACTIVE.");
  }
}

export function createOrganization(input: Organization): Organization {
  const snapshot = snapshotPlainRecord(input, "Organization");
  const { organizationId, displayName, state } = snapshot;
  requireText(organizationId, "organizationId");
  requireText(displayName, "displayName");
  requireOrganizationState(state);

  return Object.freeze({
    organizationId,
    displayName,
    state,
  });
}

export function createPrincipalSystemRoleAssignment(
  input: PrincipalSystemRoleAssignment,
): PrincipalSystemRoleAssignment {
  const snapshot = snapshotPlainRecord(input, "PrincipalSystemRoleAssignment");
  const { principalId, role } = snapshot;
  requireText(principalId, "principalId");
  if (role !== "SYSTEM_ADMIN") {
    throw new TypeError("role must be SYSTEM_ADMIN.");
  }

  return Object.freeze({ principalId, role });
}
