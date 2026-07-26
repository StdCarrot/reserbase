import { describe, expect, test } from "vitest";

import {
  StableError,
  resolveInheritedPolicy,
  type InheritedValue,
  type JsonCompatibleValue,
  type PolicyAssignment,
  type PolicyOwnerKind,
  type PolicyResolutionScope,
} from "../src/index.js";

const organizationId = "organization-one";
const policyKey = "booking-window";

function assignment(
  ownerKind: PolicyOwnerKind,
  ownerId: string,
  value: InheritedValue<JsonCompatibleValue>,
  activeOrganizationId = organizationId,
): PolicyAssignment {
  return {
    owner: {
      kind: ownerKind,
      ownerId,
      organizationId: activeOrganizationId,
    },
    policyKey,
    value,
  };
}

function scope(
  scopeNodeId: string,
  depth: number,
  policyAssignment: PolicyAssignment | null,
  activeOrganizationId = organizationId,
): PolicyResolutionScope {
  return {
    organizationId: activeOrganizationId,
    scopeNodeId,
    depth,
    assignment: policyAssignment,
  };
}

const organizationValue = assignment(
  "ORGANIZATION",
  organizationId,
  { state: "VALUE", value: 30 },
);

describe("inherited policy resolution", () => {
  test.each([
    {
      label: "organization value",
      scopes: [],
      resourceAssignment: null,
      offeringAssignment: null,
      expected: {
        state: "VALUE",
        value: 30,
        source: { ownerKind: "ORGANIZATION", ownerId: organizationId },
      },
    },
    {
      label: "scope disabled override",
      scopes: [
        scope("root", 0, assignment("SCOPE", "root", { state: "INHERIT" })),
        scope("location", 1, assignment("SCOPE", "location", { state: "DISABLED" })),
      ],
      resourceAssignment: null,
      offeringAssignment: null,
      expected: {
        state: "DISABLED",
        source: { ownerKind: "SCOPE", ownerId: "location" },
      },
    },
    {
      label: "nearest scope unlimited override",
      scopes: [
        scope("root", 0, assignment("SCOPE", "root", { state: "DISABLED" })),
        scope("region", 1, null),
        scope("location", 2, assignment("SCOPE", "location", { state: "UNLIMITED" })),
      ],
      resourceAssignment: null,
      offeringAssignment: null,
      expected: {
        state: "UNLIMITED",
        source: { ownerKind: "SCOPE", ownerId: "location" },
      },
    },
    {
      label: "resource value override",
      scopes: [scope("root", 0, null)],
      resourceAssignment: assignment(
        "RESOURCE",
        "resource-one",
        { state: "VALUE", value: { minutes: 45 } },
      ),
      offeringAssignment: null,
      expected: {
        state: "VALUE",
        value: { minutes: 45 },
        source: { ownerKind: "RESOURCE", ownerId: "resource-one" },
      },
    },
    {
      label: "offering inherit preserves broader source",
      scopes: [
        scope("root", 0, assignment("SCOPE", "root", { state: "DISABLED" })),
      ],
      resourceAssignment: null,
      offeringAssignment: assignment(
        "OFFERING",
        "offering-one",
        { state: "INHERIT" },
      ),
      expected: {
        state: "DISABLED",
        source: { ownerKind: "SCOPE", ownerId: "root" },
      },
    },
  ])("applies $label precedence", ({
    scopes,
    resourceAssignment,
    offeringAssignment,
    expected,
  }) => {
    const result = resolveInheritedPolicy({
      policyKey,
      organizationAssignment: organizationValue,
      scopeChain: scopes,
      resourceAssignment,
      offeringAssignment,
    });

    expect(result).toEqual({ policyKey, ...expected });
  });

  test("returns a frozen detached result and source without mutating input", () => {
    const mutableValue = {
      nested: [1, { enabled: true }],
    };
    const organizationAssignment = assignment(
      "ORGANIZATION",
      organizationId,
      { state: "VALUE", value: mutableValue },
    );
    const scopeChain = [scope("root", 0, null)];
    const input = {
      policyKey,
      organizationAssignment,
      scopeChain,
      resourceAssignment: null,
      offeringAssignment: null,
    };
    const before = structuredClone(input);

    const result = resolveInheritedPolicy(input);

    expect(input).toEqual(before);
    expect(result).toEqual({
      policyKey,
      state: "VALUE",
      value: mutableValue,
      source: { ownerKind: "ORGANIZATION", ownerId: organizationId },
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.source)).toBe(true);
    if (result.state !== "VALUE") {
      throw new Error("Expected a VALUE result.");
    }
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen((result.value as { nested: readonly unknown[] }).nested))
      .toBe(true);

    mutableValue.nested[1] = { enabled: false };
    expect(result.value).toEqual({ nested: [1, { enabled: true }] });
  });

  test("returns the exact unresolved error when no assignment supplies a value", () => {
    let thrown: unknown;
    try {
      resolveInheritedPolicy({
        policyKey,
        organizationAssignment: assignment(
          "ORGANIZATION",
          organizationId,
          { state: "INHERIT" },
        ),
        scopeChain: [
          scope("root", 0, assignment("SCOPE", "root", { state: "INHERIT" })),
        ],
        resourceAssignment: null,
        offeringAssignment: null,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(StableError);
    expect(thrown).toMatchObject({ code: "POLICY_VALUE_UNRESOLVED" });
  });

  test("returns the exact unresolved error when no organization row exists", () => {
    expect(() => resolveInheritedPolicy({
      policyKey,
      organizationAssignment: null,
      scopeChain: [],
      resourceAssignment: null,
      offeringAssignment: null,
    })).toThrow(expect.objectContaining({ code: "POLICY_VALUE_UNRESOLVED" }));
  });

  test.each([
    ["unordered", [scope("location", 1, null), scope("root", 0, null)]],
    ["duplicated", [scope("root", 0, null), scope("root", 1, null)]],
    ["discontinuous", [scope("root", 0, null), scope("location", 2, null)]],
    ["missing root", [scope("location", 1, null)]],
    [
      "cross-organization",
      [scope("root", 0, null, "organization-two")],
    ],
  ])("rejects a $0 scope chain", (_label, scopeChain) => {
    expect(() => resolveInheritedPolicy({
      policyKey,
      organizationAssignment: organizationValue,
      scopeChain,
      resourceAssignment: null,
      offeringAssignment: null,
    })).toThrow(/Policy scope chain/);
  });

  test("rejects simultaneous resource and offering local owners", () => {
    expect(() => resolveInheritedPolicy({
      policyKey,
      organizationAssignment: organizationValue,
      scopeChain: [],
      resourceAssignment: assignment(
        "RESOURCE",
        "resource-one",
        { state: "VALUE", value: 60 },
      ),
      offeringAssignment: assignment(
        "OFFERING",
        "offering-one",
        { state: "VALUE", value: 90 },
      ),
    })).toThrow(/one local policy owner/);
  });
});
