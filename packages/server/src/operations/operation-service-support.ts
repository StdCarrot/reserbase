import { randomUUID } from "node:crypto";

import {
  StableError,
  createApplicationResult,
  createAuditAppendInput,
  createOrganizationOperationScope,
  requireTrustedOrganizationId,
  type ApplicationResult,
  type ApplicationResultCategory,
  type AuditStore,
  type OrganizationOperationScope,
  type TrustedOrganizationContext,
} from "@reserbase/core";

import type { CoreOperationId } from "./core-operation-catalog.js";
import type { PublicMutationExecutor } from "./public-mutation-executor.js";

export function organizationScope(
  context: TrustedOrganizationContext,
): OrganizationOperationScope {
  requireTrustedOrganizationId(context);
  return createOrganizationOperationScope(context);
}

export function operationResult(
  category: ApplicationResultCategory,
  payload: unknown,
): ApplicationResult {
  return createApplicationResult({ category, payload });
}

export function tenantRecordNotFound(): StableError {
  return new StableError(
    "TENANT_RECORD_NOT_FOUND",
    "The requested record was not found.",
  );
}

export function systemRecordNotFound(): StableError {
  return new StableError(
    "SYSTEM_RECORD_NOT_FOUND",
    "The requested record was not found.",
  );
}

export interface OrganizationMutationInput {
  readonly operationId: CoreOperationId;
  readonly idempotencyKey: string | undefined;
  readonly requestValue: unknown;
  readonly action: string;
  readonly target: Readonly<{ type: string; id: string }>;
  readonly category: ApplicationResultCategory;
  readonly run: () => Promise<unknown>;
}

export interface OrganizationMutationSupport {
  execute(
    context: TrustedOrganizationContext,
    input: OrganizationMutationInput,
  ): Promise<ApplicationResult>;
}

export function createOrganizationMutationSupport(config: Readonly<{
  audit: AuditStore;
  executor: PublicMutationExecutor;
}>): OrganizationMutationSupport {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.audit?.append !== "function"
    || typeof config.executor?.execute !== "function"
  ) {
    throw new TypeError("Organization mutation support configuration is invalid.");
  }
  return Object.freeze<OrganizationMutationSupport>({
    execute(context, input) {
      const scope = organizationScope(context);
      return config.executor.execute(scope, {
        operationId: input.operationId,
        idempotencyKey: input.idempotencyKey,
        requestValue: input.requestValue,
        run: async () => {
          const value = await input.run();
          await config.audit.append(context, createAuditAppendInput({
            auditEntryId: randomUUID(),
            action: input.action,
            target: input.target,
            changeSummary: { operationId: input.operationId },
          }));
          return {
            category: input.category,
            payload: input.category === "EMPTY" ? null : value,
          };
        },
      });
    },
  });
}
