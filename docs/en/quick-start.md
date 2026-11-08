# Quick Start: Add Reservations to a Next.js Product

This guide starts from a host-owned Next.js application. It does not copy a Reserbase example. The result is one custom reservable offering mounted inside the host process.

The current packages use workspace version `0.0.0` and are not published to a package registry. Until release packaging and the installation CLI are available, the host application must be a workspace package in this repository.

## Prerequisites

- Node.js `^22.13.0 || >=24.11.0`.
- pnpm `10.34.5`.
- A Next.js 16 workspace application that uses the Node.js runtime.
- SQLite for a local, single-process start.

## 1. Define one complete reservation flow

Begin with one `ServiceOffering`. This keeps the first integration bounded while exercising the real reservation path.

The following decisions define a 60-minute coaching appointment:

| Decision | Value |
| --- | --- |
| Inventory mode | `ON_DEMAND`. |
| Scope | One location `ScopeNode`. |
| Capacity-bearing inventory | One `Resource` per coach. |
| Assignment | A selected coach or automatic selection from one `ResourcePool`. |
| Schedule | Weekdays from 09:00 through 18:00 in `Asia/Seoul`. |
| Party size | One customer. |
| Booking policy | Confirm immediately when the complete allocation fits. |
| Host-owned data | Coach biography, specialty, and intake answers. |

Use `FIXED_OCCURRENCE` instead of `ON_DEMAND` when the product publishes classes, tours, workshops, or admission sessions.

## 2. Add Reserbase to the host package

Add the reservation packages to the host application's `package.json`:

```json
{
  "dependencies": {
    "@reserbase/core": "workspace:*",
    "@reserbase/next": "workspace:*",
    "@reserbase/sdk": "workspace:*",
    "@reserbase/server": "workspace:*",
    "@reserbase/typeorm": "workspace:*",
    "better-sqlite3": "catalog:",
    "next": "catalog:",
    "react": "catalog:",
    "react-dom": "catalog:",
    "typeorm": "catalog:"
  }
}
```

Keep the host's existing name, scripts, and development dependencies. Install the updated workspace:

```bash
pnpm install
```

## 3. Share the host database

Create one TypeORM `DataSource` containing Reserbase persistence:

```ts
// src/data-source.ts
import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";

const namespace = createDatabaseNamespace({
  dialect: "sqlite",
  tablePrefix: "my_reservation_",
});

const persistence = createReserbaseDataSourceConfiguration(namespace);

export const dataSource = new DataSource({
  type: "better-sqlite3",
  database: process.env.RESERBASE_DATABASE_PATH ?? "my-reservation.sqlite",
  entities: [...persistence.entities],
  migrations: [...persistence.migrations],
  migrationsTransactionMode: persistence.migrationsTransactionMode,
  synchronize: persistence.synchronize,
});

export async function initializeDataSource() {
  if (!dataSource.isInitialized) {
    await dataSource.initialize();
    await dataSource.runMigrations();
  }
  return dataSource;
}
```

Do not enable schema synchronization. Use migrations from the first persistent database.

## 4. Compose the reservation instance

Create one process-level Reserbase instance:

```ts
// src/reserbase.ts
import { createReserbase } from "@reserbase/core";
import { createNextReserbase } from "@reserbase/next";
import {
  createPublicMountPaths,
  createReserbaseServer,
} from "@reserbase/server";

import { dataSource, initializeDataSource } from "./data-source.js";
import { hostAuthAdapter } from "./host-auth.js";
import { authorizedOperations } from "./operations.js";
import { healthProbe, readinessProbe } from "./probes.js";

const core = createReserbase({
  authAdapter: hostAuthAdapter,
  requestEnvironment: {
    async resolve(request) {
      return {
        locale: request.headers.get("accept-language")?.split(",")[0] ?? "en",
        timeZone: "Asia/Seoul",
        requestId: request.headers.get("x-request-id") ?? crypto.randomUUID(),
      };
    },
  },
  healthProbe,
  readinessProbe,
});

const server = createReserbaseServer({
  core,
  dataSource,
  initializeDataSource,
  operations: authorizedOperations,
  publicMountPaths: createPublicMountPaths(),
});

export const reserbase = createNextReserbase({ server });
```

