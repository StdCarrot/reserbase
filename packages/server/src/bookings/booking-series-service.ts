import {
  createAuditAppendInput,
  createBookingSeriesReplacementInput,
  requireIdentifier,
  requireTrustedOrganizationId,
  type BookingSeriesPlan,
  type BookingSeriesReplacementInput,
  type BookingStartInput,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmAuditRepository,
  createTypeOrmBookingSeriesRepository,
  createTypeOrmIdempotencyRepository,
  prepareTypeOrmBookingSeriesCreate,
  retryInventoryTransaction,
  runTypeOrmBookingSeriesTransaction,
  type InventoryRetryOptions,
  type TypeOrmBookingSeriesRepository,
  type TypeOrmBookingSeriesRepositoryOptions,
} from "@reserbase/typeorm";
import type { DataSource, EntityManager } from "typeorm";

import { createAuditService } from "../audit/audit-service.js";
import { createIdempotencyService } from "../idempotency/idempotency-service.js";

export interface BookingSeriesCreateInput {
  readonly auditEntryId: string;
  readonly idempotencyKey: string;
  readonly series: BookingSeriesPlan;
  readonly bookings: readonly BookingStartInput[];
}

export interface BookingSeriesOccurrenceEditInput {
  readonly auditEntryId: string;
  readonly bookingSeriesId: string;
  readonly changedInstant: string;
  readonly idempotencyKey: string;
  readonly occurrenceAuditEntryId: string;
  readonly overrideId: string;
  readonly recurrenceId: string;
  readonly replacement: BookingSeriesReplacementInput | null;
}

export interface BookingSeriesForwardEditInput {
  readonly auditEntryId: string;
  readonly bookingSeriesId: string;
  readonly idempotencyKey: string;
  readonly newBookingSeriesId: string;
  readonly occurrenceAuditEntryId: string;
  readonly overrideId: string;
  readonly recurrenceId: string;
}

export interface BookingSeriesWholeEditInput {
  readonly auditEntryId: string;
  readonly bookingSeriesId: string;
  readonly changedInstant: string;
  readonly durationMinutes: number;
  readonly idempotencyKey: string;
  readonly replacements: readonly BookingSeriesReplacementInput[];
}

export interface BookingSeriesService {
  create(
    context: TrustedOrganizationContext,
    input: BookingSeriesCreateInput,
  ): Promise<StoredIdempotencyOutcome>;
  editOccurrence(
    context: TrustedOrganizationContext,
    input: BookingSeriesOccurrenceEditInput,
  ): Promise<StoredIdempotencyOutcome>;
  editForward(
    context: TrustedOrganizationContext,
    input: BookingSeriesForwardEditInput,
  ): Promise<StoredIdempotencyOutcome>;
  editWhole(
    context: TrustedOrganizationContext,
    input: BookingSeriesWholeEditInput,
  ): Promise<StoredIdempotencyOutcome>;
}

export type BookingSeriesTransactionProbe = (
  input: Readonly<{ attempt: number; phase: "BEFORE_COMMIT" }>,
) => Promise<void>;

type MutationPlan = Readonly<{
  action: string;
  auditEntryId: string;
  bookingSeriesId: string;
  creating?: boolean;
  idempotencyKey: string;
  operation: string;
  requestValue: unknown;
  route: string;
  occurrenceAudit?: Readonly<{
    action: string;
    auditEntryId: string;
    overrideId: string;
    recurrenceId: string;
  }>;
  prepareRepositoryOptions?(
    manager: EntityManager,
  ): Promise<TypeOrmBookingSeriesRepositoryOptions>;
  run(
    repository: TypeOrmBookingSeriesRepository,
  ): ReturnType<TypeOrmBookingSeriesRepository["create"]>;
}>;

function outcome(
  value: Awaited<ReturnType<TypeOrmBookingSeriesRepository["create"]>>,
  creating: boolean,
) {
  return Object.freeze({
    status: creating ? 201 : 200,
    headers: Object.freeze({ "content-type": "application/json" }),
    body: Object.freeze({
      bookingSeriesId: value.bookingSeriesId,
      bookingIds: value.bookingIds,
      recurrenceIds: value.recurrenceIds,
    }),
  });
}

