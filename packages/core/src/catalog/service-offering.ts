import { snapshotPlainRecord } from "../internal/plain-data.js";
import { rejectSensitiveJsonKeys } from "../internal/sensitive-json.js";
import {
  createInheritedValue,
  type JsonCompatibleValue,
} from "../policy/inherited-value.js";
import {
  createCatalogOwnership,
  type CatalogOwnership,
} from "./resource.js";

export type InventoryMode = "ON_DEMAND" | "FIXED_OCCURRENCE";
export type ServiceOfferingState = "ACTIVE" | "INACTIVE";
export type ServiceOfferingVisibility =
  | "PUBLIC"
  | "ORGANIZATION"
  | "INVITE_ONLY";

export interface ServiceOffering {
  readonly serviceOfferingId: string;
  readonly organizationId: string;
  readonly serviceId: string;
  readonly scopeNodeId: string;
  readonly displayName: string;
  readonly inventoryMode: InventoryMode;
  readonly ownership: CatalogOwnership;
  readonly visibility: ServiceOfferingVisibility;
  readonly priceDefinition: JsonCompatibleValue;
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
    visibility,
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
  if (
    visibility !== "PUBLIC"
    && visibility !== "ORGANIZATION"
    && visibility !== "INVITE_ONLY"
  ) {
    throw new TypeError(
      "visibility must be PUBLIC, ORGANIZATION, or INVITE_ONLY.",
    );
  }
  const ownership = createCatalogOwnership(
    snapshot.ownership as CatalogOwnership,
  );
  const priceValue = createInheritedValue({
    state: "VALUE",
    value: snapshot.priceDefinition as JsonCompatibleValue,
  });
  if (priceValue.state !== "VALUE") {
    throw new TypeError("priceDefinition must be explicit JSON data.");
  }
  const priceDefinition = priceValue.value;
  rejectSensitiveJsonKeys(priceDefinition, "priceDefinition");

  return Object.freeze({
    serviceOfferingId,
    organizationId,
    serviceId,
    scopeNodeId,
    displayName,
    inventoryMode,
    ownership,
    visibility,
    priceDefinition,
    state,
  });
}
