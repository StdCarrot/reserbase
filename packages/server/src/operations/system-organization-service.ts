import {
  requireCreatedOperationScope,
  type CreateOrganizationInput,
  type PublicCursorQuery,
  type PublicSystemOrganizationRepository,
  type SystemOperationScope,
  type SystemOrganizationRepository,
  type UpdateOrganizationInput,
} from "@reserbase/core";

import type { SystemAuditService } from "../audit/system-audit-service.js";
import {
  operationResult,
  systemRecordNotFound,
} from "./operation-service-support.js";
import type { PublicMutationExecutor } from "./public-mutation-executor.js";

export interface SystemOrganizationCreateCommand extends CreateOrganizationInput {
  readonly idempotencyKey?: string;
}

export interface SystemOrganizationUpdateCommand extends UpdateOrganizationInput {
  readonly organizationId: string;
  readonly idempotencyKey?: string;
}

export interface SystemOrganizationDeactivateCommand {
  readonly organizationId: string;
  readonly idempotencyKey?: string;
}

export interface SystemOrganizationService {
  list(scope: SystemOperationScope, query: PublicCursorQuery): Promise<ReturnType<typeof operationResult>>;
  read(scope: SystemOperationScope, organizationId: string): Promise<ReturnType<typeof operationResult>>;
  create(scope: SystemOperationScope, input: SystemOrganizationCreateCommand): Promise<ReturnType<typeof operationResult>>;
  update(scope: SystemOperationScope, input: SystemOrganizationUpdateCommand): Promise<ReturnType<typeof operationResult>>;
  deactivate(scope: SystemOperationScope, input: SystemOrganizationDeactivateCommand): Promise<ReturnType<typeof operationResult>>;
}

function requireSystemScope(scope: SystemOperationScope): SystemOperationScope {
  const created = requireCreatedOperationScope(scope);
  if (created.kind !== "SYSTEM") {
    throw new TypeError("System organization service requires a system scope.");
  }
  return created;
}

export function createSystemOrganizationService(config: Readonly<{
  queries: PublicSystemOrganizationRepository;
  mutations: SystemOrganizationRepository;
  mutationExecutor: PublicMutationExecutor;
  audit: SystemAuditService;
}>): SystemOrganizationService {
  return Object.freeze<SystemOrganizationService>({
    async list(suppliedScope, query) {
      const scope = requireSystemScope(suppliedScope);
      return operationResult("VALUE", await config.queries.list(scope, query));
    },
    async read(suppliedScope, organizationId) {
      const scope = requireSystemScope(suppliedScope);
      const organization = await config.queries.findById(scope, organizationId);
      if (organization === null) throw systemRecordNotFound();
      return operationResult("VALUE", organization);
    },
    create(suppliedScope, input) {
      const scope = requireSystemScope(suppliedScope);
      const { idempotencyKey: _, ...createInput } = input;
      return config.mutationExecutor.execute(scope, {
        operationId: "systemOrganization.create",
        idempotencyKey: input.idempotencyKey,
        requestValue: createInput,
        run: async () => {
          const organization = await config.mutations.insert(createInput);
          await config.audit.append(scope, {
            action: "system_organization.created",
            target: { type: "organization", id: organization.organizationId },
            changeSummary: { state: organization.state },
          });
          return { category: "CREATED", payload: organization };
        },
      });
    },
    update(suppliedScope, input) {
      const scope = requireSystemScope(suppliedScope);
      return config.mutationExecutor.execute(scope, {
        operationId: "systemOrganization.update",
        idempotencyKey: input.idempotencyKey,
        requestValue: {
          organizationId: input.organizationId,
          displayName: input.displayName,
        },
        run: async () => {
          const organization = await config.mutations.update(
            input.organizationId,
            { displayName: input.displayName },
          );
          await config.audit.append(scope, {
            action: "system_organization.updated",
            target: { type: "organization", id: organization.organizationId },
            changeSummary: { state: organization.state },
          });
          return { category: "VALUE", payload: organization };
        },
      });
    },
    deactivate(suppliedScope, input) {
      const scope = requireSystemScope(suppliedScope);
      return config.mutationExecutor.execute(scope, {
        operationId: "systemOrganization.deactivate",
        idempotencyKey: input.idempotencyKey,
        requestValue: { organizationId: input.organizationId },
        run: async () => {
          await config.mutations.deactivate(input.organizationId);
          await config.audit.append(scope, {
            action: "system_organization.deactivated",
            target: { type: "organization", id: input.organizationId },
            changeSummary: { state: "INACTIVE" },
          });
          return { category: "EMPTY", payload: null };
        },
      });
    },
  });
}
