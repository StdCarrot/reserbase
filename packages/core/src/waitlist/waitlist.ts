import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import {
  requireTimeZone,
  requireUtcInstant,
  type TimeZone,
  type UtcInstant,
} from "../scheduling/local-date-time.js";
import { requireIdentifier } from "../tenancy/write-input.js";

export type WaitlistPromotionPolicy =
  | "FIFO_HOLD"
  | "AUTO_CONFIRM"
  | "MANUAL";

export type WaitlistEntryState =
  | "WAITING"
  | "OFFERED"
  | "PROMOTED"
  | "REMOVED"
  | "EXPIRED";

export type WaitlistEligibility =
  | Readonly<{ status: "ELIGIBLE" }>
  | Readonly<{ status: "INELIGIBLE"; reason: string }>;

export interface WaitlistResourcePreference {
  readonly targetKind: "RESOURCE" | "RESOURCE_POOL";
  readonly targetId: string;
}

interface WaitlistTargetBase {
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
}

export interface FixedOccurrenceWaitlistTarget extends WaitlistTargetBase {
  readonly kind: "FIXED_OCCURRENCE";
  readonly occurrenceId: string;
  readonly bookingSeriesId: string | null;
  readonly recurrenceId: string | null;
  readonly capacityState: "FINITE";
}

export interface OnDemandWaitlistTarget extends WaitlistTargetBase {
  readonly kind: "ON_DEMAND";
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly timeZone: TimeZone;
  readonly resourcePreferences: readonly WaitlistResourcePreference[];
}

export type WaitlistTarget =
  | FixedOccurrenceWaitlistTarget
  | OnDemandWaitlistTarget;

export interface WaitlistPromotionClaim {
  readonly claimId: string;
  readonly claimedAt: UtcInstant;
}

export interface WaitlistEntry {
  readonly organizationId: string;
  readonly waitlistEntryId: string;
  readonly createdByPrincipalId: string;
  readonly target: WaitlistTarget;
  readonly quantity: number;
  readonly promotionPolicy: WaitlistPromotionPolicy;
  readonly state: WaitlistEntryState;
  readonly eligibility: WaitlistEligibility;
  readonly offerExpiresAt: UtcInstant | null;
  readonly promotionClaim: WaitlistPromotionClaim | null;
  readonly createdAt: UtcInstant;
  readonly updatedAt: UtcInstant;
}

export interface WaitlistInventoryReservationRequest {
  readonly waitlistEntryId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly quantity: number;
  readonly target: WaitlistTarget;
}

export interface WaitlistPromotionClaimResult {
  readonly entry: WaitlistEntry;
  readonly reservationRequest: WaitlistInventoryReservationRequest;
}

export interface WaitlistLeaveInput {
  readonly removedAt: UtcInstant;
}

export interface WaitlistPromotionCompletionInput {
  readonly completedAt: UtcInstant;
  readonly offerExpiresAt: UtcInstant | null;
}

export interface WaitlistOfferExpirationInput {
  readonly expiredAt: UtcInstant;
}

const createdTargets = new WeakSet<object>();
const createdEntries = new WeakSet<object>();

function requireBoundedText(
  value: unknown,
  label: string,
  maximumLength: number,
) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximumLength
  ) {
    throw new TypeError(
      `${label} must contain 1 through ${maximumLength} characters.`,
    );
  }
  return value;
}

function requirePositiveSafeInteger(value: unknown, label: string) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value as number;
}

function nullableIdentifier(value: unknown) {
  return value === null ? null : requireIdentifier(value);
}

function createResourcePreferences(value: unknown) {
  const inputs = snapshotPlainArray(
    value,
    "Waitlist resource preferences",
    64,
  );
  const preferences = inputs.map((input) => {
    const snapshot = snapshotPlainRecord(
      input,
      "Waitlist resource preference",
    );
    if (
      snapshot.targetKind !== "RESOURCE"
      && snapshot.targetKind !== "RESOURCE_POOL"
    ) {
      throw new TypeError("Waitlist resource preference kind is invalid.");
    }
    return Object.freeze<WaitlistResourcePreference>({
      targetKind: snapshot.targetKind,
      targetId: requireIdentifier(snapshot.targetId),
    });
  });
  return Object.freeze(preferences);
}

