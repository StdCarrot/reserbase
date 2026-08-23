import { randomUUID } from "node:crypto";

import {
  createAuditAppendInput,
  requireCreatedOperationScope,
  type SystemAuditEntry,
  type SystemAuditStore,
  type SystemOperationScope,
} from "@reserbase/core";

export interface SystemAuditMutationInput {
  readonly action: string;
  readonly target: Readonly<{ type: string; id: string }>;
  readonly changeSummary: Readonly<Record<string, unknown>>;
}

export interface SystemAuditService {
  append(
    scope: SystemOperationScope,
    input: SystemAuditMutationInput,
  ): Promise<SystemAuditEntry>;
}

export function createSystemAuditService(config: Readonly<{
  store: SystemAuditStore;
}>): SystemAuditService {
  if (typeof config.store?.append !== "function") {
    throw new TypeError("System audit service configuration is invalid.");
  }
  return Object.freeze<SystemAuditService>({
    append(suppliedScope, input) {
      const scope = requireCreatedOperationScope(suppliedScope);
      if (scope.kind !== "SYSTEM") {
        throw new TypeError("System audit requires a system operation scope.");
      }
      return config.store.append(scope, createAuditAppendInput({
        auditEntryId: randomUUID(),
        action: input.action,
        target: input.target,
        changeSummary: input.changeSummary,
      }));
    },
  });
}
