# Build a Reservation Product

A Reserbase product combines host-owned product experience and business data with shared reservation contracts. Start with the inventory model, compose one database and one server instance, then expose the REST API to the host's customer and administration pages.

The current workspace is a development snapshot rather than a published package release. Use workspace dependencies while evaluating this guide.

## 1. Choose the inventory model

Use `ON_DEMAND` when customers choose a time calculated from schedules and resource availability. Examples include rooms, practitioners, stylists, technicians, service bays, and flexible admission.

Use `FIXED_OCCURRENCE` when the host publishes a stored session. Examples include classes, tours, workshops, and timed admission. An occurrence may have finite or unlimited capacity.

A product may use both modes. The museum example uses fixed occurrences for scheduled admission and on-demand resources for flexible admission.

## 2. Map the product catalog

Create the tenant and catalog in this order:

1. Create the `Organization` that owns the data.
2. Create the `ScopeNode` tree used for location defaults and manager authority.
3. Create each capacity-bearing `Resource` and any `ResourcePool` used for assignment.
4. Create the `Service` presented to customers.
5. Create a `ServiceOffering` that selects the inventory mode, scope, ownership, visibility, and price definition.
6. Attach schedules, exceptions, resource requirements, and booking policies.
7. Create fixed `Occurrence` records when the offering uses `FIXED_OCCURRENCE`.

Keep vertical data in host-owned entities. A vehicle product may store manufacturer and model compatibility. A clinic scheduler may store specialty mappings. Core records should retain stable references instead of acquiring vertical-specific columns.

## 3. Share the host `DataSource`

Create Reserbase entities and migrations for the selected database namespace, then add host and extension persistence to the same TypeORM `DataSource`.

```ts
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";

const namespace = createDatabaseNamespace({
  dialect: "postgres",
  schema: "reserbase",
});

const persistence = createReserbaseDataSourceConfiguration(namespace, {
  extensionEntities: [VehicleEntity],
  extensionMigrations: [CreateVehicleTables],
});

export const dataSource = new DataSource({
  type: "postgres",
  url: process.env.DATABASE_URL,
  entities: [...persistence.entities],
  migrations: [...persistence.migrations],
  migrationsTransactionMode: persistence.migrationsTransactionMode,
  synchronize: persistence.synchronize,
});
```

Run ordered migrations during deployment. Do not enable TypeORM schema synchronization outside disposable tests. Keep the namespace stable after the first migration.

PostgreSQL defaults to the `reserbase` schema. MySQL may use a configured database or table prefix. SQLite uses a table prefix and does not provide a multi-process scale-out guarantee.

## 4. Supply request identity and environment

The host may compose the default identity implementation from `@reserbase/auth` or supply a replacement `AuthAdapter`. The adapter resolves a request to a principal, optional active organization and session, and positive permission candidates. Server authorization still checks current membership, role, scope, resource, ownership, and revocation state.

The host also resolves locale, timezone, request identifier, health, and readiness:

```ts
import { createReserbase, type ReserbaseConfig } from "@reserbase/core";

const coreConfig = {
  authAdapter,
  requestEnvironment: {
    async resolve(request: Request) {
      return {
        locale: resolveLocale(request),
        timeZone: resolveTimeZone(request),
        requestId: request.headers.get("x-request-id") ?? crypto.randomUUID(),
      };
    },
  },
  healthProbe,
  readinessProbe,
} satisfies ReserbaseConfig;

export const core = createReserbase(coreConfig);
```

Do not copy the `x-example-role` adapters from the browser examples into a deployed application. They exist only to make representative scenarios deterministic.

## 5. Compose public operations

For a host that owns identity and catalog management, the booking host provides availability, booking creation, and cancellation. [Embed the Customer Booking API](./booking-host.md).

For the full public API, build persistence-backed services for every public operation family, flatten them with `createCoreOperationServices`, and wrap them with `createAuthorizedCoreOperationServices`. The authorization service must use trusted request context and current persistence state.

The public operation families cover:

- system organizations, the active organization, scopes, and memberships.
- resources, pools, services, and offerings.
- resolved policies, schedules, availability, and occurrences.
- bookings, booking series, waitlists, and audit queries.

The [reference application](../../apps/reference-next/src/reserbase.ts) shows the process-level composition boundary. The [salon public-operation adapter](../../examples/salon/src/public-operations.ts) shows the complete registry shape, but its fixture-backed handlers are scenario code. A product must connect the exported server service factories and TypeORM repositories instead of returning fixture outcomes.

## 6. Create the server and Next.js adapter

Pass the shared core instance, `DataSource`, authorized operations, and one mount-path object into the server. Initialize the configured `DataSource` and run migrations before serving database-backed operations.