export function createFixedOccurrenceWaitlistTarget(
  value: FixedOccurrenceWaitlistTarget & Readonly<{
    capacityState: "FINITE" | "UNLIMITED";
  }>,
): FixedOccurrenceWaitlistTarget {
  const snapshot = snapshotPlainRecord(
    value,
    "Fixed-occurrence waitlist target",
  );
  if (snapshot.kind !== "FIXED_OCCURRENCE") {
    throw new TypeError("Fixed-occurrence waitlist target kind is invalid.");
  }
  if (snapshot.capacityState === "UNLIMITED") {
    throw new TypeError(
      "Unlimited occurrences cannot use a capacity waitlist.",
    );
  }
  if (snapshot.capacityState !== "FINITE") {
    throw new TypeError("Fixed-occurrence capacity state is invalid.");
  }
  const bookingSeriesId = nullableIdentifier(snapshot.bookingSeriesId);
  const recurrenceId = snapshot.recurrenceId === null
    ? null
    : requireBoundedText(snapshot.recurrenceId, "Recurrence identifier", 255);
  if ((bookingSeriesId === null) !== (recurrenceId === null)) {
    throw new TypeError(
      "Series waitlist targets require both series and recurrence identifiers.",
    );
  }
  const target = Object.freeze<FixedOccurrenceWaitlistTarget>({
    kind: "FIXED_OCCURRENCE",
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    scopeNodeId: requireIdentifier(snapshot.scopeNodeId),
    occurrenceId: requireIdentifier(snapshot.occurrenceId),
    bookingSeriesId,
    recurrenceId,
    capacityState: "FINITE",
  });
  createdTargets.add(target);
  return target;
}

export function createOnDemandWaitlistTarget(
  value: OnDemandWaitlistTarget,
): OnDemandWaitlistTarget {
  const snapshot = snapshotPlainRecord(value, "On-demand waitlist target");
  if (snapshot.kind !== "ON_DEMAND") {
    throw new TypeError("On-demand waitlist target kind is invalid.");
  }
  const startInstant = requireUtcInstant(snapshot.startInstant);
  const endInstant = requireUtcInstant(snapshot.endInstant);
  if (startInstant >= endInstant) {
    throw new TypeError("On-demand waitlist range must be ordered.");
  }
  const target = Object.freeze<OnDemandWaitlistTarget>({
    kind: "ON_DEMAND",
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    scopeNodeId: requireIdentifier(snapshot.scopeNodeId),
    startInstant,
    endInstant,
    timeZone: requireTimeZone(snapshot.timeZone),
    resourcePreferences: createResourcePreferences(
      snapshot.resourcePreferences,
    ),
  });
  createdTargets.add(target);
  return target;
}

export function requireCreatedWaitlistTarget(
  value: WaitlistTarget,
): WaitlistTarget {
  if (
    typeof value !== "object"
    || value === null
    || !createdTargets.has(value)
  ) {
    throw new TypeError("Waitlist target must be created by its factory.");
  }
  return value;
}

function createEligibility(value: unknown): WaitlistEligibility {
  const snapshot = snapshotPlainRecord(value, "Waitlist eligibility");
  if (snapshot.status === "ELIGIBLE") {
    if (snapshot.reason !== undefined) {
      throw new TypeError("Eligible waitlist entries cannot have a reason.");
    }
    return Object.freeze({ status: "ELIGIBLE" });
  }
  if (snapshot.status === "INELIGIBLE") {
    return Object.freeze({
      status: "INELIGIBLE",
      reason: requireBoundedText(
        snapshot.reason,
        "Waitlist eligibility reason",
        255,
      ),
    });
  }
  throw new TypeError("Waitlist eligibility status is invalid.");
}

