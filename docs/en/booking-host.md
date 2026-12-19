# Embed the Customer Booking API

Use `@reserbase/server/booking-host` when the host already owns identity and catalog management. By default, the booking host exposes three operations beneath the REST base path. Hosts with ordinary timed holds can [enable confirmation](#confirming-a-hold).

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

Supply `preparePublicCreation` if booking creation must validate and persist host-owned facts in the same transaction. See [transactional extensions](./building-a-reservation-product.md#keep-extensions-inside-the-host-boundary).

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

A mutation carrying a session cookie must come from the same origin as the mounted API. The browser sends the session cookie, a CSRF cookie, and an `x-csrf-token` header matching the CSRF cookie value. The REST and Next.js boundaries recognize `__Host-reserbase.session`, `__Host-reserbase_session`, and `reserbase_session`. The default CSRF cookie is `__Host-reserbase.csrf`. When `Sec-Fetch-Site` is present, it must be `same-origin`. Preserve the browser-facing origin in the request URL.

Set the Next.js adapter's `requestContext.sessionCookieName` to recognize an additional session cookie. Set `csrfCookieName` and `csrfHeaderName` if the host uses different proof names. For a direct mount with custom names, call `acceptsBrowserMutation(request, policy)` from `@reserbase/core` in the trusted host wrapper. Reject a false result and pass the same checked request to `bookingHost.handle`.

The CSRF check also applies when a mutation carries both a session cookie and a Bearer header. Set `credentials: "omit"` on bearer-only SDK clients and leave the `Cookie` header unset. The SDK defaults to `credentials: "same-origin"` and rejects redirects. The default auth adapter gives an explicit Bearer credential precedence and rejects an invalid token without session fallback. In a custom host, verify bearer credentials before accepting them and reject a failed verification without session fallback.

The built-in sign-in flow issues a REST CSRF cookie alongside the session. Browser clients read its value for the CSRF header. After upgrading, users with an existing session and no REST proof can sign in again to receive it. A host-owned sign-in flow must issue matching proof for its own session.

The default REST base path is `/api/reserbase/v1`. If you supply `publicMountPaths.apiPath`, mount the route and configure clients at that path. Use `bookingHost.openApiDocument` to inspect or publish the contract for the installed operations.

## Run the booking flow

Provision the organization, offering, schedules, and inventory through the host. Both the full and booking SDK clients require `serviceOfferingId`, `startLocalDate`, `endLocalDate`, and `durationMinutes` in the `availabilityRead` query. Supply local dates in `YYYY-MM-DD` format and a positive whole number of minutes. The optional `displayTimeZone` defaults to the offering schedule timezone.

The following fixed-occurrence flow uses a bearer credential and offering ID supplied by the caller.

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
    credentials: "omit",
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

Pass the selected row to `fixedOccurrenceId`, then use that ID in `book`. Co-timed fixed occurrences have distinct IDs. Save the `bookingId` returned by `book` for `cancel`.

For an on-demand booking, use the selected `startInstant` and `endInstant` in `requestedTime` with `kind: "ON_DEMAND"` and an IANA `timeZone`. Those bounds and the optional fixed-occurrence `expectedInterval` accept timestamps with `Z` or an explicit numeric offset such as `+09:00`. The server normalizes the instants to UTC.

Availability also returns the occupied interval as `allocationStartInstant` and `allocationEndInstant`. For each on-demand resource allocation, the server uses the larger of the offering and resource setup buffers. It applies the same rule independently to cleanup. The reported interval spans the earliest occupied start and latest occupied end across the planned allocations. A deferred pool reservation uses the offering's buffers until assignment. Schedule edits leave committed allocation intervals in place.

Generate an idempotency key when the customer confirms an intent. Save the key with the original input and reuse both for retries within the booking host's 24-hour retention window. Use a distinct key for a new booking or cancellation. After the window, the same key can start a new operation. If the original outcome is unknown, check the booking history or ask the host operator to confirm it before submitting again.

On-demand availability shows candidate starts for one party using current resource capacity. Existing on-demand offerings without configured resource requirements still use their offering schedule. Fixed-occurrence availability uses published occurrences with capacity for one party. Occurrence quantity governs capacity when no resource requirements apply. Date filters use each occurrence’s stored timezone. Availability reads are advisory, and booking writes check the requested party size and current inventory inside the transaction.

When creating a single fixed-occurrence booking, the server can retry the transaction once if newly expired holds cover the capacity shortage. An `INVENTORY_CAPACITY_CONFLICT` rolls back the mutation and its idempotency claim for booking creation, fixed-occurrence transfers, and series creation or edits. If capacity changes, submit the same input and key for a fresh attempt. After a successful commit, an authorized request with the same input and key replays the stored result within the retention window.

For catalog administration, extensions, or additional public operations, use the full server composition. [Build a Reservation Product](./building-a-reservation-product.md#compose-public-operations).

### Confirming a hold

The full server exposes `POST /bookings/{bookingId}/confirm-hold`. On a booking host, set `enableHoldConfirmation: true` to register the same route and include it in the host's OpenAPI document.

An offering with a configured `holdMinutes` policy can return a `HOLD` when the customer books. Use the full SDK's `bookingConfirmHold` after the booking's requirements are satisfied and before the hold expires. The creator or a current booking participant with `reserbase.booking.create` can send this request. Waitlist offers use their own acceptance operation.

For a new confirmation, the server compares the stored expiry with the current database time after acquiring the booking locks. The hold has expired as soon as the deadline is reached, even if cleanup is still pending.

```ts
import { createReserbaseClient } from "@reserbase/sdk";

export function confirmBookingHold(
  baseUrl: string,
  accessToken: string,
  bookingId: string,
  idempotencyKey: string,
) {
  const client = createReserbaseClient({
    baseUrl,
    credentials: "omit",
    headers: { authorization: `Bearer ${accessToken}` },
  });
  return client.bookingConfirmHold({ path: { bookingId }, idempotencyKey });
}
```

Keep the confirmation key with the booking ID and reuse it after an interrupted request. A successful response returns the booking summary with `CONFIRMED` status. The Salon example's **Hold an appointment** mode demonstrates a hold without an approval or payment requirement.

## Operational checks

The probe endpoints belong to the full server. A booking-only integration supplies process and database probes through its host. The booking host defaults to TypeORM rate-limit storage. Schedule maintenance to prune expired buckets. [Health and migration checks](../../OPERATIONS.md#health-and-migration-checks) and [Scheduled jobs and delivery](../../OPERATIONS.md#scheduled-jobs-and-delivery).
