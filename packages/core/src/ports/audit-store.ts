import {
  snapshotPlainRecord,
} from "../internal/plain-data.js";
import { rejectSensitiveJsonKeys } from "../internal/sensitive-json.js";
import {
  createInheritedValue,
  type JsonCompatibleValue,
} from "../policy/inherited-value.js";
import { requireIdentifier } from "../tenancy/write-input.js";
import type { TrustedOrganizationContext } from "./organization-context.js";

const MAX_ACTION_LENGTH = 128;
const MAX_TARGET_TYPE_LENGTH = 128;
export interface AuditTarget {
  readonly type: string;
  readonly id: string;
}

export interface AuditAppendInput {
  readonly auditEntryId: string;
  readonly action: string;
  readonly target: AuditTarget;
  readonly changeSummary: Readonly<Record<string, unknown>>;
}

export interface AuditEntry extends AuditAppendInput {
  readonly organizationId: string;
  readonly actorPrincipalId: string;
  readonly requestId: string;
  readonly timestamp: string;
}

export interface AuditStore {
  append(
    context: TrustedOrganizationContext,
    input: AuditAppendInput,
  ): Promise<AuditEntry>;
  list(context: TrustedOrganizationContext): Promise<readonly AuditEntry[]>;
}

function requireExactKeys(
  snapshot: Readonly<Record<string, unknown>>,
  expected: readonly string[],
  label: string,
): void {
  const expectedKeys = new Set(expected);
  if (
    Object.keys(snapshot).length !== expected.length
    || Object.keys(snapshot).some((key) => !expectedKeys.has(key))
  ) {
    throw new TypeError(`${label} has invalid fields.`);
  }
}

function requireBoundedText(
  value: unknown,
  label: string,
  maximumLength: number,
): string {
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

function cloneBoundedJson(value: unknown): JsonCompatibleValue {
  const validate = createInheritedValue as (input: object) => Readonly<{
    state: "VALUE";
    value: JsonCompatibleValue;
  }>;
  return validate({ state: "VALUE", value }).value;
}

export function createAuditAppendInput(
  input: AuditAppendInput,
): AuditAppendInput {
  const snapshot = snapshotPlainRecord(input, "Audit append input");
  requireExactKeys(
    snapshot,
    ["auditEntryId", "action", "target", "changeSummary"],
    "Audit append input",
  );
  const target = snapshotPlainRecord(snapshot.target, "Audit target");
  requireExactKeys(target, ["type", "id"], "Audit target");
  const summary = snapshotPlainRecord(
    snapshot.changeSummary,
    "Audit change summary",
  );
  const changeSummary = cloneBoundedJson(summary);
  if (
    changeSummary === null
    || Array.isArray(changeSummary)
    || typeof changeSummary !== "object"
  ) {
    throw new TypeError("Audit change summary must be an object.");
  }
  rejectSensitiveJsonKeys(changeSummary, "Audit change summary");

  return Object.freeze({
    auditEntryId: requireIdentifier(snapshot.auditEntryId),
    action: requireBoundedText(
      snapshot.action,
      "Audit action",
      MAX_ACTION_LENGTH,
    ),
    target: Object.freeze({
      type: requireBoundedText(
        target.type,
        "Audit target type",
        MAX_TARGET_TYPE_LENGTH,
      ),
      id: requireIdentifier(target.id),
    }),
    changeSummary: changeSummary as Readonly<Record<string, unknown>>,
  });
}