function createPromotionClaim(value: unknown): WaitlistPromotionClaim | null {
  if (value === null) {
    return null;
  }
  const snapshot = snapshotPlainRecord(value, "Waitlist promotion claim");
  return Object.freeze({
    claimId: requireIdentifier(snapshot.claimId),
    claimedAt: requireUtcInstant(snapshot.claimedAt),
  });
}

export function createWaitlistEntry(value: WaitlistEntry): WaitlistEntry {
  const snapshot = snapshotPlainRecord(value, "Waitlist entry");
  const target = requireCreatedWaitlistTarget(snapshot.target as WaitlistTarget);
  if (
    snapshot.promotionPolicy !== "FIFO_HOLD"
    && snapshot.promotionPolicy !== "AUTO_CONFIRM"
    && snapshot.promotionPolicy !== "MANUAL"
  ) {
    throw new TypeError("Waitlist promotion policy is invalid.");
  }
  if (
    snapshot.state !== "WAITING"
    && snapshot.state !== "OFFERED"
    && snapshot.state !== "PROMOTED"
    && snapshot.state !== "REMOVED"
    && snapshot.state !== "EXPIRED"
  ) {
    throw new TypeError("Waitlist entry state is invalid.");
  }
  const offerExpiresAt = snapshot.offerExpiresAt === null
    ? null
    : requireUtcInstant(snapshot.offerExpiresAt);
  if ((snapshot.state === "OFFERED") !== (offerExpiresAt !== null)) {
    throw new TypeError("Only offered waitlist entries have offer expiration.");
  }
  const createdAt = requireUtcInstant(snapshot.createdAt);
  const updatedAt = requireUtcInstant(snapshot.updatedAt);
  if (updatedAt < createdAt) {
    throw new TypeError("Waitlist entry timestamps must be ordered.");
  }
  if (offerExpiresAt !== null && offerExpiresAt <= updatedAt) {
    throw new TypeError("Waitlist offer expiration must be in the future.");
  }
  const entry = Object.freeze<WaitlistEntry>({
    organizationId: requireIdentifier(snapshot.organizationId),
    waitlistEntryId: requireIdentifier(snapshot.waitlistEntryId),
    createdByPrincipalId: requireIdentifier(snapshot.createdByPrincipalId),
    target,
    quantity: requirePositiveSafeInteger(snapshot.quantity, "Waitlist quantity"),
    promotionPolicy: snapshot.promotionPolicy,
    state: snapshot.state,
    eligibility: createEligibility(snapshot.eligibility),
    offerExpiresAt,
    promotionClaim: createPromotionClaim(snapshot.promotionClaim),
    createdAt,
    updatedAt,
  });
  createdEntries.add(entry);
  return entry;
}

export function requireCreatedWaitlistEntry(value: WaitlistEntry): WaitlistEntry {
  if (
    typeof value !== "object"
    || value === null
    || !createdEntries.has(value)
  ) {
    throw new TypeError(
      "Waitlist entry must be created by createWaitlistEntry.",
    );
  }
  return value;
}

export function claimWaitlistPromotion(
  suppliedEntry: WaitlistEntry,
  suppliedInput: WaitlistPromotionClaim,
): WaitlistPromotionClaimResult {
  const entry = requireCreatedWaitlistEntry(suppliedEntry);
  const claim = createPromotionClaim(suppliedInput) as WaitlistPromotionClaim;
  if (entry.promotionClaim !== null) {
    throw new TypeError("Waitlist entry already has a promotion claim.");
  }
  if (entry.state !== "WAITING" || entry.eligibility.status !== "ELIGIBLE") {
    throw new TypeError("Only eligible waiting entries can be claimed.");
  }
  if (claim.claimedAt < entry.updatedAt) {
    throw new TypeError("Waitlist promotion claim predates the entry.");
  }
  const claimedEntry = createWaitlistEntry({
    ...entry,
    promotionClaim: claim,
    updatedAt: claim.claimedAt,
  });
  const reservationRequest = Object.freeze<WaitlistInventoryReservationRequest>({
    waitlistEntryId: entry.waitlistEntryId,
    serviceOfferingId: entry.target.serviceOfferingId,
    scopeNodeId: entry.target.scopeNodeId,
    quantity: entry.quantity,
    target: entry.target,
  });
  return Object.freeze({ entry: claimedEntry, reservationRequest });
}

