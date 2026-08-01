import {
  StableError,
  createAuditAppendInput,
  requireTrustedOrganizationId,
  type AuditAppendInput,
  type AuditEntry,
  type AuditStore,
  type TrustedOrganizationContext,
} from "@reserbase/core";

export interface AuditService {
  append(
    context: TrustedOrganizationContext,
    input: AuditAppendInput,
  ): Promise<AuditEntry>;
  list(context: TrustedOrganizationContext): Promise<readonly AuditEntry[]>;
}

function requireAuthenticated(context: TrustedOrganizationContext): void {
  requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw new StableError(
      "AUTHENTICATED_PRINCIPAL_REQUIRED",
      "An authenticated principal is required.",
    );
  }
}

export function createAuditService(
  config: Readonly<{ store: AuditStore }>,
): AuditService {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.store !== "object"
    || config.store === null
    || typeof config.store.append !== "function"
    || typeof config.store.list !== "function"
  ) {
    throw new TypeError("Audit service configuration is invalid.");
  }
  const store = config.store;
  return Object.freeze<AuditService>({
    async append(context, input) {
      requireAuthenticated(context);
      return store.append(context, createAuditAppendInput(input));
    },
    async list(context) {
      requireTrustedOrganizationId(context);
      return store.list(context);
    },
  });
}