export function createBookingSeriesService(config: Readonly<{
  dataSource: DataSource;
  retryOptions?: InventoryRetryOptions;
  transactionProbe?: BookingSeriesTransactionProbe;
}>): BookingSeriesService {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.dataSource !== "object"
    || config.dataSource === null
    || !config.dataSource.isInitialized
    || (
      config.transactionProbe !== undefined
      && typeof config.transactionProbe !== "function"
    )
  ) {
    throw new TypeError("Booking series service configuration is invalid.");
  }
  const dataSource = config.dataSource;
  const retryOptions = config.retryOptions ?? {};
  const transactionProbe = config.transactionProbe;

  const mutate = async (
    context: TrustedOrganizationContext,
    plan: MutationPlan,
  ) => {
    let attempt = 0;
    return retryInventoryTransaction(async () => {
      attempt += 1;
      return runTypeOrmBookingSeriesTransaction(dataSource, async (manager) => {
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
        const repositoryOptions = await plan.prepareRepositoryOptions?.(manager);
        const repository = createTypeOrmBookingSeriesRepository(
          dataSource,
          manager,
          repositoryOptions,
        );
        const persisted = await plan.run(repository);
        const audit = createAuditService({
          store: createTypeOrmAuditRepository(dataSource, manager),
        });
        await audit.append(context, createAuditAppendInput({
          auditEntryId: plan.auditEntryId,
          action: plan.action,
          target: { type: "booking_series", id: plan.bookingSeriesId },
          changeSummary: {
            resultingBookingSeriesId: persisted.bookingSeriesId,
            bookingIds: persisted.bookingIds,
            recurrenceIds: persisted.recurrenceIds,
          },
        }));
        if (plan.occurrenceAudit !== undefined) {
          await audit.append(context, createAuditAppendInput({
            auditEntryId: plan.occurrenceAudit.auditEntryId,
            action: plan.occurrenceAudit.action,
            target: {
              type: "booking_occurrence_override",
              id: plan.occurrenceAudit.overrideId,
            },
            changeSummary: {
              bookingSeriesId: plan.bookingSeriesId,
              recurrenceId: plan.occurrenceAudit.recurrenceId,
            },
          }));
        }
        const completed = await idempotency.complete(
          context,
          claim.claimId,
          outcome(persisted, plan.creating ?? false),
        );
        await transactionProbe?.({ attempt, phase: "BEFORE_COMMIT" });
        return completed;
      });
    }, retryOptions);
  };

  return Object.freeze<BookingSeriesService>({
    create(context, input) {
      const organizationId = requireTrustedOrganizationId(context);
      return mutate(context, {
        action: "booking_series.created",
        auditEntryId: input.auditEntryId,
        bookingSeriesId: input.series.bookingSeriesId,
        creating: true,
        idempotencyKey: input.idempotencyKey,
        operation: "booking-series.create",
        route: "/booking-series",
        requestValue: {
          bookings: input.bookings,
          series: input.series,
        },
        prepareRepositoryOptions(manager) {
          return prepareTypeOrmBookingSeriesCreate(
            dataSource,
            manager,
            organizationId,
            input.bookings,
          );
        },
        run(repository) {
          return repository.create(context, {
            series: input.series,
            bookings: input.bookings,
          });
        },
      });
    },

    editOccurrence(context, input) {
      const bookingSeriesId = requireIdentifier(input.bookingSeriesId);
      const replacement = input.replacement === null
        ? null
        : createBookingSeriesReplacementInput(input.replacement);
      return mutate(context, {
        action: "booking_series.occurrence.edited",
        auditEntryId: input.auditEntryId,
        bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking-series.occurrence.edit",
        route: `/booking-series/${bookingSeriesId}/occurrences/${input.recurrenceId}`,
        requestValue: { ...input, replacement },
        occurrenceAudit: {
          action: "booking_series.occurrence.override.recorded",
          auditEntryId: input.occurrenceAuditEntryId,
          overrideId: input.overrideId,
          recurrenceId: input.recurrenceId,
        },
        run(repository) {
          return repository.recordOccurrenceOverride(context, {
            bookingSeriesId,
            changedInstant: input.changedInstant,
            overrideId: input.overrideId,
            recurrenceId: input.recurrenceId,
            replacement,
          });
        },
      });
    },

    editForward(context, input) {
      const bookingSeriesId = requireIdentifier(input.bookingSeriesId);
      return mutate(context, {
        action: "booking_series.forward.edited",
        auditEntryId: input.auditEntryId,
        bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking-series.forward.edit",
        route: `/booking-series/${bookingSeriesId}/forward/${input.recurrenceId}`,
        requestValue: input,
        occurrenceAudit: {
          action: "booking_series.forward.override.recorded",
          auditEntryId: input.occurrenceAuditEntryId,
          overrideId: input.overrideId,
          recurrenceId: input.recurrenceId,
        },
        run(repository) {
          return repository.splitForward(context, {
            bookingSeriesId,
            newBookingSeriesId: input.newBookingSeriesId,
            overrideId: input.overrideId,
            recurrenceId: input.recurrenceId,
          });
        },
      });
    },

    editWhole(context, input) {
      const bookingSeriesId = requireIdentifier(input.bookingSeriesId);
      if (!Array.isArray(input.replacements)) {
        throw new TypeError("Whole-series replacements must be an array.");
      }
      const replacements = Object.freeze(
        input.replacements.map(createBookingSeriesReplacementInput),
      );
      return mutate(context, {
        action: "booking_series.whole.edited",
        auditEntryId: input.auditEntryId,
        bookingSeriesId,
        idempotencyKey: input.idempotencyKey,
        operation: "booking-series.whole.edit",
        route: `/booking-series/${bookingSeriesId}`,
        requestValue: { ...input, replacements },
        run(repository) {
          return repository.editWhole(context, {
            bookingSeriesId,
            changedInstant: input.changedInstant,
            durationMinutes: input.durationMinutes,
            replacements,
          });
        },
      });
    },
  });
}
