import { runCalDavBookingMutation } from "./calendar-booking-transaction.js";
import type {
  DavAuthenticationContext,
  DavBookingOperationPort,
  DavCalendarMutation,
} from "@reserbase/caldav";
import type { ReserbaseRequestContext } from "@reserbase/core";
import {
  createOrganizationOperationScope,
  requireOrganizationContext,
  StableError,
  type Occurrence,
  type OrganizationOperationScope,
  type ApplicationResult,
  type TrustedOrganizationContext,
} from "@reserbase/core";

import type {
  AuthorizedCoreOperationServices,
} from "../operations/core-operation-services.js";
import {
  CORE_OPERATION_CATALOG,
} from "../operations/core-operation-catalog.js";
import type {
  PublicAuthorizationService,
} from "../authorization/authorization-service.js";
import {
  createPublicBookingCancelCommand,
  createPublicBookingCreateCommand,
  createPublicBookingRescheduleCommand,
  type PublicBookingCancelCommand,
  type PublicBookingCreateCommand,
  type PublicBookingRescheduleCommand,
} from "../operations/commands/booking-command.js";

export type CalDavBookingOperations = Pick<
  AuthorizedCoreOperationServices,
  "booking.create" | "booking.reschedule" | "booking.cancel"
>;

export interface CalDavBookingServices {
  create(
    context: TrustedOrganizationContext,
    command: PublicBookingCreateCommand,
  ): Promise<ApplicationResult>;
  reschedule(
    context: TrustedOrganizationContext,
    command: PublicBookingRescheduleCommand,
  ): Promise<ApplicationResult>;
  cancel(
    context: TrustedOrganizationContext,
    command: PublicBookingCancelCommand,
  ): Promise<ApplicationResult>;
}

function bookingId(value: unknown) {
  if (
    typeof value !== "object"
    || value === null
    || !("bookingId" in value)
    || typeof value.bookingId !== "string"
  ) {
    throw new TypeError("Booking operation returned no booking identifier.");
  }
  return value.bookingId;
}

export type CalDavOccurrenceResolver = (
  scope: OrganizationOperationScope,
  occurrenceId: string,
) => Promise<Pick<Occurrence, "organizationId" | "occurrenceId" | "serviceOfferingId" | "startInstant" | "endInstant" | "state"> | null>;

export interface CalDavBookingAdapterInput {
  readonly operations: CalDavBookingOperations;
  readonly resolveOccurrence?: CalDavOccurrenceResolver;
  requestContext(
    auth: DavAuthenticationContext,
    request: Request,
  ): ReserbaseRequestContext | Promise<ReserbaseRequestContext>;
}

export function createAuthorizedCalDavBookingOperations(input: Readonly<{
  authorization: PublicAuthorizationService;
  services: CalDavBookingServices;
}>): CalDavBookingOperations {
  if (
    typeof input !== "object"
    || input === null
    || typeof input.authorization?.authorize !== "function"
    || typeof input.services?.create !== "function"
    || typeof input.services?.reschedule !== "function"
    || typeof input.services?.cancel !== "function"
  ) {
    throw new TypeError(
      "Authorized CalDAV booking operations are invalid.",
    );
  }
  const definitions = Object.fromEntries(CORE_OPERATION_CATALOG.map(
    (definition) => [definition.operationId, definition],
  ));
  const invoke = async (
    operationId: "booking.create" | "booking.reschedule" | "booking.cancel",
    invocation: Parameters<CalDavBookingOperations[typeof operationId]>[0],
  ) => {
    const definition = definitions[operationId];
    if (definition === undefined) {
      throw new TypeError(`Core ${operationId} definition is unavailable.`);
    }
    await input.authorization.authorize(
      invocation.context,
      definition,
      invocation.target,
    );
    const context = requireOrganizationContext(invocation.context);
    const command = invocation.arguments?.[0];
    return operationId === "booking.create"
      ? input.services.create(
          context,
          command as PublicBookingCreateCommand,
        )
      : operationId === "booking.reschedule"
        ? input.services.reschedule(
            context,
            command as PublicBookingRescheduleCommand,
          )
        : input.services.cancel(
            context,
            command as PublicBookingCancelCommand,
          );
  };
  return Object.freeze({
    "booking.create": (invocation) => invoke("booking.create", invocation),
    "booking.reschedule": (invocation) => (
      invoke("booking.reschedule", invocation)
    ),
    "booking.cancel": (invocation) => invoke("booking.cancel", invocation),
  });
}

async function requestContext(
  input: CalDavBookingAdapterInput,
  auth: DavAuthenticationContext,
  request: Request,
) {
  const context = await input.requestContext(auth, request);
  if (
    context.principal.kind !== "principal"
    || context.principal.principalId !== auth.principalId
    || context.organizationId !== auth.organizationId
  ) {
    throw new TypeError(
      "CalDAV authentication and operation context do not match.",
    );
  }
  return context;
}

