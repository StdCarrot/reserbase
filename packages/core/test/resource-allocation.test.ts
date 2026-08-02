import { describe, expect, test } from "vitest";

import * as coreApi from "../src/index.js";

type AssignmentPolicy = "ASSIGN_AT_HOLD"
  | "ASSIGN_AT_APPROVAL"
  | "MANUAL_ASSIGNMENT";

type RequirementInput = Readonly<{
  organizationId: string;
  resourceRequirementId: string;
  serviceOfferingId: string;
  targetKind: "RESOURCE" | "RESOURCE_POOL";
  targetId: string;
  resourceCount: number;
  capacityUnitsPerResource: number;
  customerSelectionAllowed: boolean;
  deferredPoolCapacity: number | null;
  eligibleResourceIds: readonly string[];
}>;

type PolicyInput = Readonly<{
  organizationId: string;
  serviceOfferingId: string;
  assignmentPolicy: AssignmentPolicy;
}>;

type CandidateInput = Readonly<{
  organizationId: string;
  resourceId: string;
  scopeNodeIds: readonly string[];
  resourcePoolIds: readonly string[];
  assignmentEligible: boolean;
  unavailableBookingAllocationIds?: readonly string[];
  capacityConstraints?: readonly Readonly<{
    bookingAllocationIds: readonly string[];
    availableUnits: number;
  }>[];
  state: "ACTIVE" | "INACTIVE";
  capacity: Readonly<
    | { state: "VALUE"; value: number }
    | { state: "UNLIMITED" }
  >;
}>;

type AllocationRequestInput = Readonly<{
  resourceRequirementId: string;
  bookingAllocationIds: readonly string[];
  selectedResourceIds: readonly string[];
}>;

type AllocationPlanningInput = Readonly<{
  organizationId: string;
  serviceOfferingId: string;
  scopeNodeId: string;
  assignmentPolicy: unknown;
  requirements: readonly unknown[];
  candidates: readonly CandidateInput[];
  requests: readonly AllocationRequestInput[];
}>;

type AllocationProposal = Readonly<{
  allocations: readonly Readonly<{
    bookingAllocationId: string;
    resourceRequirementId: string;
    targetKind: "RESOURCE" | "RESOURCE_POOL";
    targetId: string;
    quantity: number;
  }>[];
  unmetRequirementIds: readonly string[];
  confirmationAllowed: boolean;
}>;

const createResourceRequirement = (
  coreApi as unknown as {
    createResourceRequirement: (input: RequirementInput) => unknown;
  }
).createResourceRequirement;
const createOfferingAssignmentPolicy = (
  coreApi as unknown as {
    createOfferingAssignmentPolicy: (input: PolicyInput) => unknown;
  }
).createOfferingAssignmentPolicy;
const planResourceAllocations = (
  coreApi as unknown as {
    planResourceAllocations: (
      input: AllocationPlanningInput,
    ) => AllocationProposal;
  }
).planResourceAllocations;

const organizationId = "organization-one";
const serviceOfferingId = "offering-one";
const scopeNodeId = "location-one";

function requirement(
  resourceRequirementId: string,
  targetKind: "RESOURCE" | "RESOURCE_POOL",
  targetId: string,
  overrides: Partial<RequirementInput> = {},
) {
  return createResourceRequirement({
    organizationId,
    resourceRequirementId,
    serviceOfferingId,
    targetKind,
    targetId,
    resourceCount: 1,
    capacityUnitsPerResource: 1,
    customerSelectionAllowed: false,
    deferredPoolCapacity: targetKind === "RESOURCE_POOL" ? 1 : null,
    eligibleResourceIds: targetKind === "RESOURCE_POOL"
      ? ["eligible-default"]
      : [],
    ...overrides,
  });
}

function policy(assignmentPolicy: AssignmentPolicy) {
  return createOfferingAssignmentPolicy({
    organizationId,
    serviceOfferingId,
    assignmentPolicy,
  });
}