The host owns three inputs in this composition:

- `hostAuthAdapter` maps the host session to a principal, active organization, and positive permission candidates.
- `authorizedOperations` connects the exported server services to TypeORM repositories and applies current-state authorization.
- the probes report database health and migration readiness.

This guide uses the full server so the host can manage the catalog through public operations. If your host already manages its catalog, use the smaller integration. [Embed the Customer Booking API](./booking-host.md).

Build the complete registry with `createCoreOperationServices` and wrap it with `createAuthorizedCoreOperationServices`. Follow [Compose public operations](./building-a-reservation-product.md#5-compose-public-operations) for that boundary. Do not use request headers or an all-permissions fixture as deployed authentication.

## 5. Mount the API

Create one explicit App Router catch-all route:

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

The default REST base path is `/api/reserbase/v1`. Reserbase uses the host process and the host `DataSource`; it does not start another reservation server.

## 6. Create the product catalog

Create these records through authorized public operations:

1. An `Organization` for the product tenant.
2. A location `ScopeNode`.
3. One coach `Resource` and one eligible `ResourcePool`.
4. A coaching `Service`.
5. An `ON_DEMAND` `ServiceOffering`.
6. The offering and resource schedules.
7. A resource requirement for one coach.

Store biographies, specialties, and intake answers in host-owned entities. Keep stable identifiers in reservation records.

For a local bootstrap, run the same service factories used by the public operations from an explicit seed command. Do not seed by enabling TypeORM synchronization or by writing organization-owned rows without a trusted organization context.

## 7. Build the customer booking flow

Create the SDK client from the browser origin:

```ts
import {
  ReserbaseApiError,
  createReserbaseClient,
} from "@reserbase/sdk";

const client = createReserbaseClient({
  baseUrl: `${window.location.origin}/api/reserbase/v1`,
});
```

Read availability:

```ts
const result = await client.availabilityRead({
  organizationId: "my-organization",
  query: {
    serviceOfferingId: "coaching-session",
    startLocalDate: "2030-01-01",
    endLocalDate: "2030-01-07",
    durationMinutes: 60,
    displayTimeZone: "Asia/Seoul",
  },
});

const selected = requireAvailabilitySlot(result);
```

`requireAvailabilitySlot` is host validation that converts the JSON response into the application's trusted view model.

Create the booking with a new idempotency key:

```ts
try {
  const booking = await client.bookingCreate({
    organizationId: "my-organization",
    idempotencyKey: crypto.randomUUID(),
    body: {
      serviceOfferingId: "coaching-session",
      requestedTime: {
        kind: "ON_DEMAND",
        startInstant: selected.startInstant,
        endInstant: selected.endInstant,
        timeZone: "Asia/Seoul",
      },
      partySize: 1,
      participantIds: [customerId],
      resourceSelections: selectedCoachId === undefined
        ? []
        : [{
            requirementId: "coach",
            targetKind: "RESOURCE",
            targetId: selectedCoachId,
          }],
    },
  });
  showConfirmation(booking);
} catch (error) {
  if (error instanceof ReserbaseApiError) {
    showBookingError(error.code, error.requestId);
  } else {
    throw error;
  }
}
```

Availability is advisory. The booking transaction checks current policy and inventory again, so the page must handle a capacity conflict after a customer selects an `AvailabilitySlot`.

## 8. Verify the custom service

Add tests for the product's own rules:

- schedule boundaries and timezone conversion.
- selected and automatic coach eligibility.
- conflicting requests against the last coach capacity.
- invalid duration and input without partial booking state.
- cancellation, rescheduling, and idempotent retry.
- cross-organization and out-of-scope identifiers.

Run the host's type check, production build, and tests, followed by the workspace regression suite:

```bash
pnpm --filter <host-package-name> typecheck
pnpm --filter <host-package-name> build
pnpm --filter <host-package-name> test
pnpm verify
```

Continue with [Build a Reservation Product](./building-a-reservation-product.md) for production database selection, authorization, administration, extensions, and deployment constraints.
