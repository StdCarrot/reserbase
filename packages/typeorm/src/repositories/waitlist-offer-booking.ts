import { createHash } from "node:crypto";

import { requireIdentifier, type Booking } from "@reserbase/core";

export function waitlistOfferBookingId(organizationId: string, waitlistEntryId: string) {
  const hash = createHash("sha256");
  for (const value of ["waitlist-promotion-booking", organizationId, waitlistEntryId]) {
    hash.update(`${value.length}:${value}`);
  }
  return hash.digest("hex");
}

export function waitlistEntryIdForBooking(booking: Booking) {
  const metadata = booking.metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return null;
  try {
    const waitlistEntryId = requireIdentifier((metadata as Readonly<Record<string, unknown>>).waitlistEntryId);
    return waitlistOfferBookingId(booking.organizationId, waitlistEntryId) === booking.bookingId ? waitlistEntryId : null;
  } catch {
    return null;
  }
}
