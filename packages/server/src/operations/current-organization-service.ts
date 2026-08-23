import type {
  CurrentOrganizationRepository,
  PublicCurrentOrganizationRepository,
  TrustedOrganizationContext,
  UpdateOrganizationInput,
} from "@reserbase/core";

import {
  operationResult,
  organizationScope,
  tenantRecordNotFound,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

export interface CurrentOrganizationUpdateCommand extends UpdateOrganizationInput {
  readonly idempotencyKey?: string;
}

export interface CurrentOrganizationService {
  read(context: TrustedOrganizationContext): ReturnType<typeof operationResult> | Promise<ReturnType<typeof operationResult>>;
  update(
    context: TrustedOrganizationContext,
    input: CurrentOrganizationUpdateCommand,
  ): Promise<ReturnType<typeof operationResult>>;
}

export function createCurrentOrganizationService(config: Readonly<{
  queries: PublicCurrentOrganizationRepository;
  mutations: CurrentOrganizationRepository;
  mutationSupport: OrganizationMutationSupport;
}>): CurrentOrganizationService {
  return Object.freeze<CurrentOrganizationService>({
    async read(context) {
      const organization = await config.queries.findCurrent(
        organizationScope(context),
      );
      if (organization === null) {
        throw tenantRecordNotFound();
      }
      return operationResult("VALUE", organization);
    },

    update(context, input) {
      return config.mutationSupport.execute(context, {
        operationId: "organization.update",
        idempotencyKey: input.idempotencyKey,
        requestValue: { displayName: input.displayName },
        action: "organization.updated",
        target: { type: "organization", id: context.organizationId },
        category: "VALUE",
        run: () => config.mutations.updateCurrent(context, {
          displayName: input.displayName,
        }),
      });
    },
  });
}
