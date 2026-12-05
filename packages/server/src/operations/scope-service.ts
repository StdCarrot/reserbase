import type {
  CreateScopeInput,
  PublicCursorQuery,
  PublicScopeRepository,
  ScopeHierarchyRepository,
  ScopeRepository,
  TrustedOrganizationContext,
} from "@reserbase/core";

import {
  operationResult,
  organizationScope,
  tenantRecordNotFound,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

export interface ScopeCreateCommand extends CreateScopeInput {
  readonly idempotencyKey?: string;
}

export interface ScopeUpdateCommand {
  readonly scopeNodeId: string;
  readonly displayName?: string;
  readonly state?: "ACTIVE" | "INACTIVE";
  readonly idempotencyKey?: string;
}

export interface ScopeMoveCommand {
  readonly scopeNodeId: string;
  readonly newParentScopeNodeId: string | null;
  readonly idempotencyKey?: string;
}

export interface ScopeDeactivateCommand {
  readonly scopeNodeId: string;
  readonly idempotencyKey?: string;
}

export interface ScopeService {
  list(context: TrustedOrganizationContext, query: PublicCursorQuery): Promise<ReturnType<typeof operationResult>>;
  read(context: TrustedOrganizationContext, scopeNodeId: string): Promise<ReturnType<typeof operationResult>>;
  create(context: TrustedOrganizationContext, input: ScopeCreateCommand): Promise<ReturnType<typeof operationResult>>;
  update(context: TrustedOrganizationContext, input: ScopeUpdateCommand): Promise<ReturnType<typeof operationResult>>;
  move(context: TrustedOrganizationContext, input: ScopeMoveCommand): Promise<ReturnType<typeof operationResult>>;
  deactivate(context: TrustedOrganizationContext, input: ScopeDeactivateCommand): Promise<ReturnType<typeof operationResult>>;
}

function scopeAudit(scope: Readonly<{ parentScopeNodeId: string | null; state: string }>) {
  return { parentScopeNodeId: scope.parentScopeNodeId, state: scope.state };
}

export function createScopeService(config: Readonly<{
  queries: PublicScopeRepository;
  records: ScopeRepository;
  hierarchy: ScopeHierarchyRepository;
  mutationSupport: OrganizationMutationSupport;
}>): ScopeService {
  return Object.freeze<ScopeService>({
    async list(context, query) {
      return operationResult(
        "VALUE",
        await config.queries.list(organizationScope(context), query),
      );
    },
    async read(context, scopeNodeId) {
      const value = await config.queries.findById(
        organizationScope(context),
        scopeNodeId,
      );
      if (value === null) throw tenantRecordNotFound();
      return operationResult("VALUE", value);
    },
    create(context, input) {
      const { idempotencyKey: _, ...createInput } = input;
      return config.mutationSupport.execute(context, {
        operationId: "scope.create",
        idempotencyKey: input.idempotencyKey,
        requestValue: createInput,
        action: "scope.created",
        auditChange: scopeAudit,
        target: { type: "scope", id: input.scopeNodeId },
        category: "CREATED",
        run: () => config.hierarchy.createScope(context, createInput, true),
      });
    },
    update(context, input) {
      return config.mutationSupport.execute(context, {
        operationId: "scope.update",
        idempotencyKey: input.idempotencyKey,
        requestValue: input,
        action: "scope.updated",
        auditChange: scopeAudit,
        target: { type: "scope", id: input.scopeNodeId },
        category: "VALUE",
        run: () => config.records.updateDetails(context, input.scopeNodeId, {
          ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
          ...(input.state === undefined ? {} : { state: input.state }),
        }),
      });
    },
    move(context, input) {
      return config.mutationSupport.execute(context, {
        operationId: "scope.move",
        idempotencyKey: input.idempotencyKey,
        requestValue: input,
        action: "scope.moved",
        auditChange: scopeAudit,
        target: { type: "scope", id: input.scopeNodeId },
        category: "VALUE",
        run: () => config.hierarchy.moveScope(
          context,
          input.scopeNodeId,
          input.newParentScopeNodeId,
          true,
        ),
      });
    },
    deactivate(context, input) {
      return config.mutationSupport.execute(context, {
        operationId: "scope.deactivate",
        idempotencyKey: input.idempotencyKey,
        requestValue: input,
        action: "scope.deactivated",
        auditChange: scopeAudit,
        target: { type: "scope", id: input.scopeNodeId },
        category: "EMPTY",
        run: () => config.records.updateDetails(context, input.scopeNodeId, {
          state: "INACTIVE",
        }),
      });
    },
  });
}
