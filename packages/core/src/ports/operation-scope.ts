import { snapshotPlainRecord } from "../internal/plain-data.js";
import type { AnonymousPrincipal, Principal } from "../principal.js";
import { requireIdentifier } from "../tenancy/write-input.js";
import {
  requireTrustedOrganizationId,
  type TrustedOrganizationContext,
} from "./organization-context.js";

const operationScopeBrand: unique symbol = Symbol("OperationScope");
const createdOperationScopes = new WeakSet<object>();
const MAX_REQUEST_ID_LENGTH = 255;

interface OperationScopeBase {
  readonly requestId: string;
  readonly [operationScopeBrand]: true;
}

export interface SystemOperationScope extends OperationScopeBase {
  readonly kind: "SYSTEM";
  readonly principal: Principal;
}

export interface OrganizationOperationScope extends OperationScopeBase {
  readonly kind: "ORGANIZATION";
  readonly organizationId: string;
  readonly principal: Principal | AnonymousPrincipal;
  readonly readAccess?: OrganizationReadAccess;
}

export type OrganizationReadAccess =
  | Readonly<{ kind: "OFFERING_AUDIENCE"; serviceOfferingId: string }>
  | Readonly<{ kind: "LINKED_CATALOG" }>
  | Readonly<{ kind: "MANAGER_SUBTREE"; permissionId: string }>;

export type OperationScope =
  | SystemOperationScope
  | OrganizationOperationScope;

export interface SystemOperationScopeInput {
  readonly principal: Principal;
  readonly requestId: string;
}

function invalidScope(reason: string): never {
  throw new TypeError(`Operation scope ${reason}.`);
}

function requireExactKeys(
  value: Readonly<Record<string, unknown>>,
  expected: readonly string[],
  label: string,
): void {
  const expectedKeys = new Set(expected);
  const keys = Object.keys(value);
  if (
    keys.length !== expected.length
    || keys.some((key) => !expectedKeys.has(key))
  ) {
    invalidScope(`${label} has invalid fields`);
  }
}

function snapshotRequestId(value: unknown): string {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > MAX_REQUEST_ID_LENGTH
  ) {
    invalidScope(
      `request identifier must contain 1 through ${MAX_REQUEST_ID_LENGTH} characters`,
    );
  }
  return value;
}

function snapshotPrincipal(
  value: unknown,
  anonymousAllowed: boolean,
): Principal | AnonymousPrincipal {
  const principal = snapshotPlainRecord(value, "Operation scope principal");
  if (principal.kind === "principal") {
    requireExactKeys(principal, ["kind", "principalId"], "principal");
    return Object.freeze({
      kind: "principal",
      principalId: requireIdentifier(principal.principalId),
    });
  }
  if (principal.kind === "anonymous" && anonymousAllowed) {
    requireExactKeys(principal, ["kind"], "principal");
    return Object.freeze({ kind: "anonymous" });
  }
  return invalidScope("principal is invalid");
}

function brandScope<T extends object>(scope: T): T {
  Object.defineProperty(scope, operationScopeBrand, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  });
  createdOperationScopes.add(scope);
  return Object.freeze(scope);
}

export function createSystemOperationScope(
  input: SystemOperationScopeInput,
): SystemOperationScope {
  const snapshot = snapshotPlainRecord(input, "System operation scope input");
  requireExactKeys(snapshot, ["principal", "requestId"], "system input");
  return brandScope({
    kind: "SYSTEM" as const,
    principal: snapshotPrincipal(snapshot.principal, false) as Principal,
    requestId: snapshotRequestId(snapshot.requestId),
  }) as SystemOperationScope;
}

export function createOrganizationOperationScope(
  context: TrustedOrganizationContext,
  readAccess?: OrganizationReadAccess,
): OrganizationOperationScope {
  const organizationId = requireTrustedOrganizationId(context);
  return brandScope({
    kind: "ORGANIZATION" as const,
    organizationId,
    principal: snapshotPrincipal(context.principal, true),
    requestId: snapshotRequestId(context.requestId),
    ...(readAccess === undefined ? {} : { readAccess: Object.freeze({ ...readAccess }) }),
  }) as OrganizationOperationScope;
}

export function requireCreatedOperationScope<T extends OperationScope>(
  value: T,
): T {
  if (
    typeof value !== "object"
    || value === null
    || !createdOperationScopes.has(value)
  ) {
    throw new TypeError(
      "Operation scope must be created by its operation scope factory.",
    );
  }
  return value;
}
