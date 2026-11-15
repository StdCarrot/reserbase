import type { AutoServiceKind } from "./extension.js";

export const vehicleOfferings = {
  "vehicle-generic": "GENERIC_INSPECTION",
  "vehicle-category": "CATEGORY_SERVICE",
  "vehicle-manufacturer": "MANUFACTURER_SERVICE",
  "vehicle-approved": "GENERIC_INSPECTION",
  "vehicle-paid": "GENERIC_INSPECTION",
  "vehicle-alternate": "GENERIC_INSPECTION",
} as const satisfies Record<string, AutoServiceKind>;

export const vehicleCatalog = {
  organizationId: "vehicle-service",
  otherOrganizationId: "other-vehicle-service",
  scopeNodeId: "service-center",
  offeringId: "vehicle-generic",
  bayIds: ["bay-a", "bay-b"],
  technicianIds: ["technician-a", "technician-b", "technician-c"],
} as const;

export function vehicleWindow(databaseTime: Date, index = 0) {
  const date = new Date(databaseTime);
  date.setUTCDate(date.getUTCDate() + 14 + index);
  const day = date.toISOString().slice(0, 10);
  return {
    kind: "ON_DEMAND" as const,
    startInstant: `${day}T10:00:00.000Z`,
    endInstant: `${day}T11:00:00.000Z`,
    timeZone: "UTC",
  };
}

export function vehicleSelection(
  offeringId: string,
  kind: "bay" | "technician",
  targetId: string,
) {
  return { requirementId: `${offeringId}-${kind}`, targetKind: "RESOURCE" as const, targetId };
}