```ts
import { createNextReserbase } from "@reserbase/next";
import {
  createPublicMountPaths,
  createReserbaseServer,
} from "@reserbase/server";

const publicMountPaths = createPublicMountPaths({
  apiPath: "/api/reserbase/v1",
  administrationPath: "/admin/reserbase",
  caldavPath: "/reserbase/dav",
});

const server = createReserbaseServer({
  core,
  dataSource,
  operations: authorizedOperations,
  publicMountPaths,
  async initializeDataSource() {
    if (!dataSource.isInitialized) {
      await dataSource.initialize();
      await dataSource.runMigrations();
    }
    return dataSource;
  },
});

export const reserbase = createNextReserbase({ server });
```

Mount the standard HTTP methods in an explicit App Router shim:

```ts
// app/api/reserbase/[[...path]]/route.ts
import { reserbase } from "../../../../src/reserbase.js";

export const runtime = "nodejs";

export const {
  GET,
  POST,
  PUT,
  PATCH,
  DELETE,
  HEAD,
  OPTIONS,
} = reserbase;
```

The API, administration, and CalDAV paths must be canonical, distinct, and non-overlapping. Serve the CalDAV path from the root Next.js Proxy and configure scoped bearer-token and application-password authentication before exposing it. CalDAV reads and writes use the same booking policies and inventory transactions as REST operations.

## 7. Build the customer flow with the SDK

Reserbase does not supply a general customer storefront. Build product discovery, service presentation, checkout, and account pages in the host application. Use the generated client for availability and mutations.

```ts
import {
  ReserbaseApiError,
  createReserbaseClient,
} from "@reserbase/sdk";

const client = createReserbaseClient({
  baseUrl: `${window.location.origin}/api/reserbase/v1`,
});

const availability = await client.availabilityRead({
  organizationId,
  query: {
    serviceOfferingId,
    startLocalDate: "2030-01-01",
    endLocalDate: "2030-01-07",
    durationMinutes: 60,
    displayTimeZone: "Asia/Seoul",
  },
});
renderAvailability(availability);

try {
  const booking = await client.bookingCreate({
    organizationId,
    idempotencyKey: crypto.randomUUID(),
    body: {
      serviceOfferingId,
      requestedTime: {
        kind: "ON_DEMAND",
        startInstant: "2030-01-03T01:00:00.000Z",
        endInstant: "2030-01-03T02:00:00.000Z",
        timeZone: "Asia/Seoul",
      },
      partySize: 1,
      participantIds: [],
      resourceSelections: [],
    },
  });
  renderBooking(booking);
} catch (error) {
  if (error instanceof ReserbaseApiError) {
    renderStableError(error.code, error.requestId);
  } else {
    throw error;
  }
}
```

Availability is advisory. The booking transaction rechecks policy and inventory. A client must handle capacity conflicts even when a previously displayed `AvailabilitySlot` was available.

Every public mutation accepts an idempotency key, and required booking mutations reject a missing key. Reuse the same key only when retrying the same logical input.

## 8. Add administration

Mount `AdminApp` in a host-owned catch-all page and provide a client session derived from the server request context. The administration interface calls the same public API used by external clients. Page visibility is not an authorization control, so every server operation must remain protected.

Use the implementation in [`apps/reference-next/app/admin/reserbase/[[...path]]/page.tsx`](../../apps/reference-next/app/admin/reserbase/[[...path]]/page.tsx) as the integration reference. Replace its development authentication and process-lifetime credential material before deployment.

## 9. Extend without branching core behavior

Use `defineReserbaseExtension` for host-owned entities, migrations, bounded validation hooks, namespaced routes, permissions, and administration entries. Extension routes live below `/extensions/<extension-name>`.

An extension may reject an operation during bounded pre-commit validation. It may not replace tenant predicates, authorization, inventory locking, or database transactions. Network and other irreversible effects must not run inside a booking transaction.

The [auto-service extension](../../examples/auto-service/src/extension.ts) demonstrates entity, migration, validation, route, permission, administration, and OpenAPI registration while keeping vehicle facts outside core tables.

## Deployment checklist

- Use Node.js `^22.13.0 || >=24.11.0` and the Node.js runtime, not the Edge runtime.
- Use PostgreSQL or MySQL for a multi-instance production deployment.
- Run migrations and disable schema synchronization.
- Resolve identity through a host-owned `AuthAdapter`.
- Enforce the active organization in trusted server context.
- Keep booking transactions free of network calls.
- Send a new idempotency key for each new logical mutation.
- Treat examples as executable specifications, not production security or persistence configuration.
- Treat the deterministic payment provider as contract and example infrastructure. It does not move real funds.
- Treat the workspace as unreleased until installation tooling, operating diagnostics, complete example and database acceptance, benchmark evidence, and release packaging are present.
