import type {
  PublicCursorQuery,
  PublicOccurrenceCreateInput,
  PublicOccurrenceRepository,
  PublicOccurrenceUpdateInput,
  TrustedOrganizationContext,
} from "@reserbase/core";

import {
  operationResult,
  organizationScope,
  tenantRecordNotFound,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

export interface OccurrenceCreateCommand extends PublicOccurrenceCreateInput {
  readonly idempotencyKey?: string;
}

export interface OccurrenceUpdateCommand extends PublicOccurrenceUpdateInput {
  readonly occurrenceId: string;
  readonly idempotencyKey?: string;
}

export interface OccurrenceDeactivateCommand {
  readonly occurrenceId: string;
  readonly idempotencyKey?: string;
}

export interface OccurrenceService {
  list(context: TrustedOrganizationContext, query: PublicCursorQuery): Promise<ReturnType<typeof operationResult>>;
  read(context: TrustedOrganizationContext, occurrenceId: string): Promise<ReturnType<typeof operationResult>>;
  create(context: TrustedOrganizationContext, input: OccurrenceCreateCommand): Promise<ReturnType<typeof operationResult>>;
  update(context: TrustedOrganizationContext, input: OccurrenceUpdateCommand): Promise<ReturnType<typeof operationResult>>;
  deactivate(context: TrustedOrganizationContext, input: OccurrenceDeactivateCommand): Promise<ReturnType<typeof operationResult>>;
}

export function createOccurrenceService(config: Readonly<{
  repository: PublicOccurrenceRepository;
  mutationSupport: OrganizationMutationSupport;
}>): OccurrenceService {
  return Object.freeze<OccurrenceService>({
    async list(context, query) {
      return operationResult(
        "VALUE",
        await config.repository.list(organizationScope(context), query),
      );
    },
    async read(context, occurrenceId) {
      const value = await config.repository.findById(
        organizationScope(context),
        occurrenceId,
      );
      if (value === null) throw tenantRecordNotFound();
      return operationResult("VALUE", value);
    },
    create(context, input) {
      const { idempotencyKey: _, ...createInput } = input;
      return config.mutationSupport.execute(context, {
        operationId: "occurrence.create",
        idempotencyKey: input.idempotencyKey,
        requestValue: createInput,
        action: "occurrence.created",
        target: { type: "occurrence", id: input.occurrenceId },
        category: "CREATED",
        run: () => config.repository.insert(
          organizationScope(context),
          createInput,
          context.permissions,
        ),
      });
    },
    update(context, input) {
      const updateInput: PublicOccurrenceUpdateInput = {
        serviceOfferingId: input.serviceOfferingId,
        scopeNodeId: input.scopeNodeId,
        startInstant: input.startInstant,
        endInstant: input.endInstant,
        timeZone: input.timeZone,
        capacityState: input.capacityState,
        capacity: input.capacity,
      };
      return config.mutationSupport.execute(context, {
        operationId: "occurrence.update",
        idempotencyKey: input.idempotencyKey,
        requestValue: { occurrenceId: input.occurrenceId, ...updateInput },
        action: "occurrence.updated",
        target: { type: "occurrence", id: input.occurrenceId },
        category: "VALUE",
        run: () => config.repository.update(
          organizationScope(context),
          input.occurrenceId,
          updateInput,
          context.permissions,
        ),
      });
    },
    deactivate(context, input) {
      return config.mutationSupport.execute(context, {
        operationId: "occurrence.deactivate",
        idempotencyKey: input.idempotencyKey,
        requestValue: { occurrenceId: input.occurrenceId },
        action: "occurrence.deactivated",
        target: { type: "occurrence", id: input.occurrenceId },
        category: "EMPTY",
        run: () => config.repository.deactivate(
          organizationScope(context),
          input.occurrenceId,
          context.permissions,
        ),
      });
    },
  });
}
