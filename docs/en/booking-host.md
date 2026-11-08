# Embed the Customer Booking API

Use `@reserbase/server/booking-host` when the host already owns identity and catalog management. The booking host exposes three operations beneath the REST base path.

| Method | Path | Operation |
| --- | --- | --- |
| `GET` | `/availability` | `availability.read` |
| `POST` | `/bookings` | `booking.create` |
| `POST` | `/bookings/{bookingId}/cancel` | `booking.cancel` |

## Compose the host

Supply the TypeORM `DataSource` configured with Reserbase entities and migrations. Initialize the database and apply migrations through the host's database lifecycle. An optional `initializeDataSource` callback supports lazy initialization and must return the same initialized `DataSource`.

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

The Next.js adapter applies same-origin and CSRF checks to mutations using the configured session cookie. Set `requestContext.sessionCookieName` if the host uses a different cookie.

The default REST base path is `/api/reserbase/v1`. If you supply `publicMountPaths.apiPath`, mount the route and configure clients at that path. Use `bookingHost.openApiDocument` to inspect or publish the contract for the three installed operations.

## Run the booking flow

Provision the organization, offering, schedules, and inventory before mounting the customer API. Use the booking client from `@reserbase/sdk` to call the three operations. Supply the mounted API URL and the credentials expected by the host resolver. For example, a bearer-authenticated client can book a selected fixed occurrence:

```ts
import { createReserbaseBookingClient } from "@reserbase/sdk";

const client = createReserbaseBookingClient({
  baseUrl: "https://reservations.example/api/reserbase/v1",
  headers: { authorization: `Bearer ${accessToken}` },
});

const availability = await client.availabilityRead({
  query: {
    serviceOfferingId,
    startLocalDate: searchDate,
    endLocalDate: searchDate,
    durationMinutes: 60,
  },
});

// Replace index 0 with the row the customer selected.
const occurrenceId = availability[0]?.occurrenceId;
if (occurrenceId === undefined) {
  throw new Error("Select an available fixed occurrence.");
}
const creationKey = crypto.randomUUID();
const booking = await client.bookingCreate({
  idempotencyKey: creationKey,
  body: {
    serviceOfferingId,
    requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId },
    partySize: 1,
    participantIds: [],
    resourceSelections: [],
  },
});
```

Each fixed availability result includes its own `occurrenceId`, so two occurrences at the same time can be selected independently. On-demand results continue to identify candidate times by their start and end instants.

Keep the idempotency key when retrying a mutation. To cancel later, pass the booking ID from the creation response and use a separate key.

```ts
const cancellationKey = crypto.randomUUID();
await client.bookingCancel({
  path: { bookingId },
  idempotencyKey: cancellationKey,
  body: { reason: null },
});
```

On-demand availability shows candidate starts for one party using current resource capacity. Existing on-demand offerings without configured resource requirements still use their offering schedule. Fixed-occurrence availability uses published occurrences with capacity for one party. Occurrence quantity governs capacity when no resource requirements apply. Date filters use each occurrence’s stored timezone. The display timezone defaults to the offering schedule timezone. Availability reads are advisory, and booking writes check the requested party size and current inventory inside the transaction.

For catalog administration, extensions, or additional public operations, use the full server composition. [Build a Reservation Product](./building-a-reservation-product.md#5-compose-public-operations).

## Reference host probes

The full reference host exposes these operational probes.

| Check | Path | Alias |
| --- | --- | --- |
| Process liveness | `/api/reserbase/health/live` | `/api/reserbase/liveness` |
| Database readiness | `/api/reserbase/health/ready` | `/api/reserbase/readiness` |

Full hosts also serve `/liveness` and `/readiness` beneath their configured REST base path, such as `/api/reserbase/v1/readiness` on the reference host.

`GET` returns JSON with HTTP 200 when the check passes. Readiness returns HTTP 503 when the database is unavailable or migrations are pending. Concurrent readiness requests share a check. The full server allows two seconds for the check and passes an abort signal to the probe. A timeout returns HTTP 503 with component error code `READINESS_CHECK_TIMEOUT`. An exception or invalid result returns HTTP 503 with `READINESS_CHECK_FAILED`. Probe responses use `Cache-Control: no-store`. `HEAD` returns the same status without a body. Liveness only checks the process. Readiness checks connectivity and migration state without applying migrations. The existing `/health` endpoint retains its existing behavior.
