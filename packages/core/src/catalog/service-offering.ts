import { snapshotPlainRecord } from "../internal/plain-data.js";

export type InventoryMode = "ON_DEMAND" | "FIXED_OCCURRENCE";
export type ServiceOfferingState = "ACTIVE" | "INACTIVE";

export interface ServiceOffering {
  readonly serviceOfferingId: string;
  readonly organizationId: string;
  readonly serviceId: string;
  readonly scopeNodeId: string;
  readonly displayName: string;
  readonly inventoryMode: InventoryMode;
  readonly state: ServiceOfferingState;
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
}

export function createServiceOffering(input: ServiceOffering): ServiceOffering {
  const snapshot = snapshotPlainRecord(input, "ServiceOffering");
  const {
    serviceOfferingId,
    organizationId,
    serviceId,
    scopeNodeId,
    displayName,
    inventoryMode,
    state,
  } = snapshot;
  requireText(serviceOfferingId, "serviceOfferingId");
  requireText(organizationId, "organizationId");
  requireText(serviceId, "serviceId");
  requireText(scopeNodeId, "scopeNodeId");
  requireText(displayName, "displayName");
  if (inventoryMode !== "ON_DEMAND" && inventoryMode !== "FIXED_OCCURRENCE") {
    throw new TypeError("inventoryMode must be ON_DEMAND or FIXED_OCCURRENCE.");
  }
  if (state !== "ACTIVE" && state !== "INACTIVE") {
    throw new TypeError("state must be ACTIVE or INACTIVE.");
  }

  return Object.freeze({
    serviceOfferingId,
    organizationId,
    serviceId,
    scopeNodeId,
    displayName,
    inventoryMode,
    state,
  });
}
