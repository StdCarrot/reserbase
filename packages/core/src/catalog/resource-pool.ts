import { snapshotPlainRecord } from "../internal/plain-data.js";

export type ResourcePoolState = "ACTIVE" | "INACTIVE";

export interface ResourcePool {
  readonly resourcePoolId: string;
  readonly organizationId: string;
  readonly displayName: string;
  readonly state: ResourcePoolState;
}

export interface ResourcePoolMembership {
  readonly resourcePoolId: string;
  readonly resourceId: string;
  readonly organizationId: string;
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
}

export function createResourcePool(input: ResourcePool): ResourcePool {
  const snapshot = snapshotPlainRecord(input, "ResourcePool");
  const { resourcePoolId, organizationId, displayName, state } = snapshot;
  requireText(resourcePoolId, "resourcePoolId");
  requireText(organizationId, "organizationId");
  requireText(displayName, "displayName");
  if (state !== "ACTIVE" && state !== "INACTIVE") {
    throw new TypeError("state must be ACTIVE or INACTIVE.");
  }

  return Object.freeze({
    resourcePoolId,
    organizationId,
    displayName,
    state,
  });
}

export function createResourcePoolMembership(
  input: ResourcePoolMembership,
): ResourcePoolMembership {
  const snapshot = snapshotPlainRecord(input, "ResourcePoolMembership");
  const { resourcePoolId, resourceId, organizationId } = snapshot;
  requireText(resourcePoolId, "resourcePoolId");
  requireText(resourceId, "resourceId");
  requireText(organizationId, "organizationId");

  return Object.freeze({
    resourcePoolId,
    resourceId,
    organizationId,
  });
}
