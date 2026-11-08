import {
  createReserbaseClient,
  type OperationInput,
  type ReserbaseClient,
  type ReserbaseClientConfig,
} from "./generated/v1.js";

export type BookingAvailabilityQuery = Readonly<{
  serviceOfferingId: string;
  startLocalDate: string;
  endLocalDate: string;
  durationMinutes: number;
  displayTimeZone?: string;
}>;

export type BookingAvailabilityInput = Pick<
  OperationInput,
  "organizationId" | "headers" | "signal"
> & { readonly query: BookingAvailabilityQuery };

export interface BookingAvailabilitySlot {
  readonly startInstant: string;
  readonly endInstant: string;
  readonly allocationStartInstant: string;
  readonly allocationEndInstant: string;
  readonly displayTimeZone: string;
  readonly occurrenceId?: string;
}

export type ReserbaseBookingClient = Readonly<Pick<
  ReserbaseClient,
  "bookingCreate" | "bookingCancel"
> & {
  availabilityRead(input: BookingAvailabilityInput): Promise<readonly BookingAvailabilitySlot[]>;
}>;

function isAvailabilitySlot(value: unknown): value is BookingAvailabilitySlot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const slot = value as Record<string, unknown>;
  return typeof slot.startInstant === "string"
    && typeof slot.endInstant === "string"
    && typeof slot.allocationStartInstant === "string"
    && typeof slot.allocationEndInstant === "string"
    && typeof slot.displayTimeZone === "string"
    && (slot.occurrenceId === undefined || typeof slot.occurrenceId === "string");
}

export function createReserbaseBookingClient(
  config: ReserbaseClientConfig,
): ReserbaseBookingClient {
  const client = createReserbaseClient(config);
  return Object.freeze({
    async availabilityRead(input: BookingAvailabilityInput) {
      const slots = await client.availabilityRead(input);
      if (!Array.isArray(slots) || !slots.every(isAvailabilitySlot)) {
        throw new TypeError("The booking host returned invalid availability slots.");
      }
      return slots;
    },
    bookingCreate: client.bookingCreate.bind(client),
    bookingCancel: client.bookingCancel.bind(client),
  });
}
