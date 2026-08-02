import { StableError } from "../errors.js";
import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import {
  createInheritedValue,
  type JsonCompatibleValue,
} from "../policy/inherited-value.js";
import {
  addLocalDays,
  localDateTimeForInstant,
  requireTimeZone,
  requireUtcInstant,
  type TimeZone,
  type UtcInstant,
} from "../scheduling/local-date-time.js";
import { requireIdentifier } from "../tenancy/write-input.js";

export const bookingStatuses = Object.freeze([
  "HOLD",
  "PENDING",
  "CONFIRMED",
  "REJECTED",
  "CANCELLED",
  "EXPIRED",
  "COMPLETED",
  "NO_SHOW",
] as const);

export type BookingStatus = typeof bookingStatuses[number];
export type CapacityBearingBookingStatus = "HOLD" | "PENDING" | "CONFIRMED";
export type InventoryTargetKind = "RESOURCE" | "RESOURCE_POOL";

export const maximumInventoryGuardDatesPerAllocation = 366;
export const maximumInventoryGuardKeysPerRequest = 4_096;

export interface InventoryAllocationInput {
  readonly bookingAllocationId: string;
  readonly resourceRequirementId: string | null;
  readonly targetKind: InventoryTargetKind;
  readonly targetId: string;
  readonly quantity: number;
  readonly allocationStartInstant: UtcInstant;
  readonly allocationEndInstant: UtcInstant;
  readonly timeZone: TimeZone;
}

export type BookingInventoryAction =
  | Readonly<{
      kind: "RESERVE" | "RETAIN" | "RELEASE";
      allocations: readonly InventoryAllocationInput[];
    }>
  | Readonly<{
      kind: "REPLACE";
      previousAllocations: readonly InventoryAllocationInput[];
      replacementAllocations: readonly InventoryAllocationInput[];
    }>;

export interface OnDemandReservationInput {
  readonly bookingId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly startInstant: UtcInstant;
  readonly endInstant: UtcInstant;
  readonly timeZone: TimeZone;
  readonly partySize: number;
  readonly participantIds: readonly string[];
  readonly status: CapacityBearingBookingStatus;
  readonly policySnapshot: JsonCompatibleValue;
  readonly priceSnapshot: JsonCompatibleValue;
  readonly unmetRequirements: readonly string[];
  readonly holdExpiresInstant: UtcInstant | null;
  readonly externalIdentifiers: JsonCompatibleValue;
  readonly metadata: JsonCompatibleValue;
  readonly allocations: readonly InventoryAllocationInput[];
}

export interface ReservedOnDemandBooking {
  readonly bookingId: string;
  readonly status: CapacityBearingBookingStatus;
  readonly allocationIds: readonly string[];
}

export interface InventoryGuardKey {
  readonly organizationId: string;
  readonly targetKind: InventoryTargetKind;
  readonly targetId: string;
  readonly localDate: string;
}

const createdInventoryAllocations = new WeakSet<object>();
const createdInventoryAllocationLists = new WeakSet<object>();

function requirePositiveSafeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value as number;
}

function requireTargetKind(value: unknown): InventoryTargetKind {
  if (value !== "RESOURCE" && value !== "RESOURCE_POOL") {
    throw new TypeError(
      "Inventory target kind must be RESOURCE or RESOURCE_POOL.",
    );
  }
  return value;
}

function cloneJson(value: unknown): JsonCompatibleValue {
  const cloned = createInheritedValue({
    state: "VALUE",
    value: value as JsonCompatibleValue,
  });
  if (cloned.state !== "VALUE") {
    throw new TypeError("JSON snapshot could not be created.");
  }
  return cloned.value;
}

function distinctIdentifiers(value: unknown, label: string): readonly string[] {
  const snapshot = snapshotPlainArray(value, label, 64);
  const identifiers = snapshot.map(requireIdentifier);
  if (new Set(identifiers).size !== identifiers.length) {
    throw new TypeError(`${label} must not contain duplicate identifiers.`);
  }
  return Object.freeze(identifiers);
}

