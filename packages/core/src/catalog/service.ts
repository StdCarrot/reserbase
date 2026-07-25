import { snapshotPlainRecord } from "../internal/plain-data.js";

export type ServiceState = "ACTIVE" | "INACTIVE";

export interface Service {
  readonly serviceId: string;
  readonly organizationId: string;
  readonly displayName: string;
  readonly state: ServiceState;
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
}

export function createService(input: Service): Service {
  const snapshot = snapshotPlainRecord(input, "Service");
  const { serviceId, organizationId, displayName, state } = snapshot;
  requireText(serviceId, "serviceId");
  requireText(organizationId, "organizationId");
  requireText(displayName, "displayName");
  if (state !== "ACTIVE" && state !== "INACTIVE") {
    throw new TypeError("state must be ACTIVE or INACTIVE.");
  }

  return Object.freeze({
    serviceId,
    organizationId,
    displayName,
    state,
  });
}
