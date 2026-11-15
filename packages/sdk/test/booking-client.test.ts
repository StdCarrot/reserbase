import { expect, expectTypeOf, test } from "vitest";

import { createReserbaseBookingClient, type BookingCreateInput } from "../src/index.js";

test("the booking client uses its configured mount and exposes only three operations", async () => {
  const requests: Request[] = [];
  const client = createReserbaseBookingClient({
    baseUrl: "https://api.example.test/reservations/v1/",
    headers: { authorization: "Bearer host-token" },
    async fetch(input, init) {
      requests.push(new Request(input, init));
      return requests.length === 1
        ? Response.json([{
          occurrenceId: "occurrence-one",
          startInstant: "2030-08-01T09:00:00.000Z",
          endInstant: "2030-08-01T10:00:00.000Z",
          allocationStartInstant: "2030-08-01T09:00:00.000Z",
          allocationEndInstant: "2030-08-01T10:00:00.000Z",
          displayTimeZone: "UTC",
        }])
        : Response.json({ accepted: true });
    },
  });
  expectTypeOf<keyof typeof client>().toEqualTypeOf<
    "availabilityRead" | "bookingCreate" | "bookingCancel"
  >();
  expect(Object.keys(client).sort()).toEqual([
    "availabilityRead", "bookingCancel", "bookingCreate",
  ]);
  expect("invoke" in client).toBe(false);
  expect("bookingApprove" in client).toBe(false);

  const slots = await client.availabilityRead({
    query: {
      serviceOfferingId: "offering",
      startLocalDate: "2030-08-01",
      endLocalDate: "2030-08-01",
      durationMinutes: 60,
    },
  });
  const occurrenceId: string | undefined = slots[0]?.occurrenceId;
  expect(occurrenceId).toBe("occurrence-one");
  const booking = {
    serviceOfferingId: "offering",
    requestedTime: {
      kind: "ON_DEMAND",
      startInstant: "2030-08-01T09:00:00.000Z",
      endInstant: "2030-08-01T10:00:00.000Z",
      timeZone: "UTC",
    },
    partySize: 1,
  };
  await client.bookingCreate({ body: booking, idempotencyKey: "create-key" });
  await client.bookingCancel({
    path: { bookingId: "booking-one" },
    body: { reason: "Room no longer needed" },
    idempotencyKey: "cancel-key",
  });

  const [availability, create, cancel] = requests;
  expect(availability.method).toBe("GET");
  expect(availability.url).toBe(
    "https://api.example.test/reservations/v1/availability?serviceOfferingId=offering&startLocalDate=2030-08-01&endLocalDate=2030-08-01&durationMinutes=60",
  );
  expect(availability.headers.get("authorization")).toBe("Bearer host-token");
  expect(create.method).toBe("POST");
  expect(create.url).toBe("https://api.example.test/reservations/v1/bookings");
  expect(create.headers.get("idempotency-key")).toBe("create-key");
  await expect(create.json()).resolves.toEqual(booking);
  expect(cancel.method).toBe("POST");
  expect(cancel.url).toBe(
    "https://api.example.test/reservations/v1/bookings/booking-one/cancel",
  );
  expect(cancel.headers.get("idempotency-key")).toBe("cancel-key");
  await expect(cancel.json()).resolves.toEqual({ reason: "Room no longer needed" });
});

test("the booking client rejects malformed availability success payloads", async () => {
  const client = createReserbaseBookingClient({
    baseUrl: "https://api.example.test/reservations/v1/",
    async fetch() { return Response.json([{ occurrenceId: 42 }]); },
  });
  await expect(client.availabilityRead({
    query: {
      serviceOfferingId: "offering",
      startLocalDate: "2030-08-01",
      endLocalDate: "2030-08-01",
      durationMinutes: 60,
    },
  })).rejects.toThrow("The booking host returned invalid availability slots.");
});

test("booking creation preserves optional extension data under its namespace", async () => {
  const bodies: unknown[] = [];
  const client = createReserbaseBookingClient({
    baseUrl: "https://api.example.test/reservations/v1",
    async fetch(input, init) {
      bodies.push(await new Request(input, init).json());
      return Response.json({ bookingId: "booking-one" }, { status: 201 });
    },
  });
  const ordinary = { serviceOfferingId: "offering" };
  const extension: BookingCreateInput = {
    body: { ...ordinary, extensionData: { "auto-service": { vehicleId: "vehicle-one" } } },
  };
  await client.bookingCreate({ body: ordinary, idempotencyKey: "without-extension" });
  await client.bookingCreate({ ...extension, idempotencyKey: "with-extension" });
  expect(bodies).toEqual([ordinary, extension.body]);
  expectTypeOf<Parameters<typeof client.bookingCreate>[0]>().toEqualTypeOf<BookingCreateInput | undefined>();
});
