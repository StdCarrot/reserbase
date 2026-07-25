import { snapshotPlainRecord } from "../internal/plain-data.js";

export type ResourceState = "ACTIVE" | "INACTIVE";

export type ResourceCapacity =
  | { readonly state: "VALUE"; readonly value: number }
  | { readonly state: "UNLIMITED" };

export interface Resource {
  readonly resourceId: string;
  readonly organizationId: string;
  readonly primaryScopeNodeId: string;
  readonly displayName: string;
  readonly capacity: ResourceCapacity;
  readonly state: ResourceState;
}

export interface ResourceScopeAssignment {
  readonly resourceId: string;
  readonly organizationId: string;
  readonly scopeNodeId: string;
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
}

export function createResourceCapacity(input: ResourceCapacity): ResourceCapacity {
  const snapshot = snapshotPlainRecord(input, "ResourceCapacity");
  const { state, value } = snapshot;
  if (state === "UNLIMITED") {
    return Object.freeze({ state: "UNLIMITED" });
  }
  if (
    state !== "VALUE"
    || !Number.isSafeInteger(value)
    || (value as number) <= 0
  ) {
    throw new TypeError("Finite resource capacity must be a positive integer.");
  }
  return Object.freeze({ state: "VALUE", value: value as number });
}

export function createResource(input: Resource): Resource {
  const snapshot = snapshotPlainRecord(input, "Resource");
  const {
    resourceId,
    organizationId,
    primaryScopeNodeId,
    displayName,
    state,
  } = snapshot;
  requireText(resourceId, "resourceId");
  requireText(organizationId, "organizationId");
  requireText(primaryScopeNodeId, "primaryScopeNodeId");
  requireText(displayName, "displayName");
  if (state !== "ACTIVE" && state !== "INACTIVE") {
    throw new TypeError("state must be ACTIVE or INACTIVE.");
  }
  const capacity = createResourceCapacity(snapshot.capacity as ResourceCapacity);

  return Object.freeze({
    resourceId,
    organizationId,
    primaryScopeNodeId,
    displayName,
    capacity,
    state,
  });
}

export function createResourceScopeAssignment(
  input: ResourceScopeAssignment,
): ResourceScopeAssignment {
  const snapshot = snapshotPlainRecord(input, "ResourceScopeAssignment");
  const { resourceId, organizationId, scopeNodeId } = snapshot;
  requireText(resourceId, "resourceId");
  requireText(organizationId, "organizationId");
  requireText(scopeNodeId, "scopeNodeId");

  return Object.freeze({
    resourceId,
    organizationId,
    scopeNodeId,
  });
}
