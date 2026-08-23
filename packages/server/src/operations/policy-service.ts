import type {
  LoadPolicyResolutionInput,
  PolicyAssignment,
  PolicyAssignmentRepository,
  PolicyOwnerReference,
  PublicPolicyRepository,
  TrustedOrganizationContext,
} from "@reserbase/core";

import {
  operationResult,
  organizationScope,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

export interface PolicyPutOverrideCommand {
  readonly assignment: PolicyAssignment;
  readonly idempotencyKey?: string;
}

export interface PolicyRemoveOverrideCommand {
  readonly owner: PolicyOwnerReference;
  readonly policyKey: string;
  readonly idempotencyKey?: string;
}

export interface PolicyService {
  readResolved(context: TrustedOrganizationContext, input: LoadPolicyResolutionInput): Promise<ReturnType<typeof operationResult>>;
  putOverride(context: TrustedOrganizationContext, input: PolicyPutOverrideCommand): Promise<ReturnType<typeof operationResult>>;
  removeOverride(context: TrustedOrganizationContext, input: PolicyRemoveOverrideCommand): Promise<ReturnType<typeof operationResult>>;
}

export function createPolicyService(config: Readonly<{
  queries: PublicPolicyRepository;
  mutations: PolicyAssignmentRepository;
  mutationSupport: OrganizationMutationSupport;
}>): PolicyService {
  return Object.freeze<PolicyService>({
    async readResolved(context, input) {
      return operationResult("VALUE", await config.queries.readResolved(
        organizationScope(context),
        input,
      ));
    },
    putOverride(context, input) {
      return config.mutationSupport.execute(context, {
        operationId: "policy.putOverride",
        idempotencyKey: input.idempotencyKey,
        requestValue: input.assignment,
        action: "policy.override.put",
        target: {
          type: `policy_${input.assignment.owner.kind.toLowerCase()}`,
          id: input.assignment.owner.ownerId,
        },
        category: "VALUE",
        run: () => config.mutations.put(context, input.assignment),
      });
    },
    removeOverride(context, input) {
      return config.mutationSupport.execute(context, {
        operationId: "policy.removeOverride",
        idempotencyKey: input.idempotencyKey,
        requestValue: { owner: input.owner, policyKey: input.policyKey },
        action: "policy.override.removed",
        target: {
          type: `policy_${input.owner.kind.toLowerCase()}`,
          id: input.owner.ownerId,
        },
        category: "EMPTY",
        run: () => config.mutations.remove(
          context,
          input.owner,
          input.policyKey,
        ),
      });
    },
  });
}
