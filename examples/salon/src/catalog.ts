export const organizationId = "organization-a";
export const salonScopeId = "salon";
export const eligibleStylistId = "stylist-eligible";
export const ineligibleStylistId = "stylist-ineligible";
export const poolId = "stylist-pool";
export const modes = ["selected", "automatic", "deferred", "manual", "payment", "hold"] as const;
export type SalonMode = typeof modes[number];

export function offeringId(mode: SalonMode) {
  return `salon-${mode}`;
}

export function requirementId(mode: SalonMode) {
  return `${mode}-stylist`;
}

export function salonDate() {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + 14);
  return date.toISOString().slice(0, 10);
}
