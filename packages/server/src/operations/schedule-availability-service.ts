import type {
  PublicScheduleAvailabilityRepository,
  Schedule,
  ScheduleOwnerReference,
  ScheduleRepository,
  TrustedOrganizationContext,
} from "@reserbase/core";

import {
  operationResult,
  organizationScope,
  tenantRecordNotFound,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

export interface ScheduleReplaceCommand {
  readonly owner: ScheduleOwnerReference;
  readonly schedule: Schedule;
  readonly idempotencyKey?: string;
}

export interface AvailabilityReadQuery {
  readonly serviceOfferingId: string;
  readonly startLocalDate: string;
  readonly endLocalDate: string;
  readonly durationMinutes: number;
  readonly displayTimeZone?: string;
}

export interface ScheduleService {
  read(context: TrustedOrganizationContext, owner: ScheduleOwnerReference): Promise<ReturnType<typeof operationResult>>;
  replace(context: TrustedOrganizationContext, input: ScheduleReplaceCommand): Promise<ReturnType<typeof operationResult>>;
}

export interface AvailabilityService {
  read(context: TrustedOrganizationContext, input: AvailabilityReadQuery): Promise<ReturnType<typeof operationResult>>;
}

export function createScheduleAvailabilityService(config: Readonly<{
  queries: PublicScheduleAvailabilityRepository;
  mutations: ScheduleRepository;
  mutationSupport: OrganizationMutationSupport;
}>): Readonly<{
  schedule: ScheduleService;
  availability: AvailabilityService;
}> {
  return Object.freeze({
    schedule: Object.freeze<ScheduleService>({
      async read(context, owner) {
        const schedule = await config.queries.readSchedule(
          organizationScope(context),
          owner,
        );
        if (schedule === null) throw tenantRecordNotFound();
        return operationResult("VALUE", schedule);
      },
      replace(context, input) {
        return config.mutationSupport.execute(context, {
          operationId: "schedule.replace",
          idempotencyKey: input.idempotencyKey,
          requestValue: { owner: input.owner, schedule: input.schedule },
          action: "schedule.replaced",
          target: {
            type: `${input.owner.kind.toLowerCase()}_schedule`,
            id: input.owner.ownerId,
          },
          category: "VALUE",
          run: () => config.mutations.replace(
            context,
            input.owner,
            input.schedule,
          ),
        });
      },
    }),
    availability: Object.freeze<AvailabilityService>({
      async read(context, input) {
        return operationResult("VALUE", await config.queries.readAvailability(
          organizationScope(context),
          input,
        ));
      },
    }),
  });
}
