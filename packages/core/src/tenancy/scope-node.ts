import { snapshotPlainRecord } from "../internal/plain-data.js";

export type ScopeNodeKind = "REGION" | "LOCATION" | "VIRTUAL";
export type ScopeNodeState = "ACTIVE" | "INACTIVE";

export interface ScopeNode {
  readonly scopeNodeId: string;
  readonly organizationId: string;
  readonly displayName: string;
  readonly kind: ScopeNodeKind;
  readonly parentScopeNodeId: string | null;
  readonly state: ScopeNodeState;
}

function requireText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string.`);
  }
}

export function createScopeNode(input: ScopeNode): ScopeNode {
  const snapshot = snapshotPlainRecord(input, "ScopeNode");
  const {
    scopeNodeId,
    organizationId,
    displayName,
    kind,
    parentScopeNodeId,
    state,
  } = snapshot;
  requireText(scopeNodeId, "scopeNodeId");
  requireText(organizationId, "organizationId");
  requireText(displayName, "displayName");
  if (parentScopeNodeId !== null) {
    requireText(parentScopeNodeId, "parentScopeNodeId");
  }
  if (kind !== "REGION" && kind !== "LOCATION" && kind !== "VIRTUAL") {
    throw new TypeError("kind must be REGION, LOCATION, or VIRTUAL.");
  }
  if (state !== "ACTIVE" && state !== "INACTIVE") {
    throw new TypeError("state must be ACTIVE or INACTIVE.");
  }

  return Object.freeze({
    scopeNodeId,
    organizationId,
    displayName,
    kind,
    parentScopeNodeId,
    state,
  });
}
