import { StableError } from "../errors.js";
import type { ScopeNode } from "../tenancy/scope-node.js";
import { requireIdentifier } from "../tenancy/write-input.js";

export interface ScopeAncestryRecord {
  readonly organizationId: string;
  readonly ancestorScopeNodeId: string;
  readonly descendantScopeNodeId: string;
  readonly depth: number;
}

export interface ScopeHierarchyReference {
  readonly organizationId: string;
  readonly scopeNodeId: string;
  readonly depth: number;
}

export interface ScopeCreatePlan {
  readonly organizationId: string;
  readonly scopeNodeId: string;
  readonly parentScopeNodeId: string | null;
  readonly ancestry: readonly ScopeAncestryRecord[];
}

export interface ScopeMovePlan {
  readonly organizationId: string;
  readonly scopeNodeId: string;
  readonly newParentScopeNodeId: string | null;
  readonly idempotent: boolean;
  readonly subtree: readonly ScopeHierarchyReference[];
  readonly newAncestors: readonly ScopeHierarchyReference[];
}

export interface ValidateScopeCreateParentInput {
  readonly organizationId: string;
  readonly scopeNodeId: string;
  readonly parentScopeNodeId: string | null;
  readonly parent: ScopeNode | null;
  readonly ancestry: readonly ScopeAncestryRecord[];
}

export interface ValidateScopeMoveInput {
  readonly scope: ScopeNode;
  readonly newParentScopeNodeId: string | null;
  readonly newParent: ScopeNode | null;
  readonly ancestry: readonly ScopeAncestryRecord[];
}

function scopeCycle(): StableError {
  return new StableError(
    "SCOPE_CYCLE",
    "The requested scope relationship would create a cycle.",
  );
}

function scopeParentNotFound(): StableError {
  return new StableError(
    "SCOPE_PARENT_NOT_FOUND",
    "The requested parent scope was not found.",
  );
}

function invalidAncestry(reason: string): never {
  throw new TypeError(`Scope ancestry ${reason}.`);
}

function copyAncestry(
  organizationId: string,
  ancestry: readonly ScopeAncestryRecord[],
): readonly ScopeAncestryRecord[] {
  if (!Array.isArray(ancestry)) {
    invalidAncestry("must be an array");
  }

  const rows = ancestry.map((row) => {
    if (typeof row !== "object" || row === null) {
      invalidAncestry("must contain records");
    }
    const record = row as ScopeAncestryRecord;
    if (requireIdentifier(record.organizationId) !== organizationId) {
      invalidAncestry("must remain inside one organization");
    }
    const ancestorScopeNodeId = requireIdentifier(record.ancestorScopeNodeId);
    const descendantScopeNodeId = requireIdentifier(record.descendantScopeNodeId);
    if (!Number.isSafeInteger(record.depth) || record.depth < 0) {
      invalidAncestry("must contain non-negative integer depths");
    }
    if (
      (record.depth === 0 && ancestorScopeNodeId !== descendantScopeNodeId)
      || (record.depth > 0 && ancestorScopeNodeId === descendantScopeNodeId)
    ) {
      invalidAncestry("contains an invalid self relationship");
    }
    return Object.freeze({
      organizationId,
      ancestorScopeNodeId,
      descendantScopeNodeId,
      depth: record.depth,
    });
  });

  const keys = rows.map((row) => (
    `${row.ancestorScopeNodeId}\u0000${row.descendantScopeNodeId}`
  ));
  if (new Set(keys).size !== keys.length) {
    invalidAncestry("must not contain duplicate records");
  }

  const nodes = new Set<string>();
  for (const row of rows) {
    nodes.add(row.ancestorScopeNodeId);
    nodes.add(row.descendantScopeNodeId);
  }
  for (const node of nodes) {
    const selfRows = rows.filter((row) => (
      row.ancestorScopeNodeId === node
      && row.descendantScopeNodeId === node
      && row.depth === 0
    ));
    if (selfRows.length !== 1) {
      invalidAncestry("must contain one depth-zero self record per node");
    }
  }

  const descendantDepths = rows.map((row) => (
    `${row.descendantScopeNodeId}\u0000${row.depth}`
  ));
  if (new Set(descendantDepths).size !== descendantDepths.length) {
    invalidAncestry("contains more than one ancestor at the same depth");
  }

  for (const row of rows) {
    if (row.depth <= 1) {
      continue;
    }
    const continuous = rows.some((ancestorStep) => (
      ancestorStep.ancestorScopeNodeId === row.ancestorScopeNodeId
      && ancestorStep.depth === row.depth - 1
      && rows.some((childStep) => (
        childStep.ancestorScopeNodeId === ancestorStep.descendantScopeNodeId
        && childStep.descendantScopeNodeId === row.descendantScopeNodeId
        && childStep.depth === 1
      ))
    ));
    if (!continuous) {
      invalidAncestry("contains a discontinuous relationship");
    }
  }

  for (const ancestorSide of rows) {
    for (const descendantSide of rows) {
      if (
        ancestorSide.descendantScopeNodeId
        !== descendantSide.ancestorScopeNodeId
      ) {
        continue;
      }
      const composedDepth = ancestorSide.depth + descendantSide.depth;
      if (!rows.some((row) => (
        row.ancestorScopeNodeId === ancestorSide.ancestorScopeNodeId
        && row.descendantScopeNodeId === descendantSide.descendantScopeNodeId
        && row.depth === composedDepth
      ))) {
        invalidAncestry("is missing a transitive relationship");
      }
    }
  }

  return Object.freeze(rows);
}