function createAllocation(value: unknown): InventoryAllocationInput {
  const snapshot = snapshotPlainRecord(value, "Inventory allocation");
  const allocationStartInstant = requireUtcInstant(
    snapshot.allocationStartInstant,
  );
  const allocationEndInstant = requireUtcInstant(snapshot.allocationEndInstant);
  if (
    new Date(allocationStartInstant).getTime()
      >= new Date(allocationEndInstant).getTime()
  ) {
    throw new TypeError("Inventory allocation range must be ordered.");
  }
  const resourceRequirementId = snapshot.resourceRequirementId === null
    ? null
    : requireIdentifier(snapshot.resourceRequirementId);
  const allocation = Object.freeze({
    bookingAllocationId: requireIdentifier(snapshot.bookingAllocationId),
    resourceRequirementId,
    targetKind: requireTargetKind(snapshot.targetKind),
    targetId: requireIdentifier(snapshot.targetId),
    quantity: requirePositiveSafeInteger(
      snapshot.quantity,
      "Inventory allocation quantity",
    ),
    allocationStartInstant,
    allocationEndInstant,
    timeZone: requireTimeZone(snapshot.timeZone),
  });
  createdInventoryAllocations.add(allocation);
  return allocation;
}

export function createInventoryAllocationInputs(
  value: readonly InventoryAllocationInput[],
): readonly InventoryAllocationInput[] {
  const allocationInputs = snapshotPlainArray(
    value,
    "Inventory allocations",
    64,
  );
  const allocations = Object.freeze(allocationInputs.map(createAllocation));
  createdInventoryAllocationLists.add(allocations);
  const allocationIds = allocations.map(({ bookingAllocationId }) => (
    bookingAllocationId
  ));
  if (new Set(allocationIds).size !== allocationIds.length) {
    throw new TypeError("Inventory allocation identifiers must be distinct.");
  }
  return allocations;
}

export function createOnDemandReservationInput(
  value: OnDemandReservationInput,
): OnDemandReservationInput {
  const snapshot = snapshotPlainRecord(value, "On-demand reservation input");
  const startInstant = requireUtcInstant(snapshot.startInstant);
  const endInstant = requireUtcInstant(snapshot.endInstant);
  if (new Date(startInstant).getTime() >= new Date(endInstant).getTime()) {
    throw new TypeError("Booking range must be ordered.");
  }
  const status = snapshot.status;
  if (status !== "HOLD" && status !== "PENDING" && status !== "CONFIRMED") {
    throw new TypeError("New booking status must reserve capacity.");
  }
  const holdExpiresInstant = snapshot.holdExpiresInstant === null
    ? null
    : requireUtcInstant(snapshot.holdExpiresInstant);
  if (
    (status === "HOLD" && holdExpiresInstant === null)
    || (status !== "HOLD" && holdExpiresInstant !== null)
  ) {
    throw new TypeError(
      "Only a HOLD booking must contain a hold expiration instant.",
    );
  }
  const allocations = createInventoryAllocationInputs(
    snapshot.allocations as readonly InventoryAllocationInput[],
  );

  return Object.freeze({
    bookingId: requireIdentifier(snapshot.bookingId),
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    scopeNodeId: requireIdentifier(snapshot.scopeNodeId),
    startInstant,
    endInstant,
    timeZone: requireTimeZone(snapshot.timeZone),
    partySize: requirePositiveSafeInteger(snapshot.partySize, "Party size"),
    participantIds: distinctIdentifiers(
      snapshot.participantIds,
      "Booking participant identifiers",
    ),
    status,
    policySnapshot: cloneJson(snapshot.policySnapshot),
    priceSnapshot: cloneJson(snapshot.priceSnapshot),
    unmetRequirements: distinctIdentifiers(
      snapshot.unmetRequirements,
      "Unmet requirements",
    ),
    holdExpiresInstant,
    externalIdentifiers: cloneJson(snapshot.externalIdentifiers),
    metadata: cloneJson(snapshot.metadata),
    allocations,
  });
}

