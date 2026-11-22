# Embed the Customer Booking API

Use `@reserbase/server/booking-host` when the host already owns identity and catalog management. The booking host exposes three operations beneath the REST base path.

| Method | Path | Operation |
| --- | --- | --- |
| `GET` | `/availability` | `availability.read` |
| `POST` | `/bookings` | `booking.create` |
| `POST` | `/bookings/{bookingId}/cancel` | `booking.cancel` |

## Compose the host

Supply the TypeORM `DataSource` configured with Reserbase entities and migrations. Apply migrations as a deployment step before serving requests. An optional `initializeDataSource` callback opens the runtime connection and returns the same initialized `DataSource`. [Migration workflow](../../MIGRATIONS.md).

This composition fragment assumes the host already implements the two local modules. For a runnable host, use the [Quick Start](./quick-start.md).

```ts
// src/booking-host.ts
import { createReserbaseBookingHost } from "@reserbase/server/booking-host";

import { dataSource, initializeDataSource } from "./data-source.js";
import { resolveRequestContext } from "./host-auth.js";

export const bookingHost = createReserbaseBookingHost({
  dataSource,
  initializeDataSource,
  resolveRequestContext,
});
```

Implement `resolveRequestContext` with the host's session and organization selection. Return the principal, active organization, candidate permissions, locale, timezone, and request identifier. The server checks current offering visibility and authorization state against the database. Use the host's trusted session or tenant routing to select the organization.

## Mount the routes

```ts
// app/api/reserbase/[[...path]]/route.ts
import { createNextReserbase } from "@reserbase/next";

import { bookingHost } from "../../../../src/booking-host.js";

export const runtime = "nodejs";
export const { GET, POST, HEAD, OPTIONS } = createNextReserbase({
  server: bookingHost,
});
```

For cookie-authenticated mutations the request must originate from the same origin as the mounted API. The browser sends the configured session cookie, the CSRF cookie, and an `x-csrf-token` header matching the CSRF cookie value. The default cookies are `__Host-reserbase.session` and `__Host-reserbase.csrf`. Set `requestContext.sessionCookieName`, `csrfCookieName`, and `csrfHeaderName` to match the host, and preserve the browser-facing origin in the request URL presented to Next.js. If you call `bookingHost.handle` directly, enforce the host’s cookie mutation protections at that boundary.

Keep the host resolver’s credential selection aligned with the Next.js request boundary. The adapter treats a Bearer authorization header as bearer mode and otherwise detects the configured session cookie. Verify the presented bearer credential before accepting it. If it fails verification, reject the request rather than falling back to the session cookie. Every mutation authorized by a session cookie must pass the cookie checks above.

The default REST base path is `/api/reserbase/v1`. If you supply `publicMountPaths.apiPath`, mount the route and configure clients at that path. Use `bookingHost.openApiDocument` to inspect or publish the contract for the three installed operations.

## Run the booking flow

Provision the organization, offering, schedules, and inventory through the host. The following SDK functions assume a bearer-authenticated host, with an existing credential and offering ID supplied by the caller. Use the index corresponding to the customer's selected result.

```ts
import {
  createReserbaseBookingClient,
  type BookingAvailabilitySlot,
} from "@reserbase/sdk";

export function fixedOccurrenceId(selection: BookingAvailabilitySlot | undefined) {
  const occurrenceId = selection?.occurrenceId;
  if (occurrenceId === undefined) {
    throw new Error("Select an available fixed occurrence.");
  }
  return occurrenceId;
}

export function fixedBookingFlow(baseUrl: string, accessToken: string) {
  const client = createReserbaseBookingClient({
    baseUrl,
    headers: { authorization: `Bearer ${accessToken}` },
  });

  return {
    async list(serviceOfferingId: string, searchDate: string) {
      return client.availabilityRead({
        query: {
          serviceOfferingId,
          startLocalDate: searchDate,
          endLocalDate: searchDate,
          durationMinutes: 60,
        },
      });
    },

    async book(
      serviceOfferingId: string,
      occurrenceId: string,
      idempotencyKey: string,
    ) {
      const result = await client.bookingCreate({
        idempotencyKey,
        body: {
          serviceOfferingId,
          requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId },
          partySize: 1,
          participantIds: [],
          resourceSelections: [],
        },
      });
      if (
        typeof result !== "object"
        || result === null
        || !("bookingId" in result)
        || typeof result.bookingId !== "string"
      ) {
        throw new Error("The creation response did not include a booking ID.");
      }
      return result.bookingId;
    },

    async cancel(bookingId: string, idempotencyKey: string) {
      await client.bookingCancel({
        path: { bookingId },
        idempotencyKey,
        body: { reason: null },
      });
    },
  };
}
```

Pass the selected row to `fixedOccurrenceId`, then use that ID in `book`. Co-timed fixed occurrences have distinct IDs. On-demand results identify candidate times by their start and end instants. Save the `bookingId` returned by `book` for `cancel`.

Generate an idempotency key when the customer confirms an intent. Save the key with the original input and reuse both for retries. Use a distinct key for a new booking or cancellation.

On-demand availability shows candidate starts for one party using current resource capacity. Existing on-demand offerings without configured resource requirements still use their offering schedule. Fixed-occurrence availability uses published occurrences with capacity for one party. Occurrence quantity governs capacity when no resource requirements apply. Date filters use each occurrence’s stored timezone. The display timezone defaults to the offering schedule timezone. Availability reads are advisory, and booking writes check the requested party size and current inventory inside the transaction.

For catalog administration, extensions, or additional public operations, use the full server composition. [Build a Reservation Product](./building-a-reservation-product.md#compose-public-operations).

## Operational checks

The probe endpoints belong to the full server. For their paths and readiness behavior, see [Health and migration checks](../../OPERATIONS.md#health-and-migration-checks). A booking-only integration supplies process and database probes through its host.