function requireRequestedParent(
  organizationId: string,
  parentScopeNodeId: string | null,
  parent: ScopeNode | null,
): ScopeNode | null {
  if (parentScopeNodeId === null) {
    if (parent !== null) {
      throw scopeParentNotFound();
    }
    return null;
  }
  const requestedId = requireIdentifier(parentScopeNodeId);
  if (
    parent === null
    || parent.organizationId !== organizationId
    || parent.scopeNodeId !== requestedId
  ) {
    throw scopeParentNotFound();
  }
  return parent;
}

function references(
  organizationId: string,
  rows: readonly ScopeAncestryRecord[],
  select: (row: ScopeAncestryRecord) => string | null,
): readonly ScopeHierarchyReference[] {
  return Object.freeze(rows.flatMap((row) => {
    const scopeNodeId = select(row);
    return scopeNodeId === null
      ? []
      : [Object.freeze({ organizationId, scopeNodeId, depth: row.depth })];
  }).sort((left, right) => (
    left.depth - right.depth || left.scopeNodeId.localeCompare(right.scopeNodeId)
  )));
}

export function validateScopeCreateParent(
  input: ValidateScopeCreateParentInput,
): ScopeCreatePlan {
  const organizationId = requireIdentifier(input.organizationId);
  const scopeNodeId = requireIdentifier(input.scopeNodeId);
  const rows = copyAncestry(organizationId, input.ancestry);
  const parentScopeNodeId = input.parentScopeNodeId === null
    ? null
    : requireIdentifier(input.parentScopeNodeId);
  if (parentScopeNodeId === scopeNodeId) {
    throw scopeCycle();
  }
  const parent = requireRequestedParent(
    organizationId,
    parentScopeNodeId,
    input.parent,
  );

  if (rows.some((row) => (
    row.ancestorScopeNodeId === scopeNodeId
    || row.descendantScopeNodeId === scopeNodeId
  ))) {
    throw scopeCycle();
  }

  const parentRows = parent === null
    ? []
    : rows.filter((row) => row.descendantScopeNodeId === parent.scopeNodeId);
  if (parent !== null && parentRows.length === 0) {
    invalidAncestry("does not contain the requested parent");
  }
  const createRows = [
    Object.freeze({
      organizationId,
      ancestorScopeNodeId: scopeNodeId,
      descendantScopeNodeId: scopeNodeId,
      depth: 0,
    }),
    ...parentRows.map((row) => Object.freeze({
      organizationId,
      ancestorScopeNodeId: row.ancestorScopeNodeId,
      descendantScopeNodeId: scopeNodeId,
      depth: row.depth + 1,
    })),
  ];

  return Object.freeze({
    organizationId,
    scopeNodeId,
    parentScopeNodeId: parent?.scopeNodeId ?? null,
    ancestry: Object.freeze(createRows),
  });
}

export function validateScopeMove(input: ValidateScopeMoveInput): ScopeMovePlan {
  const organizationId = requireIdentifier(input.scope.organizationId);
  const scopeNodeId = requireIdentifier(input.scope.scopeNodeId);
  const rows = copyAncestry(organizationId, input.ancestry);
  const parent = requireRequestedParent(
    organizationId,
    input.newParentScopeNodeId,
    input.newParent,
  );

  const subtreeRows = rows.filter((row) => (
    row.ancestorScopeNodeId === scopeNodeId
  ));
  if (subtreeRows.length === 0) {
    invalidAncestry("does not contain the moved scope");
  }
  if (parent !== null && subtreeRows.some((row) => (
    row.descendantScopeNodeId === parent.scopeNodeId
  ))) {
    throw scopeCycle();
  }

  const parentRows = parent === null
    ? []
    : rows.filter((row) => row.descendantScopeNodeId === parent.scopeNodeId);
  if (parent !== null && parentRows.length === 0) {
    invalidAncestry("does not contain the requested parent");
  }

  return Object.freeze({
    organizationId,
    scopeNodeId,
    newParentScopeNodeId: parent?.scopeNodeId ?? null,
    idempotent: input.scope.parentScopeNodeId === (parent?.scopeNodeId ?? null),
    subtree: references(
      organizationId,
      subtreeRows,
      (row) => row.descendantScopeNodeId,
    ),
    newAncestors: references(
      organizationId,
      parentRows,
      (row) => row.ancestorScopeNodeId,
    ),
  });
}