function candidate(
  resourceId: string,
  overrides: Partial<CandidateInput> = {},
): CandidateInput {
  return {
    organizationId,
    resourceId,
    scopeNodeIds: [scopeNodeId],
    resourcePoolIds: ["pool-one"],
    assignmentEligible: true,
    state: "ACTIVE",
    capacity: { state: "VALUE", value: 4 },
    ...overrides,
  };
}

function request(
  resourceRequirementId: string,
  bookingAllocationIds: readonly string[],
  selectedResourceIds: readonly string[] = [],
): AllocationRequestInput {
  return {
    resourceRequirementId,
    bookingAllocationIds,
    selectedResourceIds,
  };
}

function plan(overrides: Partial<AllocationPlanningInput> = {}) {
  return planResourceAllocations({
    organizationId,
    serviceOfferingId,
    scopeNodeId,
    assignmentPolicy: policy("ASSIGN_AT_HOLD"),
    requirements: [requirement("requirement-one", "RESOURCE", "resource-one")],
    candidates: [candidate("resource-one", { resourcePoolIds: [] })],
    requests: [request("requirement-one", ["allocation-one"])],
    ...overrides,
  });
}

describe("resource allocation contracts", () => {
  test("exports the requirement, offering policy, and planning factories", () => {
    expect(typeof createResourceRequirement).toBe("function");
    expect(typeof createOfferingAssignmentPolicy).toBe("function");
    expect(typeof planResourceAllocations).toBe("function");
  });

  test("creates frozen exact-resource and pool requirements with distinct quantities", () => {
    const exact = requirement("exact", "RESOURCE", "resource-one", {
      capacityUnitsPerResource: 3,
    });
    const pool = requirement("pool", "RESOURCE_POOL", "pool-one", {
      resourceCount: 2,
      capacityUnitsPerResource: 4,
      customerSelectionAllowed: true,
      deferredPoolCapacity: 7,
      eligibleResourceIds: ["resource-a", "resource-b"],
    });

    expect(exact).toEqual({
      organizationId,
      resourceRequirementId: "exact",
      serviceOfferingId,
      targetKind: "RESOURCE",
      targetId: "resource-one",
      resourceCount: 1,
      capacityUnitsPerResource: 3,
      customerSelectionAllowed: false,
      deferredPoolCapacity: null,
      eligibleResourceIds: [],
    });
    expect(pool).toEqual({
      organizationId,
      resourceRequirementId: "pool",
      serviceOfferingId,
      targetKind: "RESOURCE_POOL",
      targetId: "pool-one",
      resourceCount: 2,
      capacityUnitsPerResource: 4,
      customerSelectionAllowed: true,
      deferredPoolCapacity: 7,
      eligibleResourceIds: ["resource-a", "resource-b"],
    });
    expect(Object.isFrozen(exact)).toBe(true);
    expect(Object.isFrozen(pool)).toBe(true);
  });

  test("rejects invalid requirement cardinality, capacity, and target combinations", () => {
    expect(typeof createResourceRequirement).toBe("function");
    expect(() => requirement("exact-many", "RESOURCE", "resource-one", {
      resourceCount: 2,
    })).toThrow(TypeError);
    expect(() => requirement("zero-count", "RESOURCE_POOL", "pool-one", {
      resourceCount: 0,
    })).toThrow(TypeError);
    expect(() => requirement("zero-units", "RESOURCE_POOL", "pool-one", {
      capacityUnitsPerResource: 0,
    })).toThrow(TypeError);
    expect(() => requirement("missing-deferred", "RESOURCE_POOL", "pool-one", {
      deferredPoolCapacity: null,
    })).toThrow(TypeError);
    expect(() => requirement("exact-deferred", "RESOURCE", "resource-one", {
      deferredPoolCapacity: 1,
    })).toThrow(TypeError);
    expect(() => requirement("exact-eligible", "RESOURCE", "resource-one", {
      eligibleResourceIds: ["resource-one"],
    })).toThrow(TypeError);
    expect(() => requirement("pool-empty", "RESOURCE_POOL", "pool-one", {
      eligibleResourceIds: [],
    })).toThrow(TypeError);
    expect(() => requirement("pool-duplicate", "RESOURCE_POOL", "pool-one", {
      eligibleResourceIds: ["resource-one", "resource-one"],
    })).toThrow(TypeError);
    expect(() => requirement("pool-too-small", "RESOURCE_POOL", "pool-one", {
      resourceCount: 2,
      eligibleResourceIds: ["resource-one"],
    })).toThrow(TypeError);
  });

  test("stores one assignment policy at offering level and rejects copied policy values", () => {
    const created = policy("ASSIGN_AT_APPROVAL");
    expect(created).toEqual({
      organizationId,
      serviceOfferingId,
      assignmentPolicy: "ASSIGN_AT_APPROVAL",
    });
    expect(Object.isFrozen(created)).toBe(true);
    expect(() => plan({ assignmentPolicy: { ...created as object } }))
      .toThrow(TypeError);
  });

  test("assigns exact and pool resources atomically at hold using stable identifier order", () => {
    const result = plan({
      requirements: [
        requirement("technician", "RESOURCE_POOL", "pool-one", {
          resourceCount: 2,
          capacityUnitsPerResource: 2,
          deferredPoolCapacity: 2,
          eligibleResourceIds: ["technician-z", "technician-a"],
        }),
        requirement("bay", "RESOURCE", "bay-one"),
      ],
      candidates: [
        candidate("technician-z"),
        candidate("bay-one", { resourcePoolIds: [] }),
        candidate("technician-a"),
      ],
      requests: [
        request("technician", ["technician-allocation-b", "technician-allocation-a"]),
        request("bay", ["bay-allocation"]),
      ],
    });

    expect(result).toEqual({
      allocations: [
        {
          bookingAllocationId: "bay-allocation",
          resourceRequirementId: "bay",
          targetKind: "RESOURCE",
          targetId: "bay-one",
          quantity: 1,
        },
        {
          bookingAllocationId: "technician-allocation-a",
          resourceRequirementId: "technician",
          targetKind: "RESOURCE",
          targetId: "technician-a",
          quantity: 2,
        },
        {
          bookingAllocationId: "technician-allocation-b",
          resourceRequirementId: "technician",
          targetKind: "RESOURCE",
          targetId: "technician-z",
          quantity: 2,
        },
      ],
      unmetRequirementIds: [],
      confirmationAllowed: true,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.allocations)).toBe(true);
  });

  test("produces the same canonical proposal for reversed requirement and candidate input", () => {
    const requirements = [
      requirement("room", "RESOURCE", "room-one"),
      requirement("teacher", "RESOURCE_POOL", "pool-one", {
        deferredPoolCapacity: 1,
        eligibleResourceIds: ["teacher-a", "teacher-b"],
      }),
    ];
    const candidates = [
      candidate("teacher-b"),
      candidate("room-one", { resourcePoolIds: [] }),
      candidate("teacher-a"),
    ];
    const requests = [
      request("teacher", ["allocation-teacher"]),
      request("room", ["allocation-room"]),
    ];
    const forward = plan({ requirements, candidates, requests });
    const reversed = plan({
      requirements: [...requirements].reverse(),
      candidates: [...candidates].reverse(),
      requests: [...requests].reverse(),
    });

    expect(reversed).toEqual(forward);
  });

  test("uses an eligible selected resource exactly and never substitutes it", () => {
    const selectable = requirement("stylist", "RESOURCE_POOL", "pool-one", {
      customerSelectionAllowed: true,
      deferredPoolCapacity: 1,
      eligibleResourceIds: ["stylist-a", "stylist-b"],
    });
    const selected = plan({
      requirements: [selectable],
      candidates: [candidate("stylist-a"), candidate("stylist-b")],
      requests: [request("stylist", ["allocation-stylist"], ["stylist-b"])],
    });
    expect(selected.allocations[0]?.targetId).toBe("stylist-b");

    expect(() => plan({
      requirements: [selectable],
      candidates: [
        candidate("stylist-a"),
        candidate("stylist-b", { state: "INACTIVE" }),
      ],
      requests: [request("stylist", ["allocation-stylist"], ["stylist-b"])],
    })).toThrowError(expect.objectContaining({
      code: "RESOURCE_ASSIGNMENT_CONFLICT",
    }));
  });

  test("does not treat pool membership alone as automatic assignment eligibility", () => {
    const proposal = plan({
      requirements: [requirement("stylist", "RESOURCE_POOL", "pool-one", {
        deferredPoolCapacity: 1,
        eligibleResourceIds: ["eligible"],
      })],
      candidates: [candidate("member-only"), candidate("eligible")],
      requests: [request("stylist", ["allocation-stylist"])],
    });
    expect(proposal.allocations[0]?.targetId).toBe("eligible");
  });

  test("checks aggregate capacity units across requirements before returning any allocation", () => {
    const shared = candidate("shared", {
      resourcePoolIds: ["pool-one", "pool-two"],
      capacity: { state: "VALUE", value: 3 },
    });
    expect(() => plan({
      requirements: [
        requirement("first", "RESOURCE_POOL", "pool-one", {
          capacityUnitsPerResource: 2,
          deferredPoolCapacity: 1,
          eligibleResourceIds: ["shared"],
        }),
        requirement("second", "RESOURCE_POOL", "pool-two", {
          capacityUnitsPerResource: 2,
          deferredPoolCapacity: 1,
          eligibleResourceIds: ["shared"],
        }),
      ],
      candidates: [shared],
      requests: [
        request("first", ["allocation-first"]),
        request("second", ["allocation-second"]),
      ],
    })).toThrowError(expect.objectContaining({
      code: "RESOURCE_ASSIGNMENT_CONFLICT",
    }));
  });

  test("backtracks from a stable first choice to find a complete assignment", () => {
    const result = plan({
      requirements: [
        requirement("first", "RESOURCE_POOL", "pool-one", {
          eligibleResourceIds: ["a-shared", "z-first-only"],
        }),
        requirement("second", "RESOURCE_POOL", "pool-two", {
          eligibleResourceIds: ["a-shared"],
        }),
      ],
      candidates: [
        candidate("a-shared", {
          resourcePoolIds: ["pool-one", "pool-two"],
          capacity: { state: "VALUE", value: 1 },
        }),
        candidate("z-first-only", {
          resourcePoolIds: ["pool-one"],
          capacity: { state: "VALUE", value: 1 },
        }),
      ],
      requests: [
        request("first", ["allocation-first"]),
        request("second", ["allocation-second"]),
      ],
    });

    expect(result.allocations.map(({ resourceRequirementId, targetId }) => ({
      resourceRequirementId,
      targetId,
    }))).toEqual([
      { resourceRequirementId: "first", targetId: "z-first-only" },
      { resourceRequirementId: "second", targetId: "a-shared" },
    ]);
  });

  test("backtracks against committed capacity shared by overlapping slots", () => {
    const result = plan({
      requirements: [
        requirement("first", "RESOURCE_POOL", "pool-one", {
          eligibleResourceIds: ["resource-a", "resource-b"],
        }),
        requirement("second", "RESOURCE_POOL", "pool-two", {
          eligibleResourceIds: ["resource-a"],
        }),
      ],
      candidates: [
        candidate("resource-a", {
          resourcePoolIds: ["pool-one", "pool-two"],
          capacity: { state: "VALUE", value: 2 },
          capacityConstraints: [{
            bookingAllocationIds: ["allocation-first", "allocation-second"],
            availableUnits: 1,
          }],
        }),
        candidate("resource-b", {
          resourcePoolIds: ["pool-one"],
          capacity: { state: "VALUE", value: 1 },
          capacityConstraints: [{
            bookingAllocationIds: ["allocation-first"],
            availableUnits: 1,
          }],
        }),
      ],
      requests: [
        request("first", ["allocation-first"]),
        request("second", ["allocation-second"]),
      ],
    });

    expect(result.allocations.map(({ resourceRequirementId, targetId }) => ({
      resourceRequirementId,
      targetId,
    }))).toEqual([
      { resourceRequirementId: "first", targetId: "resource-b" },
      { resourceRequirementId: "second", targetId: "resource-a" },
    ]);
  });

  test("does not combine capacity consumption from disjoint event windows", () => {
    const result = plan({
      requirements: [
        requirement("first", "RESOURCE_POOL", "pool-one", {
          eligibleResourceIds: ["resource-a"],
        }),
        requirement("second", "RESOURCE_POOL", "pool-two", {
          eligibleResourceIds: ["resource-a"],
        }),
      ],
      candidates: [candidate("resource-a", {
        resourcePoolIds: ["pool-one", "pool-two"],
        capacity: { state: "VALUE", value: 1 },
        capacityConstraints: [
          {
            bookingAllocationIds: ["allocation-first"],
            availableUnits: 1,
          },
          {
            bookingAllocationIds: ["allocation-second"],
            availableUnits: 1,
          },
        ],
      })],
      requests: [
        request("first", ["allocation-first"]),
        request("second", ["allocation-second"]),
      ],
    });

    expect(result.allocations.map(({ targetId }) => targetId)).toEqual([
      "resource-a",
      "resource-a",
    ]);
  });

  test("backtracks around candidates unavailable for a specific allocation slot", () => {
    const result = plan({
      requirements: [requirement("team", "RESOURCE_POOL", "pool-one", {
        resourceCount: 2,
        deferredPoolCapacity: 2,
        eligibleResourceIds: ["a-unavailable", "b-available", "c-available"],
      })],
      candidates: [
        candidate("a-unavailable", {
          unavailableBookingAllocationIds: ["allocation-a"],
        }),
        candidate("b-available"),
        candidate("c-available"),
      ],
      requests: [request("team", ["allocation-b", "allocation-a"])],
    });

    expect(result.allocations.map(({ bookingAllocationId, targetId }) => ({
      bookingAllocationId,
      targetId,
    }))).toEqual([
      { bookingAllocationId: "allocation-a", targetId: "b-available" },
      { bookingAllocationId: "allocation-b", targetId: "a-unavailable" },
    ]);
  });

  test("permutes resources to satisfy allocation-specific availability", () => {
    const result = plan({
      requirements: [requirement("team", "RESOURCE_POOL", "pool-one", {
        resourceCount: 2,
        deferredPoolCapacity: 2,
        eligibleResourceIds: ["resource-a", "resource-b"],
      })],
      candidates: [
        candidate("resource-a", {
          unavailableBookingAllocationIds: ["allocation-a"],
        }),
        candidate("resource-b", {
          unavailableBookingAllocationIds: ["allocation-b"],
        }),
      ],
      requests: [request("team", ["allocation-b", "allocation-a"])],
    });

    expect(result.allocations.map(({ bookingAllocationId, targetId }) => ({
      bookingAllocationId,
      targetId,
    }))).toEqual([
      { bookingAllocationId: "allocation-a", targetId: "resource-b" },
      { bookingAllocationId: "allocation-b", targetId: "resource-a" },
    ]);
  });

  test("rejects duplicate allocation identifiers across different requirements", () => {
    expect(() => plan({
      requirements: [
        requirement("first", "RESOURCE", "resource-one"),
        requirement("second", "RESOURCE", "resource-two"),
      ],
      candidates: [
        candidate("resource-one", { resourcePoolIds: [] }),
        candidate("resource-two", { resourcePoolIds: [] }),
      ],
      requests: [
        request("first", ["allocation-shared"]),
        request("second", ["allocation-shared"]),
      ],
    })).toThrow(TypeError);
  });

  test("reserves configured pool capacity at approval and defers concrete assignment", () => {
    const result = plan({
      assignmentPolicy: policy("ASSIGN_AT_APPROVAL"),
      requirements: [requirement("stylist", "RESOURCE_POOL", "pool-one", {
        resourceCount: 2,
        capacityUnitsPerResource: 3,
        deferredPoolCapacity: 5,
        eligibleResourceIds: ["stylist-a", "stylist-b"],
      })],
      candidates: [],
      requests: [request("stylist", ["allocation-pool"])],
    });

    expect(result).toEqual({
      allocations: [{
        bookingAllocationId: "allocation-pool",
        resourceRequirementId: "stylist",
        targetKind: "RESOURCE_POOL",
        targetId: "pool-one",
        quantity: 5,
      }],
      unmetRequirementIds: ["stylist"],
      confirmationAllowed: false,
    });
  });

  test("manual assignment reserves no capacity and cannot confirm", () => {
    const result = plan({
      assignmentPolicy: policy("MANUAL_ASSIGNMENT"),
      requirements: [
        requirement("room", "RESOURCE", "room-one"),
        requirement("teacher", "RESOURCE_POOL", "pool-one", {
          deferredPoolCapacity: 1,
          eligibleResourceIds: ["teacher"],
        }),
      ],
      candidates: [],
      requests: [],
    });

    expect(result).toEqual({
      allocations: [],
      unmetRequirementIds: ["room", "teacher"],
      confirmationAllowed: false,
    });
  });

  test("rejects cross-tenant, wrong-scope, nonmember, and unauthorized selections", () => {
    const selectable = requirement("stylist", "RESOURCE_POOL", "pool-one", {
      customerSelectionAllowed: true,
      deferredPoolCapacity: 1,
      eligibleResourceIds: ["selected", "fallback"],
    });
    for (const invalid of [
      candidate("selected", { organizationId: "organization-two" }),
      candidate("selected", { scopeNodeIds: ["other-scope"] }),
      candidate("selected", { resourcePoolIds: ["other-pool"] }),
    ]) {
      expect(() => plan({
        requirements: [selectable],
        candidates: [invalid, candidate("fallback")],
        requests: [request("stylist", ["allocation"], ["selected"])],
      })).toThrowError(expect.objectContaining({
        code: "RESOURCE_ASSIGNMENT_CONFLICT",
      }));
    }
    expect(() => plan({
      requirements: [requirement("stylist", "RESOURCE_POOL", "pool-one", {
        customerSelectionAllowed: false,
        deferredPoolCapacity: 1,
        eligibleResourceIds: ["selected"],
      })],
      candidates: [candidate("selected")],
      requests: [request("stylist", ["allocation"], ["selected"])],
    })).toThrowError(expect.objectContaining({
      code: "RESOURCE_ASSIGNMENT_CONFLICT",
    }));
  });

  test("rejects accessors and proxies without invoking their traps", () => {
    expect(typeof createResourceRequirement).toBe("function");
    expect(typeof createOfferingAssignmentPolicy).toBe("function");
    const accessor = Object.defineProperty({}, "organizationId", {
      enumerable: true,
      get() {
        throw new Error("accessor must not run");
      },
    });
    expect(() => createResourceRequirement(accessor as RequirementInput))
      .toThrow(TypeError);

    let traps = 0;
    const proxy = new Proxy({
      organizationId,
      serviceOfferingId,
      assignmentPolicy: "ASSIGN_AT_HOLD" as const,
    }, {
      get(target, key, receiver) {
        traps += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(() => createOfferingAssignmentPolicy(proxy)).toThrow(TypeError);
    expect(traps).toBe(0);
  });
});
