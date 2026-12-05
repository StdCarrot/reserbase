type ReservationInstants = Readonly<{
  startInstant: string;
  endInstant: string;
  holdExpiresInstant?: string | null;
  createdInstant?: string;
  updatedInstant?: string;
  cancelledInstant?: string | null;
  completedInstant?: string | null;
  allocations?: readonly Readonly<{
    allocationStartInstant: string;
    allocationEndInstant: string;
  }>[];
}>;

const minimumInstant = "1000-01-01T00:00:00.000Z";
const maximumInstant = "9999-12-31T23:59:59.999Z";

export function requireReservationPersistenceInstants(input: ReservationInstants): void {
  const instants = [
    input.startInstant,
    input.endInstant,
    input.holdExpiresInstant,
    input.createdInstant,
    input.updatedInstant,
    input.cancelledInstant,
    input.completedInstant,
    ...(input.allocations ?? []).flatMap((allocation) => [
      allocation.allocationStartInstant,
      allocation.allocationEndInstant,
    ]),
  ];
  if (instants.some((instant) => instant != null && (instant < minimumInstant || instant > maximumInstant))) {
    throw new TypeError(`Reservation persistence instant must be from ${minimumInstant} through ${maximumInstant}.`);
  }
}
