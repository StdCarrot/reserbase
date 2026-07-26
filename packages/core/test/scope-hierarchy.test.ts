import { describe, expect, test } from "vitest";

import {
  validateScopeCreateParent,
  validateScopeMove,
  type ScopeAncestryRecord,
  type ScopeNode,
} from "../src/index.js";

const organizationId = "organization-one";

function scope(
  scopeNodeId: string,
  parentScopeNodeId: string | null,
): ScopeNode {
  return Object.freeze({
    scopeNodeId,
    organizationId,
    displayName: scopeNodeId,
    kind: "REGION",
    parentScopeNodeId,
    state: "ACTIVE",
  });
}

const root = scope("root", null);
const child = scope("child", "root");
const grandchild = scope("grandchild", "child");
const sibling = scope("sibling", "root");

const ancestry: readonly ScopeAncestryRecord[] = Object.freeze([
  { organizationId, ancestorScopeNodeId: "root", descendantScopeNodeId: "root", depth: 0 },
  { organizationId, ancestorScopeNodeId: "child", descendantScopeNodeId: "child", depth: 0 },
  { organizationId, ancestorScopeNodeId: "grandchild", descendantScopeNodeId: "grandchild", depth: 0 },
  { organizationId, ancestorScopeNodeId: "sibling", descendantScopeNodeId: "sibling", depth: 0 },
  { organizationId, ancestorScopeNodeId: "root", descendantScopeNodeId: "child", depth: 1 },
  { organizationId, ancestorScopeNodeId: "root", descendantScopeNodeId: "grandchild", depth: 2 },
  { organizationId, ancestorScopeNodeId: "child", descendantScopeNodeId: "grandchild", depth: 1 },
  { organizationId, ancestorScopeNodeId: "root", descendantScopeNodeId: "sibling", depth: 1 },
].map((row) => Object.freeze(row as ScopeAncestryRecord)));

describe("scope hierarchy rules", () => {
  test("rejects self-parenting and a move below a descendant", () => {
    expect(() => validateScopeCreateParent({
      organizationId,
      scopeNodeId: "new-scope",
      parentScopeNodeId: "new-scope",
      parent: null,
      ancestry,
    })).toThrow(expect.objectContaining({ code: "SCOPE_CYCLE" }));

    expect(() => validateScopeMove({
      scope: child,
      newParentScopeNodeId: "child",
      newParent: child,
      ancestry,
    })).toThrow(expect.objectContaining({ code: "SCOPE_CYCLE" }));

    expect(() => validateScopeMove({
      scope: child,
      newParentScopeNodeId: "grandchild",
      newParent: grandchild,
      ancestry,
    })).toThrow(expect.objectContaining({ code: "SCOPE_CYCLE" }));
  });

  test("returns an immutable idempotent move plan for the current parent", () => {
    const plan = validateScopeMove({
      scope: child,
      newParentScopeNodeId: "root",
      newParent: root,
      ancestry,
    });

    expect(plan).toMatchObject({
      organizationId,
      scopeNodeId: "child",
      newParentScopeNodeId: "root",
      idempotent: true,
    });
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.subtree)).toBe(true);
    expect(Object.isFrozen(plan.newAncestors)).toBe(true);
  });

  test("preserves the organization for the moved node and its descendants", () => {
    const plan = validateScopeMove({
      scope: child,
      newParentScopeNodeId: "sibling",
      newParent: sibling,
      ancestry,
    });

    expect(plan.idempotent).toBe(false);
    expect(plan.subtree).toEqual([
      { organizationId, scopeNodeId: "child", depth: 0 },
      { organizationId, scopeNodeId: "grandchild", depth: 1 },
    ]);
    expect(plan.newAncestors).toEqual([
      { organizationId, scopeNodeId: "sibling", depth: 0 },
      { organizationId, scopeNodeId: "root", depth: 1 },
    ]);
  });

  test("does not distinguish an absent parent from another organization", () => {
    const otherParent = Object.freeze({
      ...sibling,
      organizationId: "organization-two",
    });
    for (const parent of [null, otherParent]) {
      expect(() => validateScopeMove({
        scope: child,
        newParentScopeNodeId: "hidden-parent",
        newParent: parent,
        ancestry,
      })).toThrow(expect.objectContaining({ code: "SCOPE_PARENT_NOT_FOUND" }));
      expect(() => validateScopeCreateParent({
        organizationId,
        scopeNodeId: "new-scope",
        parentScopeNodeId: "hidden-parent",
        parent,
        ancestry,
      })).toThrow(expect.objectContaining({ code: "SCOPE_PARENT_NOT_FOUND" }));
    }
  });

  test("rejects duplicate, missing-self, and discontinuous ancestry", () => {
    const invalidSets = [
      [...ancestry, ancestry[0]],
      ancestry.filter((row) => row.descendantScopeNodeId !== "grandchild" || row.depth !== 0),
      ancestry.filter((row) => !(
        row.ancestorScopeNodeId === "child"
        && row.descendantScopeNodeId === "grandchild"
      )),
      ancestry.filter((row) => !(
        row.ancestorScopeNodeId === "root"
        && row.descendantScopeNodeId === "grandchild"
      )),
    ];

    for (const invalidAncestry of invalidSets) {
      expect(() => validateScopeMove({
        scope: child,
        newParentScopeNodeId: "sibling",
        newParent: sibling,
        ancestry: invalidAncestry,
      })).toThrow(/Scope ancestry/);
    }
  });
});
