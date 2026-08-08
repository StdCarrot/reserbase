import {
  StableError,
  approveBooking,
  cancelBooking,
  changeBookingPartySize,
  createAuditAppendInput,
  requireIdentifier,
  requireTrustedOrganizationId,
  rescheduleBooking,
  resourceAssignmentConflict,
  satisfyBookingRequirement,
  startBooking,
  type Booking,
  type BookingStartInput,
  type InventoryAllocationInput,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmAuditRepository,
  createTypeOrmBookingTransitionRepository,
  createTypeOrmIdempotencyRepository,
  retryInventoryTransaction,
  runTypeOrmBookingTransitionTransaction,
  type InventoryRetryOptions,
  type TypeOrmBookingTransitionRepository,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";

import { createAuditService } from "../audit/audit-service.js";
import { createIdempotencyService } from "../idempotency/idempotency-service.js";

type MutationIdentity = Readonly<{
  auditEntryId: string;
  bookingId: string;
  idempotencyKey: string;
}>;

export interface BookingCreateInput {
  readonly auditEntryId: string;
  readonly booking: BookingStartInput;
  readonly idempotencyKey: string;
}

export interface BookingApproveInput extends MutationIdentity {
  readonly approvedInstant: string;
  readonly replacementAllocations?: readonly InventoryAllocationInput[];
  readonly requirementId: string;
}

export interface BookingAssignInput extends MutationIdentity {
  readonly assignedInstant: string;
  readonly replacementAllocations: readonly InventoryAllocationInput[];
  readonly requirementId: string;
}

export interface BookingReassignInput extends MutationIdentity {
  readonly reassignedInstant: string;
  readonly replacementAllocations: readonly InventoryAllocationInput[];
}

export interface BookingRescheduleServiceInput extends MutationIdentity {
  readonly allocations: readonly InventoryAllocationInput[];
  readonly endInstant: string;
  readonly rescheduledInstant: string;
  readonly startInstant: string;
  readonly timeZone: string;
}

export interface BookingPartySizeServiceInput extends MutationIdentity {
  readonly allocations: readonly InventoryAllocationInput[];
  readonly changedInstant: string;
  readonly partySize: number;
}

export interface BookingCancelInput extends MutationIdentity {
  readonly cancelledInstant: string;
  readonly reason: string | null;
}

export interface BookingService {
  create(
    context: TrustedOrganizationContext,
    input: BookingCreateInput,
  ): Promise<StoredIdempotencyOutcome>;
  approve(
    context: TrustedOrganizationContext,
    input: BookingApproveInput,
  ): Promise<StoredIdempotencyOutcome>;
  assign(
    context: TrustedOrganizationContext,
    input: BookingAssignInput,
  ): Promise<StoredIdempotencyOutcome>;
  reassign(
    context: TrustedOrganizationContext,
    input: BookingReassignInput,
  ): Promise<StoredIdempotencyOutcome>;
  reschedule(
    context: TrustedOrganizationContext,
    input: BookingRescheduleServiceInput,
  ): Promise<StoredIdempotencyOutcome>;
  changePartySize(
    context: TrustedOrganizationContext,
    input: BookingPartySizeServiceInput,
  ): Promise<StoredIdempotencyOutcome>;
  cancel(
    context: TrustedOrganizationContext,
    input: BookingCancelInput,
  ): Promise<StoredIdempotencyOutcome>;
}

function tenantRecordNotFound(): StableError {
  return new StableError(
    "TENANT_RECORD_NOT_FOUND",
    "The requested record was not found.",
  );
}

function authenticatedPrincipalId(context: TrustedOrganizationContext) {
  requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw tenantRecordNotFound();
  }
  return requireIdentifier(context.principal.principalId);
}

function resourceIds(allocations: readonly InventoryAllocationInput[]) {
  return Object.freeze([...new Set(allocations.flatMap((allocation) => (
    allocation.targetKind === "RESOURCE" ? [allocation.targetId] : []
  )))]);
}

async function requireParticipantOrManager(
  repository: TypeOrmBookingTransitionRepository,
  context: TrustedOrganizationContext,
  booking: Booking,
  affectedResourceIds: readonly string[] = [],
) {
  const principalId = authenticatedPrincipalId(context);
  if (
    booking.createdByPrincipalId === principalId
    || booking.participantIds.includes(principalId)
  ) {
    return "PARTICIPANT" as const;
  }
  await repository.requireManagementAuthority(
    context,
    booking,
    affectedResourceIds,
  );
  return "MANAGEMENT" as const;
}