async function requestedTime(
  input: CalDavBookingAdapterInput,
  context: ReserbaseRequestContext,
  command: DavCalendarMutation,
) {
  const { startInstant, endInstant, timeZone, occurrenceId } = command;
  if (occurrenceId === undefined) {
    return { kind: "ON_DEMAND", startInstant, endInstant, timeZone };
  }
  const scope = createOrganizationOperationScope(requireOrganizationContext(context));
  const occurrence = await input.resolveOccurrence?.(scope, occurrenceId);
  if (
    !occurrence
    || occurrence.organizationId !== context.organizationId
    || occurrence.occurrenceId !== occurrenceId
    || occurrence.serviceOfferingId !== command.serviceOfferingId
    || occurrence.state !== "PUBLISHED"
    || occurrence.startInstant !== startInstant
    || occurrence.endInstant !== endInstant
  ) {
    throw new StableError("DAV_OCCURRENCE_INVALID", "CalDAV occurrence does not match the requested booking.");
  }
  return { kind: "FIXED_OCCURRENCE", occurrenceId, expectedInterval: { startInstant, endInstant } };
}

export function createCalDavBookingAdapter(
  input: CalDavBookingAdapterInput,
): DavBookingOperationPort {
  if (
    typeof input !== "object"
    || input === null
    || typeof input.operations?.["booking.create"] !== "function"
    || typeof input.operations?.["booking.reschedule"] !== "function"
    || typeof input.operations?.["booking.cancel"] !== "function"
    || typeof input.requestContext !== "function"
    || (input.resolveOccurrence !== undefined && typeof input.resolveOccurrence !== "function")
  ) {
    throw new TypeError("CalDAV booking adapter configuration is invalid.");
  }

  return Object.freeze({
    async create(
      invocation: Parameters<DavBookingOperationPort["create"]>[0],
    ) {
      const context = await requestContext(
        input,
        invocation.auth,
        invocation.request,
      );
      const command = createPublicBookingCreateCommand({
        idempotencyKey: invocation.command.idempotencyKey,
        participantIds: invocation.command.participantIds,
        partySize: invocation.command.partySize,
        requestedTime: await requestedTime(input, context, invocation.command),
        resourceSelections: invocation.command.resourceSelections,
        serviceOfferingId: invocation.command.serviceOfferingId,
      });
      const result = await runCalDavBookingMutation(
        "booking.create", command.idempotencyKey, invocation.project,
        () => input.operations["booking.create"]({
          context,
          target: {
            ...(command.resourceSelections.length === 0
              ? {}
              : {
                  resourceIds: command.resourceSelections
                    .filter(({ targetKind }) => targetKind === "RESOURCE")
                    .map(({ targetId }) => targetId),
                }),
            visibleServiceOfferingId: command.serviceOfferingId,
          },
          arguments: [command],
        }),
      );
      return Object.freeze({ bookingId: bookingId(result.payload) });
    },

    async reschedule(
      invocation: Parameters<DavBookingOperationPort["reschedule"]>[0],
    ) {
      const context = await requestContext(
        input,
        invocation.auth,
        invocation.request,
      );
      const command = createPublicBookingRescheduleCommand({
        bookingId: invocation.command.bookingId,
        idempotencyKey: invocation.command.idempotencyKey,
        requestedTime: await requestedTime(input, context, invocation.command),
        resourceSelections: invocation.command.resourceSelections,
      });
      const resourceIds = command.resourceSelections
        .filter(({ targetKind }) => targetKind === "RESOURCE")
        .map(({ targetId }) => targetId);
      const result = await runCalDavBookingMutation(
        "booking.reschedule", command.idempotencyKey, invocation.project,
        () => input.operations["booking.reschedule"]({
          context,
          target: {
            bookingId: command.bookingId,
            ...(resourceIds.length === 0 ? {} : { resourceIds }),
          },
          arguments: [command],
        }),
      );
      return Object.freeze({ bookingId: bookingId(result.payload) });
    },

    async cancel(
      invocation: Parameters<DavBookingOperationPort["cancel"]>[0],
    ) {
      const context = await requestContext(
        input,
        invocation.auth,
        invocation.request,
      );
      const command = createPublicBookingCancelCommand({
        bookingId: invocation.command.bookingId,
        idempotencyKey: invocation.command.idempotencyKey,
        reason: null,
      });
      await runCalDavBookingMutation(
        "booking.cancel", command.idempotencyKey, invocation.project,
        () => input.operations["booking.cancel"]({
          context,
          target: { bookingId: command.bookingId },
          arguments: [command],
        }),
      );
    },
  });
}
