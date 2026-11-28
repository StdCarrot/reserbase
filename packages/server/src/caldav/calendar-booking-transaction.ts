import { AsyncLocalStorage } from "node:async_hooks";

import { StableError } from "@reserbase/core";

export type CalDavBookingMutationOperation = "booking.create" | "booking.reschedule" | "booking.cancel";
type Projection = (bookingId: string, manager: object) => Promise<void>;

interface Mutation {
  operation: CalDavBookingMutationOperation;
  idempotencyKey: string;
  project: Projection;
}

const activeProjection = new AsyncLocalStorage<Mutation>();

export function runCalDavBookingMutation<T>(
  operation: CalDavBookingMutationOperation,
  idempotencyKey: string,
  project: Projection | undefined,
  mutate: () => Promise<T>,
) {
  return project === undefined ? mutate() : activeProjection.run({ operation, idempotencyKey, project }, mutate);
}

export function bookingTransactionCalDavProjection(
  operation: string,
  idempotencyKey: string | null,
) {
  const active = activeProjection.getStore();
  return active?.operation === operation && active.idempotencyKey === idempotencyKey
    ? active.project
    : undefined;
}

/**
 * Apply the current DAV projection before the matching booking transaction commits.
 * Custom booking operations must await this call and let failures roll back.
 */
export async function projectCalDavBookingInTransaction(input: Readonly<{
  operation: CalDavBookingMutationOperation;
  idempotencyKey: string | null;
  bookingId: string;
  transaction: object;
}>) {
  const project = bookingTransactionCalDavProjection(input.operation, input.idempotencyKey);
  await project?.(input.bookingId, input.transaction);
}

export function rejectRetiredCalDavReplay(operation: string, idempotencyKey: string | null) {
  if (bookingTransactionCalDavProjection(operation, idempotencyKey) !== undefined) {
    throw new StableError("DAV_PROJECTION_REPLAY_CONFLICT", "The calendar mutation has already been applied.");
  }
}