export function leaveWaitlistEntry(
  suppliedEntry: WaitlistEntry,
  suppliedInput: WaitlistLeaveInput,
): WaitlistEntry {
  const entry = requireCreatedWaitlistEntry(suppliedEntry);
  const input = snapshotPlainRecord(suppliedInput, "Waitlist leave input");
  if (
    Object.keys(input).length !== 1
    || !Object.hasOwn(input, "removedAt")
  ) {
    throw new TypeError("Waitlist leave input has invalid fields.");
  }
  if (entry.state !== "WAITING" && entry.state !== "OFFERED") {
    throw new TypeError(
      "Only waiting or offered waitlist entries can be removed.",
    );
  }
  const removedAt = requireUtcInstant(input.removedAt);
  if (removedAt < entry.updatedAt) {
    throw new TypeError("Waitlist removal predates the entry.");
  }
  return createWaitlistEntry({
    ...entry,
    state: "REMOVED",
    offerExpiresAt: null,
    updatedAt: removedAt,
  });
}

export function completeWaitlistPromotion(
  suppliedEntry: WaitlistEntry,
  suppliedInput: WaitlistPromotionCompletionInput,
): WaitlistEntry {
  const entry = requireCreatedWaitlistEntry(suppliedEntry);
  const input = snapshotPlainRecord(
    suppliedInput,
    "Waitlist promotion completion input",
  );
  if (
    Object.keys(input).length !== 2
    || !Object.hasOwn(input, "completedAt")
    || !Object.hasOwn(input, "offerExpiresAt")
  ) {
    throw new TypeError("Waitlist promotion completion input has invalid fields.");
  }
  if (
    entry.state !== "WAITING"
    || entry.promotionClaim === null
    || entry.eligibility.status !== "ELIGIBLE"
  ) {
    throw new TypeError("Only claimed eligible entries can complete promotion.");
  }
  const completedAt = requireUtcInstant(input.completedAt);
  if (completedAt < entry.updatedAt) {
    throw new TypeError("Waitlist promotion completion predates the claim.");
  }
  const offerExpiresAt = input.offerExpiresAt === null
    ? null
    : requireUtcInstant(input.offerExpiresAt);
  if (offerExpiresAt !== null && offerExpiresAt <= completedAt) {
    throw new TypeError("Waitlist promotion offer must expire in the future.");
  }
  return createWaitlistEntry({
    ...entry,
    state: offerExpiresAt === null ? "PROMOTED" : "OFFERED",
    offerExpiresAt,
    updatedAt: completedAt,
  });
}

export function expireWaitlistOffer(
  suppliedEntry: WaitlistEntry,
  suppliedInput: WaitlistOfferExpirationInput,
): WaitlistEntry {
  const entry = requireCreatedWaitlistEntry(suppliedEntry);
  const input = snapshotPlainRecord(
    suppliedInput,
    "Waitlist offer expiration input",
  );
  if (
    Object.keys(input).length !== 1
    || !Object.hasOwn(input, "expiredAt")
    || entry.state !== "OFFERED"
    || entry.offerExpiresAt === null
  ) {
    throw new TypeError("Only an offered waitlist entry can expire.");
  }
  const expiredAt = requireUtcInstant(input.expiredAt);
  if (expiredAt < entry.offerExpiresAt) {
    throw new TypeError("Waitlist offer expiration predates the offer deadline.");
  }
  return createWaitlistEntry({
    ...entry,
    state: "EXPIRED",
    offerExpiresAt: null,
    updatedAt: expiredAt,
  });
}
