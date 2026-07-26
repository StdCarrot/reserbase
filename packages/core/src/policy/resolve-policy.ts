import { StableError } from "../errors.js";
import {
  snapshotPlainArray,
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import { requireIdentifier, requirePolicyKey } from "../tenancy/write-input.js";
import {
  createInheritedValue,
  createPolicyOwnerReference,
  type InheritedValue,
  type JsonCompatibleValue,
  type PolicyAssignment,
  type PolicyOwnerKind,
} from "./inherited-value.js";

export interface PolicyResolutionScope {
  readonly organizationId: string;
  readonly scopeNodeId: string;
  readonly depth: number;
  readonly assignment: PolicyAssignment | null;
}

export interface ResolveInheritedPolicyInput {
  readonly policyKey: string;
  readonly organizationAssignment: PolicyAssignment | null;
  readonly scopeChain: readonly PolicyResolutionScope[];
  readonly resourceAssignment?: PolicyAssignment | null;
  readonly offeringAssignment?: PolicyAssignment | null;
}

export interface ResolvedPolicySource {
  readonly ownerKind: PolicyOwnerKind;
  readonly ownerId: string;
}

export type ResolvedInheritedPolicy =
  | Readonly<{
      policyKey: string;
      state: "VALUE";
      value: JsonCompatibleValue;
      source: ResolvedPolicySource;
    }>
  | Readonly<{
      policyKey: string;
      state: "DISABLED" | "UNLIMITED";
      source: ResolvedPolicySource;
    }>;

interface ValidatedAssignment {
  readonly owner: ReturnType<typeof createPolicyOwnerReference>;
  readonly policyKey: string;
  readonly value: InheritedValue<JsonCompatibleValue>;
}

function invalidScopeChain(reason: string): never {
  throw new TypeError(`Policy scope chain ${reason}.`);
}

function validateAssignment(input: PolicyAssignment): ValidatedAssignment {
  const snapshot = snapshotPlainRecord(input, "Policy assignment");
  const validateValue = createInheritedValue as (
    input: object,
  ) => InheritedValue<JsonCompatibleValue>;
  return Object.freeze({
    owner: createPolicyOwnerReference(
      snapshot.owner as PolicyAssignment["owner"],
    ),
    policyKey: requirePolicyKey(snapshot.policyKey),
    value: validateValue(snapshot.value as object),
  });
}

function requireAssignmentPosition(
  assignment: ValidatedAssignment,
  expected: Readonly<{
    organizationId: string;
    ownerKind: PolicyOwnerKind;
    ownerId: string;
    policyKey: string;
  }>,
): void {
  if (
    assignment.owner.organizationId !== expected.organizationId
    || assignment.owner.kind !== expected.ownerKind
    || assignment.owner.ownerId !== expected.ownerId
    || assignment.policyKey !== expected.policyKey
  ) {
    throw new TypeError("Policy assignment does not match its resolution position.");
  }
}

function resolved(
  policyKey: string,
  assignment: ValidatedAssignment,
): ResolvedInheritedPolicy | undefined {
  if (assignment.value.state === "INHERIT") {
    return undefined;
  }
  const source = Object.freeze({
    ownerKind: assignment.owner.kind,
    ownerId: assignment.owner.ownerId,
  });
  if (assignment.value.state === "VALUE") {
    return Object.freeze({
      policyKey,
      state: "VALUE",
      value: assignment.value.value,
      source,
    });
  }
  return Object.freeze({
    policyKey,
    state: assignment.value.state,
    source,
  });
}

function unresolved(): StableError {
  return new StableError(
    "POLICY_VALUE_UNRESOLVED",
    "The policy does not have an effective value.",
  );
}

export function resolveInheritedPolicy(
  input: ResolveInheritedPolicyInput,
): ResolvedInheritedPolicy {
  const snapshot = snapshotPlainRecord(input, "Policy resolution input");
  const policyKey = requirePolicyKey(snapshot.policyKey);
  const resourceInput = snapshot.resourceAssignment;
  const offeringInput = snapshot.offeringAssignment;
  const hasResource = resourceInput !== null && resourceInput !== undefined;
  const hasOffering = offeringInput !== null && offeringInput !== undefined;
  if (hasResource && hasOffering) {
    throw new TypeError("Policy resolution accepts at most one local policy owner.");
  }

  const organizationAssignment = snapshot.organizationAssignment === null
    ? null
    : validateAssignment(snapshot.organizationAssignment as PolicyAssignment);
  const scopeInputs = snapshotPlainArray(
    snapshot.scopeChain,
    "Policy scope chain",
  );
  const firstScope = scopeInputs.length === 0
    ? null
    : snapshotPlainRecord(scopeInputs[0], "Policy scope chain entry");
  const localInput = hasResource ? resourceInput : offeringInput;
  const localAssignment = localInput === null || localInput === undefined
    ? null
    : validateAssignment(localInput as PolicyAssignment);
  const organizationId = organizationAssignment === null
    ? firstScope === null
      ? localAssignment?.owner.organizationId
      : requireIdentifier(firstScope.organizationId)
    : requireIdentifier(organizationAssignment.owner.organizationId);
  if (organizationId === undefined) {
    throw unresolved();
  }

  if (organizationAssignment !== null) {
    requireAssignmentPosition(organizationAssignment, {
      organizationId,
      ownerKind: "ORGANIZATION",
      ownerId: organizationId,
      policyKey,
    });
  }

  let result = organizationAssignment === null
    ? undefined
    : resolved(policyKey, organizationAssignment);
  const scopeNodeIds = new Set<string>();
  for (let index = 0; index < scopeInputs.length; index += 1) {
    const scopeSnapshot = snapshotPlainRecord(
      scopeInputs[index],
      "Policy scope chain entry",
    );
    const scopeOrganizationId = requireIdentifier(scopeSnapshot.organizationId);
    const scopeNodeId = requireIdentifier(scopeSnapshot.scopeNodeId);
    if (scopeOrganizationId !== organizationId) {
      invalidScopeChain("must remain inside one organization");
    }
    if (scopeSnapshot.depth !== index) {
      invalidScopeChain("must be ordered and continuous from depth zero");
    }
    if (scopeNodeIds.has(scopeNodeId)) {
      invalidScopeChain("must not contain duplicate scopes");
    }
    scopeNodeIds.add(scopeNodeId);

    if (scopeSnapshot.assignment !== null) {
      const assignment = validateAssignment(
        scopeSnapshot.assignment as PolicyAssignment,
      );
      requireAssignmentPosition(assignment, {
        organizationId,
        ownerKind: "SCOPE",
        ownerId: scopeNodeId,
        policyKey,
      });
      result = resolved(policyKey, assignment) ?? result;
    }
  }

  if (localAssignment !== null) {
    requireAssignmentPosition(localAssignment, {
      organizationId,
      ownerKind: hasResource ? "RESOURCE" : "OFFERING",
      ownerId: localAssignment.owner.ownerId,
      policyKey,
    });
    result = resolved(policyKey, localAssignment) ?? result;
  }

  if (result === undefined) {
    throw unresolved();
  }
  return result;
}