export function inventoryCapacityConflict(): StableError {
  return new StableError(
    "INVENTORY_CAPACITY_CONFLICT",
    "Requested inventory capacity is unavailable.",
    { details: { retryable: false } },
  );
}

export function inventoryContention(cause: unknown): StableError {
  return new StableError(
    "INVENTORY_CONTENTION",
    "Inventory could not be reserved because database contention persisted.",
    { cause, details: { retryable: true } },
  );
}

export function bookingConsumesCapacity(
  status: BookingStatus,
  holdExpiresAt: Date | null,
  databaseTime: Date,
): boolean {
  if (status === "PENDING" || status === "CONFIRMED") {
    return true;
  }
  return status === "HOLD"
    && holdExpiresAt !== null
    && holdExpiresAt.getTime() > databaseTime.getTime();
}

export function createInventoryGuardKeys(
  organizationIdValue: string,
  allocations: readonly InventoryAllocationInput[],
): readonly InventoryGuardKey[] {
  if (
    typeof allocations !== "object"
    || allocations === null
    || !createdInventoryAllocationLists.has(allocations)
  ) {
    throw new TypeError(
      "Inventory allocations must be created by createOnDemandReservationInput.",
    );
  }
  const organizationId = requireIdentifier(organizationIdValue);
  const keys = new Map<string, InventoryGuardKey>();
  const localDateNumber = (localDate: string) => {
    const [year, month, day] = localDate.split("-").map(Number) as [
      number,
      number,
      number,
    ];
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(0, 0, 0, 0);
    return Math.floor(date.getTime() / 86_400_000);
  };
  for (const allocation of allocations) {
    if (!createdInventoryAllocations.has(allocation)) {
      throw new TypeError(
        "Inventory allocations must be created by createOnDemandReservationInput.",
      );
    }
    const startMilliseconds = new Date(allocation.allocationStartInstant).getTime();
    const endMilliseconds = new Date(allocation.allocationEndInstant).getTime();
    const firstLocalDate = localDateTimeForInstant({
      instant: allocation.allocationStartInstant,
      timeZone: allocation.timeZone,
    }).localDate;
    const finalTouchedInstant = requireUtcInstant(
      new Date(Math.max(startMilliseconds, endMilliseconds - 1)).toISOString(),
    );
    const lastLocalDate = localDateTimeForInstant({
      instant: finalTouchedInstant,
      timeZone: allocation.timeZone,
    }).localDate;
    const touchedLocalDates = localDateNumber(lastLocalDate)
      - localDateNumber(firstLocalDate)
      + 1;
    if (touchedLocalDates > maximumInventoryGuardDatesPerAllocation) {
      throw new TypeError(
        "Inventory allocation may touch at most 366 local dates.",
      );
    }
    let localDate = firstLocalDate;
    while (localDate <= lastLocalDate) {
      const key = Object.freeze({
        organizationId,
        targetKind: allocation.targetKind,
        targetId: allocation.targetId,
        localDate,
      });
      const serializedKey = `${organizationId}\u0000${allocation.targetKind}\u0000`
        + `${allocation.targetId}\u0000${localDate}`;
      if (!keys.has(serializedKey)) {
        if (keys.size === maximumInventoryGuardKeysPerRequest) {
          throw new TypeError(
            "Inventory request may create at most 4096 guard keys.",
          );
        }
        keys.set(serializedKey, key);
      }
      if (localDate === lastLocalDate) {
        break;
      }
      localDate = addLocalDays(localDate, 1);
    }
  }
  const compareText = (left: string, right: string) => (
    left < right ? -1 : left > right ? 1 : 0
  );
  return Object.freeze([...keys.values()].sort((left, right) => (
    compareText(left.organizationId, right.organizationId)
      || compareText(left.targetKind, right.targetKind)
      || compareText(left.targetId, right.targetId)
      || compareText(left.localDate, right.localDate)
  )));
}
