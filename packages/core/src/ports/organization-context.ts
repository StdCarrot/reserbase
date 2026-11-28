import { StableError } from "../errors.js";
import { snapshotPlainRecord } from "../internal/plain-data.js";
import type { AnonymousPrincipal, Principal } from "../principal.js";
import type { ReserbaseRequestContext, ResolvedPermission } from "../request-context.js";
import { requireIdentifier } from "../tenancy/write-input.js";

const trustedOrganizationContextBrand: unique symbol = Symbol(
  "TrustedOrganizationContext",
);
const trustedOrganizationContexts = new WeakSet<object>();

export interface TrustedOrganizationContext {
  readonly organizationId: string;
  readonly principal: Principal | AnonymousPrincipal;
  readonly requestId: string;
  readonly permissions: readonly ResolvedPermission[];
  readonly [trustedOrganizationContextBrand]: true;
}

function contextRequired(): StableError {
  return new StableError(
    "ORGANIZATION_CONTEXT_REQUIRED",
    "An active organization context is required.",
  );
}

function requireContextText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  return value;
}

function snapshotPrincipal(value: unknown): Principal | AnonymousPrincipal {
  const snapshot = snapshotPlainRecord(value, "Request principal");
  if (snapshot.kind === "anonymous") {
    return Object.freeze({ kind: "anonymous" });
  }
  if (snapshot.kind === "principal") {
    return Object.freeze({
      kind: "principal",
      principalId: requireContextText(
        snapshot.principalId,
        "Principal identifier",
      ),
    });
  }
  throw new TypeError("Request principal kind is invalid.");
}

export function requireOrganizationContext(
  requestContext: ReserbaseRequestContext,
): TrustedOrganizationContext {
  const snapshot = snapshotPlainRecord(requestContext, "ReserbaseRequestContext");
  if (snapshot.organizationId === undefined) {
    throw contextRequired();
  }

  const context = {
    organizationId: requireIdentifier(snapshot.organizationId),
    principal: snapshotPrincipal(snapshot.principal),
    requestId: requireContextText(snapshot.requestId, "Request identifier"),
  };
  Object.defineProperty(context, trustedOrganizationContextBrand, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  });
  Object.defineProperty(context, "permissions", {
    value: Object.freeze(requestContext.permissions.map(({ permissionId }) => Object.freeze({ permissionId }))),
  });
  trustedOrganizationContexts.add(context);
  return Object.freeze(context) as TrustedOrganizationContext;
}

export function requireTrustedOrganizationId(
  context: TrustedOrganizationContext,
): string {
  if (typeof context !== "object" || context === null) {
    throw contextRequired();
  }
  if (!trustedOrganizationContexts.has(context)) {
    throw contextRequired();
  }
  return requireIdentifier(context.organizationId);
}
