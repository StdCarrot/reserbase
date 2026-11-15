import { StableError } from "../errors.js";
import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import { requireIdentifier } from "../tenancy/write-input.js";

export type AssignmentPolicy = "ASSIGN_AT_HOLD"
  | "ASSIGN_AT_APPROVAL"
  | "MANUAL_ASSIGNMENT";

export type ResourceRequirementTargetKind = "RESOURCE" | "RESOURCE_POOL";
export type ResourceCapacityUnitBasis = "PER_BOOKING" | "PER_PARTICIPANT";

export interface ResourceRequirement {
  readonly organizationId: string;
  readonly resourceRequirementId: string;
  readonly serviceOfferingId: string;
  readonly targetKind: ResourceRequirementTargetKind;
  readonly targetId: string;
  readonly resourceCount: number;
  readonly capacityUnitsPerResource: number;
  readonly capacityUnitBasis?: ResourceCapacityUnitBasis;
  readonly customerSelectionAllowed: boolean;
  readonly deferredPoolCapacity: number | null;
  readonly eligibleResourceIds: readonly string[];
}

export interface OfferingAssignmentPolicy {
  readonly organizationId: string;
  readonly serviceOfferingId: string;
  readonly assignmentPolicy: AssignmentPolicy;
}

export interface ResourceAllocationCandidate {
  readonly organizationId: string;
  readonly resourceId: string;
  readonly scopeNodeIds: readonly string[];
  readonly resourcePoolIds: readonly string[];
  readonly assignmentEligible: boolean;
  readonly unavailableResourceRequirementIds?: readonly string[];
  readonly unavailableBookingAllocationIds?: readonly string[];
  readonly capacityConstraints?: readonly ResourceCapacityConstraint[];
  readonly state: "ACTIVE" | "INACTIVE";
  readonly capacity:
    | Readonly<{ state: "VALUE"; value: number }>
    | Readonly<{ state: "UNLIMITED" }>;
}

export interface ResourceCapacityConstraint {
  readonly bookingAllocationIds: readonly string[];
  readonly availableUnits: number;
}

export interface ResourceAllocationRequest {
  readonly resourceRequirementId: string;
  readonly bookingAllocationIds: readonly string[];
  readonly selectedResourceIds: readonly string[];
}

export interface ResourceAllocationPlanningInput {
  readonly organizationId: string;
  readonly serviceOfferingId: string;
  readonly scopeNodeId: string;
  readonly assignmentPolicy: OfferingAssignmentPolicy;
  readonly requirements: readonly ResourceRequirement[];
  readonly candidates: readonly ResourceAllocationCandidate[];
  readonly requests: readonly ResourceAllocationRequest[];
}

export interface PlannedResourceAllocation {
  readonly bookingAllocationId: string;
  readonly resourceRequirementId: string;
  readonly targetKind: ResourceRequirementTargetKind;
  readonly targetId: string;
  readonly quantity: number;
}

export interface ResourceAllocationProposal {
  readonly allocations: readonly PlannedResourceAllocation[];
  readonly unmetRequirementIds: readonly string[];
  readonly confirmationAllowed: boolean;
}

export interface OfferingResourceRequirements {
  readonly assignmentPolicy: OfferingAssignmentPolicy;
  readonly requirements: readonly ResourceRequirement[];
}

const createdRequirements = new WeakSet<object>();
const createdPolicies = new WeakSet<object>();

function positiveInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value <= 0
  ) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value;
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${label} must be a boolean.`);
  }
  return value;
}

function nonnegativeInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < 0
  ) {
    throw new TypeError(`${label} must be a nonnegative safe integer.`);
  }
  return value;
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function distinctIdentifiers(
  value: unknown,
  label: string,
  maximumLength = 64,
): readonly string[] {
  const identifiers = snapshotPlainArray(value, label, maximumLength)
    .map(requireIdentifier);
  if (new Set(identifiers).size !== identifiers.length) {
    throw new TypeError(`${label} must not contain duplicate identifiers.`);
  }
  return Object.freeze(identifiers);
}

export function createResourceRequirement(
  value: ResourceRequirement,
): ResourceRequirement {
  const snapshot = snapshotPlainRecord(value, "Resource requirement");
  const targetKind = snapshot.targetKind;
  if (targetKind !== "RESOURCE" && targetKind !== "RESOURCE_POOL") {
    throw new TypeError(
      "Resource requirement target kind must be RESOURCE or RESOURCE_POOL.",
    );
  }
  const resourceCount = positiveInteger(
    snapshot.resourceCount,
    "Resource requirement count",
  );
  if (targetKind === "RESOURCE" && resourceCount !== 1) {
    throw new TypeError("An exact-resource requirement must require one resource.");
  }
  const deferredPoolCapacity = snapshot.deferredPoolCapacity;
  if (
    (targetKind === "RESOURCE" && deferredPoolCapacity !== null)
    || (
      targetKind === "RESOURCE_POOL"
      && (
        typeof deferredPoolCapacity !== "number"
        || !Number.isSafeInteger(deferredPoolCapacity)
        || deferredPoolCapacity <= 0
      )
    )
  ) {
    throw new TypeError(
      "Deferred pool capacity must be positive for a pool and null for a resource.",
    );
  }
  const eligibleResourceIds = distinctIdentifiers(
    snapshot.eligibleResourceIds,
    "Eligible resource identifiers",
  );
  const capacityUnitBasis = snapshot.capacityUnitBasis;
  if (
    capacityUnitBasis !== undefined
    && capacityUnitBasis !== "PER_BOOKING"
    && (capacityUnitBasis !== "PER_PARTICIPANT" || targetKind !== "RESOURCE")
  ) {
    throw new TypeError("Participant capacity units require an exact resource.");
  }
  if (targetKind === "RESOURCE" && eligibleResourceIds.length !== 0) {
    throw new TypeError(
      "An exact-resource requirement cannot list eligible resources.",
    );
  }
  if (
    targetKind === "RESOURCE_POOL"
    && eligibleResourceIds.length < resourceCount
  ) {
    throw new TypeError(
      "A pool requirement must list enough eligible resources.",
    );
  }
  const requirement = Object.freeze<ResourceRequirement>({
    organizationId: requireIdentifier(snapshot.organizationId),
    resourceRequirementId: requireIdentifier(snapshot.resourceRequirementId),
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    targetKind,
    targetId: requireIdentifier(snapshot.targetId),
    resourceCount,
    capacityUnitsPerResource: positiveInteger(
      snapshot.capacityUnitsPerResource,
      "Resource capacity units",
    ),
    ...(capacityUnitBasis === "PER_PARTICIPANT" ? { capacityUnitBasis } : {}),
    customerSelectionAllowed: booleanValue(
      snapshot.customerSelectionAllowed,
      "Customer selection allowance",
    ),
    deferredPoolCapacity: deferredPoolCapacity as number | null,
    eligibleResourceIds,
  });
  createdRequirements.add(requirement);
  return requirement;
}

export function requireCreatedResourceRequirement(
  value: ResourceRequirement,
): ResourceRequirement {
  if (
    typeof value !== "object"
    || value === null
    || !createdRequirements.has(value)
  ) {
    throw new TypeError(
      "Resource requirement must be created by createResourceRequirement.",
    );
  }
  return value;
}

export function createOfferingAssignmentPolicy(
  value: OfferingAssignmentPolicy,
): OfferingAssignmentPolicy {
  const snapshot = snapshotPlainRecord(value, "Offering assignment policy");
  const assignmentPolicy = snapshot.assignmentPolicy;
  if (
    assignmentPolicy !== "ASSIGN_AT_HOLD"
    && assignmentPolicy !== "ASSIGN_AT_APPROVAL"
    && assignmentPolicy !== "MANUAL_ASSIGNMENT"
  ) {
    throw new TypeError("Offering assignment policy is invalid.");
  }
  const policy = Object.freeze<OfferingAssignmentPolicy>({
    organizationId: requireIdentifier(snapshot.organizationId),
    serviceOfferingId: requireIdentifier(snapshot.serviceOfferingId),
    assignmentPolicy,
  });
  createdPolicies.add(policy);
  return policy;
}

export function requireCreatedOfferingAssignmentPolicy(
  value: OfferingAssignmentPolicy,
): OfferingAssignmentPolicy {
  if (
    typeof value !== "object"
    || value === null
    || !createdPolicies.has(value)
  ) {
    throw new TypeError(
      "Offering assignment policy must be created by "
        + "createOfferingAssignmentPolicy.",
    );
  }
  return value;
}

export function resourceAssignmentConflict(): StableError {
  return new StableError(
    "RESOURCE_ASSIGNMENT_CONFLICT",
    "A complete eligible resource assignment is unavailable.",
    { details: { retryable: false } },
  );
}

function candidateValue(value: unknown): ResourceAllocationCandidate {
  const snapshot = snapshotPlainRecord(value, "Resource allocation candidate");
  const state = snapshot.state;
  if (state !== "ACTIVE" && state !== "INACTIVE") {
    throw new TypeError("Resource candidate state is invalid.");
  }
  const capacitySnapshot = snapshotPlainRecord(
    snapshot.capacity,
    "Resource candidate capacity",
  );
  let capacity: ResourceAllocationCandidate["capacity"];
  if (capacitySnapshot.state === "UNLIMITED") {
    capacity = Object.freeze({ state: "UNLIMITED" });
  } else if (capacitySnapshot.state === "VALUE") {
    capacity = Object.freeze({
      state: "VALUE",
      value: positiveInteger(
        capacitySnapshot.value,
        "Resource candidate capacity",
      ),
    });
  } else {
    throw new TypeError("Resource candidate capacity state is invalid.");
  }
  const capacityConstraints = snapshot.capacityConstraints === undefined
    ? undefined
    : Object.freeze(snapshotPlainArray(
        snapshot.capacityConstraints,
        "Resource capacity constraints",
        256,
      ).map((constraint) => {
        const constraintSnapshot = snapshotPlainRecord(
          constraint,
          "Resource capacity constraint",
        );
        const bookingAllocationIds = distinctIdentifiers(
          constraintSnapshot.bookingAllocationIds,
          "Capacity constraint booking allocation identifiers",
        );
        if (bookingAllocationIds.length === 0) {
          throw new TypeError(
            "A resource capacity constraint must name an allocation.",
          );
        }
        return Object.freeze<ResourceCapacityConstraint>({
          bookingAllocationIds,
          availableUnits: nonnegativeInteger(
            constraintSnapshot.availableUnits,
            "Resource capacity constraint available units",
          ),
        });
      }));
  return Object.freeze({
    organizationId: requireIdentifier(snapshot.organizationId),
    resourceId: requireIdentifier(snapshot.resourceId),
    scopeNodeIds: distinctIdentifiers(
      snapshot.scopeNodeIds,
      "Resource candidate scope identifiers",
    ),
    resourcePoolIds: distinctIdentifiers(
      snapshot.resourcePoolIds,
      "Resource candidate pool identifiers",
    ),
    assignmentEligible: booleanValue(
      snapshot.assignmentEligible,
      "Resource assignment eligibility",
    ),
    unavailableResourceRequirementIds: snapshot.unavailableResourceRequirementIds
        === undefined
      ? Object.freeze([])
      : distinctIdentifiers(
          snapshot.unavailableResourceRequirementIds,
          "Unavailable resource requirement identifiers",
        ),
    unavailableBookingAllocationIds: snapshot.unavailableBookingAllocationIds
        === undefined
      ? Object.freeze([])
      : distinctIdentifiers(
          snapshot.unavailableBookingAllocationIds,
          "Unavailable booking allocation identifiers",
        ),
    capacityConstraints,
    state,
    capacity,
  });
}

function requestValue(value: unknown): ResourceAllocationRequest {
  const snapshot = snapshotPlainRecord(value, "Resource allocation request");
  return Object.freeze({
    resourceRequirementId: requireIdentifier(snapshot.resourceRequirementId),
    bookingAllocationIds: distinctIdentifiers(
      snapshot.bookingAllocationIds,
      "Booking allocation identifiers",
    ),
    selectedResourceIds: distinctIdentifiers(
      snapshot.selectedResourceIds,
      "Selected resource identifiers",
    ),
  });
}

function usableCandidate(
  candidate: ResourceAllocationCandidate,
  organizationId: string,
  scopeNodeId: string,
  requirement: ResourceRequirement,
) {
  return candidate.organizationId === organizationId
    && candidate.state === "ACTIVE"
    && candidate.assignmentEligible
    && !(candidate.unavailableResourceRequirementIds ?? []).includes(
      requirement.resourceRequirementId,
    )
    && candidate.scopeNodeIds.includes(scopeNodeId)
    && (
      requirement.targetKind === "RESOURCE"
        ? candidate.resourceId === requirement.targetId
        : candidate.resourcePoolIds.includes(requirement.targetId)
          && requirement.eligibleResourceIds.includes(candidate.resourceId)
    );
}

export function planResourceAllocations(
  value: ResourceAllocationPlanningInput,
): ResourceAllocationProposal {
  const snapshot = snapshotPlainRecord(value, "Resource allocation planning input");
  const organizationId = requireIdentifier(snapshot.organizationId);
  const serviceOfferingId = requireIdentifier(snapshot.serviceOfferingId);
  const scopeNodeId = requireIdentifier(snapshot.scopeNodeId);
  const assignmentPolicy = requireCreatedOfferingAssignmentPolicy(
    snapshot.assignmentPolicy as OfferingAssignmentPolicy,
  );
  if (
    assignmentPolicy.organizationId !== organizationId
    || assignmentPolicy.serviceOfferingId !== serviceOfferingId
  ) {
    throw resourceAssignmentConflict();
  }
  const requirements = snapshotPlainArray(
    snapshot.requirements,
    "Resource requirements",
    64,
  ).map((requirement) => requireCreatedResourceRequirement(
    requirement as ResourceRequirement,
  )).sort((left, right) => compareText(
    left.resourceRequirementId,
    right.resourceRequirementId,
  ));
  if (requirements.length === 0) {
    throw new TypeError("At least one resource requirement is required.");
  }
  const requirementIds = requirements.map(({ resourceRequirementId }) => (
    resourceRequirementId
  ));
  if (new Set(requirementIds).size !== requirementIds.length) {
    throw new TypeError("Resource requirement identifiers must be distinct.");
  }
  if (requirements.some((requirement) => (
    requirement.organizationId !== organizationId
    || requirement.serviceOfferingId !== serviceOfferingId
  ))) {
    throw resourceAssignmentConflict();
  }
  const candidates = snapshotPlainArray(
    snapshot.candidates,
    "Resource allocation candidates",
    256,
  ).map(candidateValue).sort((left, right) => compareText(
    left.resourceId,
    right.resourceId,
  ));
  if (new Set(candidates.map(({ resourceId }) => resourceId)).size
    !== candidates.length) {
    throw new TypeError("Resource candidate identifiers must be distinct.");
  }
  const requests = snapshotPlainArray(
    snapshot.requests,
    "Resource allocation requests",
    64,
  ).map(requestValue);
  const requestMap = new Map(requests.map((request) => [
    request.resourceRequirementId,
    request,
  ]));
  if (requestMap.size !== requests.length) {
    throw new TypeError("Resource allocation requests must be distinct.");
  }
  const bookingAllocationIds = requests.flatMap((request) => (
    [...request.bookingAllocationIds]
  ));
  if (new Set(bookingAllocationIds).size !== bookingAllocationIds.length) {
    throw new TypeError(
      "Booking allocation identifiers must be distinct across requirements.",
    );
  }
  if (requests.some(({ resourceRequirementId }) => (
    !requirementIds.includes(resourceRequirementId)
  ))) {
    throw resourceAssignmentConflict();
  }

  if (assignmentPolicy.assignmentPolicy === "MANUAL_ASSIGNMENT") {
    if (requests.length !== 0) {
      throw resourceAssignmentConflict();
    }
    return Object.freeze({
      allocations: Object.freeze([]),
      unmetRequirementIds: Object.freeze(requirementIds),
      confirmationAllowed: false,
    });
  }

  const allocations: PlannedResourceAllocation[] = [];
  if (assignmentPolicy.assignmentPolicy === "ASSIGN_AT_APPROVAL") {
    for (const requirement of requirements) {
      const request = requestMap.get(requirement.resourceRequirementId);
      if (
        requirement.targetKind !== "RESOURCE_POOL"
        || request === undefined
        || request.bookingAllocationIds.length !== 1
        || request.selectedResourceIds.length !== 0
      ) {
        throw resourceAssignmentConflict();
      }
      allocations.push(Object.freeze({
        bookingAllocationId: request.bookingAllocationIds[0] as string,
        resourceRequirementId: requirement.resourceRequirementId,
        targetKind: "RESOURCE_POOL",
        targetId: requirement.targetId,
        quantity: requirement.deferredPoolCapacity as number,
      }));
    }
    return Object.freeze({
      allocations: Object.freeze(allocations),
      unmetRequirementIds: Object.freeze(requirementIds),
      confirmationAllowed: false,
    });
  }

  const choices: Array<Readonly<{
    candidates: readonly ResourceAllocationCandidate[];
    request: ResourceAllocationRequest;
    requirement: ResourceRequirement;
  }>> = [];
  for (const requirement of requirements) {
    const request = requestMap.get(requirement.resourceRequirementId);
    if (
      request === undefined
      || request.bookingAllocationIds.length !== requirement.resourceCount
      || (
        request.selectedResourceIds.length !== 0
        && (
          !requirement.customerSelectionAllowed
          || request.selectedResourceIds.length !== requirement.resourceCount
        )
      )
    ) {
      throw resourceAssignmentConflict();
    }
    let eligible: ResourceAllocationCandidate[];
    if (request.selectedResourceIds.length > 0) {
      eligible = [...request.selectedResourceIds].sort(compareText).map(
        (resourceId) => candidates.find((candidate) => (
          candidate.resourceId === resourceId
        )),
      ).filter((candidate): candidate is ResourceAllocationCandidate => (
        candidate !== undefined
      ));
      if (
        eligible.length !== requirement.resourceCount
        || eligible.some((candidate) => !usableCandidate(
          candidate,
          organizationId,
          scopeNodeId,
          requirement,
        ))
      ) {
        throw resourceAssignmentConflict();
      }
    } else {
      eligible = candidates.filter((candidate) => usableCandidate(
        candidate,
        organizationId,
        scopeNodeId,
        requirement,
      ));
      if (eligible.length < requirement.resourceCount) {
        throw resourceAssignmentConflict();
      }
    }
    choices.push(Object.freeze({
      candidates: Object.freeze(eligible),
      request,
      requirement,
    }));
  }

  const consumedCapacity = new Map<string, number>();
  const constrainedCapacity = new Map<string, Map<string, number>>();
  const assignment = new Map<string, readonly ResourceAllocationCandidate[]>();
  function search(requirementIndex: number): boolean {
    if (requirementIndex === choices.length) {
      return true;
    }
    const choice = choices[requirementIndex]!;
    const allocationIds = [...choice.request.bookingAllocationIds].sort(
      compareText,
    );
    const selected: ResourceAllocationCandidate[] = [];
    const usedResourceIds = new Set<string>();
    function select(slotIndex: number): boolean {
      if (selected.length === choice.requirement.resourceCount) {
        assignment.set(
          choice.requirement.resourceRequirementId,
          Object.freeze([...selected]),
        );
        if (search(requirementIndex + 1)) {
          return true;
        }
        assignment.delete(choice.requirement.resourceRequirementId);
        return false;
      }
      const allocationId = allocationIds[slotIndex]!;
      for (const candidate of choice.candidates) {
        if (usedResourceIds.has(candidate.resourceId)) {
          continue;
        }
        if ((candidate.unavailableBookingAllocationIds ?? []).includes(
          allocationId,
        )) {
          continue;
        }
        const consumed = consumedCapacity.get(candidate.resourceId) ?? 0;
        const next = consumed + choice.requirement.capacityUnitsPerResource;
        const constraints = candidate.capacityConstraints;
        let constrained: Map<string, number> | undefined;
        let previousConstrained = 0;
        if (candidate.capacity.state === "VALUE") {
          if (constraints === undefined) {
            if (next > candidate.capacity.value) {
              continue;
            }
          } else {
            const matchingConstraints = constraints.filter((constraint) => (
              constraint.bookingAllocationIds.includes(allocationId)
            ));
            if (matchingConstraints.length === 0) {
              continue;
            }
            constrained = constrainedCapacity.get(candidate.resourceId)
              ?? new Map<string, number>();
            previousConstrained = constrained.get(allocationId) ?? 0;
            constrained.set(
              allocationId,
              previousConstrained + choice.requirement.capacityUnitsPerResource,
            );
            const fits = constraints.every((constraint) => {
              const requestedUnits = constraint.bookingAllocationIds.reduce(
                (sum, bookingAllocationId) => (
                  sum + (constrained?.get(bookingAllocationId) ?? 0)
                ),
                0,
              );
              return requestedUnits <= constraint.availableUnits;
            });
            if (!fits) {
              if (previousConstrained === 0) {
                constrained.delete(allocationId);
              } else {
                constrained.set(allocationId, previousConstrained);
              }
              continue;
            }
            constrainedCapacity.set(candidate.resourceId, constrained);
          }
        }
        if (constraints === undefined) {
          consumedCapacity.set(candidate.resourceId, next);
        }
        selected.push(candidate);
        usedResourceIds.add(candidate.resourceId);
        if (select(slotIndex + 1)) {
          return true;
        }
        usedResourceIds.delete(candidate.resourceId);
        selected.pop();
        if (constraints !== undefined && constrained !== undefined) {
          if (previousConstrained === 0) {
            constrained.delete(allocationId);
          } else {
            constrained.set(allocationId, previousConstrained);
          }
          if (constrained.size === 0) {
            constrainedCapacity.delete(candidate.resourceId);
          }
        } else if (consumed === 0) {
          consumedCapacity.delete(candidate.resourceId);
        } else {
          consumedCapacity.set(candidate.resourceId, consumed);
        }
      }
      return false;
    }
    return select(0);
  }
  if (!search(0)) {
    throw resourceAssignmentConflict();
  }

  for (const { requirement, request } of choices) {
    const selected = assignment.get(requirement.resourceRequirementId)!;
    const allocationIds = [...request.bookingAllocationIds].sort(compareText);
    for (let index = 0; index < selected.length; index += 1) {
      const candidate = selected[index]!;
      allocations.push(Object.freeze({
        bookingAllocationId: allocationIds[index]!,
        resourceRequirementId: requirement.resourceRequirementId,
        targetKind: "RESOURCE",
        targetId: candidate.resourceId,
        quantity: requirement.capacityUnitsPerResource,
      }));
    }
  }
  return Object.freeze({
    allocations: Object.freeze(allocations),
    unmetRequirementIds: Object.freeze([]),
    confirmationAllowed: true,
  });
}