function outcome(booking: Booking, creating: boolean) {
  return Object.freeze({
    status: creating ? 201 : 200,
    headers: Object.freeze({ "content-type": "application/json" }),
    body: Object.freeze({
      allocationIds: Object.freeze(booking.allocations.map(
        ({ bookingAllocationId }) => bookingAllocationId,
      )),
      bookingId: booking.bookingId,
      endInstant: booking.endInstant,
      partySize: booking.partySize,
      startInstant: booking.startInstant,
      status: booking.status,
    }),
  } satisfies StoredIdempotencyOutcome);
}

type MutationPlan = Readonly<{
  action: string;
  auditEntryId: string;
  bookingId: string;
  idempotencyKey: string;
  operation: string;
  requestValue: unknown;
  route: string;
  run(repository: TypeOrmBookingTransitionRepository): Promise<Booking>;
}>;

export function createBookingService(config: Readonly<{
  dataSource: DataSource;
  retryOptions?: InventoryRetryOptions;
}>): BookingService {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.dataSource !== "object"
    || config.dataSource === null
    || !config.dataSource.isInitialized
  ) {
    throw new TypeError("Booking service configuration is invalid.");
  }
  const dataSource = config.dataSource;
  const retryOptions = config.retryOptions ?? {};

  const mutate = (
    context: TrustedOrganizationContext,
    plan: MutationPlan,
    creating = false,
  ) => retryInventoryTransaction(
    () => runTypeOrmBookingTransitionTransaction(
      dataSource,
      async (manager) => {
        const idempotency = createIdempotencyService({
          store: createTypeOrmIdempotencyRepository(dataSource, manager),
        });
        const claim = await idempotency.claim(context, {
          operation: plan.operation,
          route: plan.route,
          key: plan.idempotencyKey,
          requestValue: plan.requestValue,
        });
        if (claim.state === "REPLAY") {
          return claim.outcome;
        }

        const repository = createTypeOrmBookingTransitionRepository(
          dataSource,
          manager,
        );
        const booking = await plan.run(repository);
        const storedOutcome = outcome(booking, creating);
        const audit = createAuditService({
          store: createTypeOrmAuditRepository(dataSource, manager),
        });
        await audit.append(context, createAuditAppendInput({
          auditEntryId: plan.auditEntryId,
          action: plan.action,
          target: { type: "booking", id: booking.bookingId },
          changeSummary: {
            allocationIds: booking.allocations.map(
              ({ bookingAllocationId }) => bookingAllocationId,
            ),
            partySize: booking.partySize,
            status: booking.status,
          },
        }));
        return idempotency.complete(context, claim.claimId, storedOutcome);
      },
    ),
    retryOptions,
  );

  const find = async (
    repository: TypeOrmBookingTransitionRepository,
    context: TrustedOrganizationContext,
    bookingId: string,
  ) => {
    const booking = await repository.findById(context, bookingId);
    if (booking === null) {
      throw tenantRecordNotFound();
    }
    return booking;
  };

  return Object.freeze<BookingService>({
    create(context, input) {
      const principalId = authenticatedPrincipalId(context);
      const organizationId = requireTrustedOrganizationId(context);
      return mutate(context, {
        action: "booking.created",
        auditEntryId: input.auditEntryId,
        bookingId: input.booking.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.create",
        route: "/bookings",
        requestValue: input.booking,
        async run(repository) {
          if (
            input.booking.organizationId !== organizationId
            || input.booking.createdByPrincipalId !== principalId
          ) {
            throw tenantRecordNotFound();
          }
          return repository.apply(context, startBooking(input.booking));
        },
      }, true);
    },

    approve(context, input) {
      return mutate(context, {
        action: "booking.approved",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.approve",
        route: `/bookings/${input.bookingId}/approval`,
        requestValue: {
          approvedInstant: input.approvedInstant,
          bookingId: input.bookingId,
          replacementAllocations: input.replacementAllocations ?? null,
          requirementId: input.requirementId,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireApprovalAuthority(
            context,
            booking,
            resourceIds([
              ...booking.allocations,
              ...(input.replacementAllocations ?? []),
            ]),
          );
          if (
            booking.policySnapshot.assignmentPolicy === "ASSIGN_AT_APPROVAL"
            && booking.unmetRequirements.some((requirementId) => (
              booking.policySnapshot.assignmentRequirementIds.includes(
                requirementId,
              )
            ))
            && (input.replacementAllocations?.length ?? 0) === 0
          ) {
            throw resourceAssignmentConflict();
          }
          return repository.apply(
            context,
            approveBooking(booking, {
              approvedInstant: input.approvedInstant,
              requirementId: input.requirementId,
            }),
            input.replacementAllocations === undefined
              ? undefined
              : {
                  allowOperationalSelection: true,
                  operation: "APPROVAL",
                  replacementAllocations: input.replacementAllocations,
                },
          );
        },
      });
    },

    assign(context, input) {
      return mutate(context, {
        action: "booking.assigned",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.assign",
        route: `/bookings/${input.bookingId}/assignment`,
        requestValue: {
          assignedInstant: input.assignedInstant,
          bookingId: input.bookingId,
          replacementAllocations: input.replacementAllocations,
          requirementId: input.requirementId,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds([
              ...booking.allocations,
              ...input.replacementAllocations,
            ]),
          );
          if (
            !booking.policySnapshot.assignmentRequirementIds.includes(
              input.requirementId,
            )
          ) {
            throw new TypeError(
              "Assignment operation requires an assignment requirement.",
            );
          }
          return repository.apply(
            context,
            satisfyBookingRequirement(booking, {
              requirementId: input.requirementId,
              satisfiedInstant: input.assignedInstant,
            }),
            {
              allowOperationalSelection: true,
              operation: "ASSIGNMENT",
              replacementAllocations: input.replacementAllocations,
            },
          );
        },
      });
    },

    reassign(context, input) {
      return mutate(context, {
        action: "booking.reassigned",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.reassign",
        route: `/bookings/${input.bookingId}/reassignment`,
        requestValue: {
          bookingId: input.bookingId,
          reassignedInstant: input.reassignedInstant,
          replacementAllocations: input.replacementAllocations,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await repository.requireManagementAuthority(
            context,
            booking,
            resourceIds([
              ...booking.allocations,
              ...input.replacementAllocations,
            ]),
          );
          return repository.apply(
            context,
            rescheduleBooking(booking, {
              allocations: input.replacementAllocations,
              startInstant: booking.startInstant,
              endInstant: booking.endInstant,
              timeZone: booking.timeZone,
              rescheduledInstant: input.reassignedInstant,
            }),
            {
              allowOperationalSelection: true,
              operation: "REASSIGNMENT",
            },
          );
        },
      });
    },

    reschedule(context, input) {
      return mutate(context, {
        action: "booking.rescheduled",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.reschedule",
        route: `/bookings/${input.bookingId}/reschedule`,
        requestValue: {
          allocations: input.allocations,
          bookingId: input.bookingId,
          endInstant: input.endInstant,
          rescheduledInstant: input.rescheduledInstant,
          startInstant: input.startInstant,
          timeZone: input.timeZone,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          const authority = await requireParticipantOrManager(
            repository,
            context,
            booking,
            resourceIds([...booking.allocations, ...input.allocations]),
          );
          return repository.apply(
            context,
            rescheduleBooking(booking, {
              allocations: input.allocations,
              startInstant: input.startInstant,
              endInstant: input.endInstant,
              timeZone: input.timeZone,
              rescheduledInstant: input.rescheduledInstant,
            }),
            {
              allowOperationalSelection: true,
              operation: "RESCHEDULE",
              preserveResourceTargets: authority === "PARTICIPANT",
            },
          );
        },
      });
    },

    changePartySize(context, input) {
      return mutate(context, {
        action: "booking.party_size.changed",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.party-size",
        route: `/bookings/${input.bookingId}/party-size`,
        requestValue: {
          allocations: input.allocations,
          bookingId: input.bookingId,
          changedInstant: input.changedInstant,
          partySize: input.partySize,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await requireParticipantOrManager(
            repository,
            context,
            booking,
            resourceIds([...booking.allocations, ...input.allocations]),
          );
          return repository.apply(
            context,
            changeBookingPartySize(booking, {
              allocations: input.allocations,
              changedInstant: input.changedInstant,
              partySize: input.partySize,
            }),
            {
              allowOperationalSelection: true,
              operation: "PARTY_SIZE",
            },
          );
        },
      });
    },

    cancel(context, input) {
      const principalId = authenticatedPrincipalId(context);
      return mutate(context, {
        action: "booking.cancelled",
        auditEntryId: input.auditEntryId,
        bookingId: input.bookingId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking.cancel",
        route: `/bookings/${input.bookingId}/cancellation`,
        requestValue: {
          bookingId: input.bookingId,
          cancelledInstant: input.cancelledInstant,
          reason: input.reason,
        },
        async run(repository) {
          const booking = await find(repository, context, input.bookingId);
          await requireParticipantOrManager(
            repository,
            context,
            booking,
            resourceIds(booking.allocations),
          );
          return repository.apply(context, cancelBooking(booking, {
            cancelledByPrincipalId: principalId,
            cancelledInstant: input.cancelledInstant,
            reason: input.reason,
          }));
        },
      });
    },
  });
}
