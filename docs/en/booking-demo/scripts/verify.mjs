import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createReserbaseBookingClient, ReserbaseApiError } from "@reserbase/sdk";
import {
  config, createDataSource, demoOrigin, demoPassword,
  occurrenceId, offeringId, organizationId, principalId, sessionCookieName,
} from "../lib/demo.mjs";

const baseUrl = demoOrigin() + config.mounts.apiPath;
const source = createDataSource();
function signIn(password, origin = demoOrigin()) {
  return fetch(demoOrigin() + "/api/booking-demo/sign-in", {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ principalId, password }),
  });
}

await source.initialize();
try {
  const wrongOrigin = await signIn(demoPassword(), "http://127.0.0.1:1");
  assert.equal(wrongOrigin.status, 403);
  assert.deepEqual(wrongOrigin.headers.getSetCookie(), []);
  const denied = await signIn(randomUUID());
  assert.equal(denied.status, 401);
  assert.deepEqual(denied.headers.getSetCookie(), []);
  const oversized = await signIn("a".repeat(4096));
  assert.equal(oversized.status, 413);
  assert.deepEqual(oversized.headers.getSetCookie(), []);
  const signedIn = await signIn(demoPassword());
  assert.equal(signedIn.status, 204);
  const cookies = signedIn.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
  assert(cookies.some((cookie) => cookie.startsWith(sessionCookieName + "=")));
  const csrf = cookies.find((cookie) => cookie.startsWith("__Host-reserbase.csrf="))?.split("=")[1];
  assert(csrf);

  const occurrences = source.getRepository("ReserbaseOccurrence");
  const bookings = source.getRepository("ReserbaseBooking");
  const occurrence = () => occurrences.findOneByOrFail({ organizationId, occurrenceId });
  const date = new Date((await occurrence()).startAt).toISOString().slice(0, 10);
  const search = { query: {
    serviceOfferingId: offeringId, startLocalDate: date, endLocalDate: date, durationMinutes: 60,
  } };
  const isError = (...codes) => (error) => error instanceof ReserbaseApiError && codes.includes(error.code);
  const anonymous = createReserbaseBookingClient({ baseUrl });
  await assert.rejects(anonymous.availabilityRead(search), isError("AUTHENTICATION_REQUIRED", "AUTHORIZATION_DENIED", "ORGANIZATION_CONTEXT_REQUIRED"));

  const headers = {
    origin: demoOrigin(), "x-csrf-token": csrf,
    cookie: cookies.join("; "),
  };
  const client = createReserbaseBookingClient({ baseUrl, headers });
  const available = await client.availabilityRead(search);
  assert.equal(available.length, 1);
  assert.equal(available[0]?.occurrenceId, occurrenceId);
  const before = await bookings.countBy({ organizationId });
  assert.equal(Number((await occurrence()).reservedQuantity), 0);
  const reservation = {
    idempotencyKey: randomUUID(),
    body: {
      serviceOfferingId: offeringId,
      requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId: available[0].occurrenceId },
      partySize: 1, participantIds: [], resourceSelections: [],
    },
  };
  await assert.rejects(anonymous.bookingCreate(reservation), isError("AUTHENTICATION_REQUIRED", "AUTHORIZATION_DENIED", "ORGANIZATION_CONTEXT_REQUIRED"));
  const withoutCsrf = createReserbaseBookingClient({ baseUrl, headers: { cookie: headers.cookie, origin: headers.origin } });
  await assert.rejects(withoutCsrf.bookingCreate(reservation), isError("CSRF_VALIDATION_FAILED"));
  const mixedCredentials = createReserbaseBookingClient({
    baseUrl, headers: { cookie: headers.cookie, origin: headers.origin, authorization: "Bearer unsupported" },
  });
  await assert.rejects(mixedCredentials.bookingCreate(reservation), isError("AUTHENTICATION_REQUIRED"));
  assert.equal(await bookings.countBy({ organizationId }), before);
  assert.equal(Number((await occurrence()).reservedQuantity), 0);
  const booking = await client.bookingCreate(reservation);
  assert.equal(booking.status, "CONFIRMED");
  assert.equal(typeof booking.bookingId, "string");
  const saved = () => bookings.findOneByOrFail({ organizationId, bookingId: booking.bookingId });
  assert.equal((await saved()).status, "CONFIRMED");
  assert.equal((await saved()).occurrenceId, occurrenceId);
  assert.equal(Number((await occurrence()).reservedQuantity), 1);
  assert.deepEqual(await client.bookingCreate(reservation), booking);
  assert.equal(await bookings.countBy({ organizationId }), before + 1);
  assert.deepEqual(await client.availabilityRead(search), []);
  await assert.rejects(client.bookingCreate({ ...reservation, idempotencyKey: randomUUID() }), isError("INVENTORY_CAPACITY_CONFLICT"));

  const cancellation = {
    path: { bookingId: booking.bookingId }, idempotencyKey: randomUUID(), body: { reason: null },
  };
  const cancelled = await client.bookingCancel(cancellation);
  assert.equal(cancelled.status, "CANCELLED");
  assert.deepEqual(await client.bookingCancel(cancellation), cancelled);
  assert.equal((await saved()).status, "CANCELLED");
  assert.equal((await saved()).cancelledByPrincipalId, principalId);
  assert.equal(Number((await occurrence()).reservedQuantity), 0);
  assert.deepEqual(await client.availabilityRead(search), available);
  console.log("Booking flow passed: authenticated, booked once, cancelled, capacity restored.");
} finally {
  await source.destroy();
}
