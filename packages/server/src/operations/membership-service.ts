import type {
  CreateOrganizationMembershipInput,
  OrganizationMembershipRepository,
  PublicCursorQuery,
  PublicMembershipRepository,
  TrustedOrganizationContext,
  UpdateOrganizationMembershipInput,
} from "@reserbase/core";

import {
  operationResult,
  organizationScope,
  tenantRecordNotFound,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

export interface MembershipCreateCommand extends CreateOrganizationMembershipInput {
  readonly idempotencyKey?: string;
}

export interface MembershipUpdateCommand extends UpdateOrganizationMembershipInput {
  readonly membershipId: string;
  readonly idempotencyKey?: string;
}

export interface MembershipDeactivateCommand {
  readonly membershipId: string;
  readonly idempotencyKey?: string;
}

export interface MembershipService {
  list(context: TrustedOrganizationContext, query: PublicCursorQuery): Promise<ReturnType<typeof operationResult>>;
  read(context: TrustedOrganizationContext, membershipId: string): Promise<ReturnType<typeof operationResult>>;
  create(context: TrustedOrganizationContext, input: MembershipCreateCommand): Promise<ReturnType<typeof operationResult>>;
  update(context: TrustedOrganizationContext, input: MembershipUpdateCommand): Promise<ReturnType<typeof operationResult>>;
  deactivate(context: TrustedOrganizationContext, input: MembershipDeactivateCommand): Promise<ReturnType<typeof operationResult>>;
}

function membershipAudit(membership: Readonly<{
  roles: readonly string[];
  assignedScopeNodeIds: readonly string[];
  permissionIds: readonly string[];
  state: string;
}>) {
  return {
    roles: membership.roles,
    assignedScopeNodeIds: membership.assignedScopeNodeIds.slice(0, 16),
    assignedScopeCount: membership.assignedScopeNodeIds.length,
    permissionIds: membership.permissionIds.slice(0, 16),
    permissionCount: membership.permissionIds.length,
    state: membership.state,
  };
}

export function createMembershipService(config: Readonly<{
  queries: PublicMembershipRepository;
  mutations: OrganizationMembershipRepository;
  mutationSupport: OrganizationMutationSupport;
}>): MembershipService {
  return Object.freeze<MembershipService>({
    async list(context, query) {
      return operationResult(
        "VALUE",
        await config.queries.list(organizationScope(context), query),
      );
    },
    async read(context, membershipId) {
      const value = await config.queries.findById(
        organizationScope(context),
        membershipId,
      );
      if (value === null) throw tenantRecordNotFound();
      return operationResult("VALUE", value);
    },
    create(context, input) {
      const { idempotencyKey: _, ...createInput } = input;
      return config.mutationSupport.execute(context, {
        operationId: "membership.create",
        idempotencyKey: input.idempotencyKey,
        requestValue: createInput,
        action: "membership.created",
        auditChange: membershipAudit,
        target: { type: "membership", id: input.membershipId },
        category: "CREATED",
        run: () => config.mutations.insert(context, createInput, true),
      });
    },
    update(context, input) {
      const updateInput = {
        roles: input.roles,
        assignedScopeNodeIds: input.assignedScopeNodeIds,
        permissionIds: input.permissionIds,
      };
      return config.mutationSupport.execute(context, {
        operationId: "membership.update",
        idempotencyKey: input.idempotencyKey,
        requestValue: { membershipId: input.membershipId, ...updateInput },
        action: "membership.updated",
        auditChange: membershipAudit,
        target: { type: "membership", id: input.membershipId },
        category: "VALUE",
        run: () => config.mutations.update(
          context,
          input.membershipId,
          updateInput,
          true,
        ),
      });
    },
    deactivate(context, input) {
      return config.mutationSupport.execute(context, {
        operationId: "membership.deactivate",
        idempotencyKey: input.idempotencyKey,
        requestValue: input,
        action: "membership.deactivated",
        auditChange: membershipAudit,
        target: { type: "membership", id: input.membershipId },
        category: "EMPTY",
        run: () => config.mutations.deactivate(context, input.membershipId, true),
      });
    },
  });
}
