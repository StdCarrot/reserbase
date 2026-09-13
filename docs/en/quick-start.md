# Quick Start: Create Your Reservation Service

This Quick Start creates a new reservation host inside the current workspace. It uses an existing embedded host as a scaffold, then replaces its product layer with your catalog, resources, policies, customer flow, and tests.

Reserbase packages are still at workspace version `0.0.0`, and the installation CLI is not complete. Copying a maintained host is the shortest supported path for a source-based prototype.

## Prerequisites

- Git.
- Node.js `^22.13.0 || >=24.11.0`.
- Corepack, which selects pnpm `10.34.5` from the root `packageManager` field.
- `rsync` for copying a tracked host without generated build output.

Install the workspace:

```bash
corepack enable
pnpm install --frozen-lockfile
```

## 1. Define the first reservable offering

Start with one offering and one complete booking flow. Record these decisions before editing code:

| Decision | Example for a coaching service |
| --- | --- |
| Customer reserves | A 60-minute coaching session. |
| Inventory mode | `ON_DEMAND`. |
| Capacity-bearing resource | One coach. |
| Assignment | Customer-selected or automatic from an eligible coach pool. |
| Schedule | Weekdays from 09:00 through 18:00 in the business timezone. |
| Party size | One customer. |
| Booking result | Immediate confirmation when an eligible coach is available. |
| Product-owned data | Coach biography, specialty, and customer intake answers. |

Choose `FIXED_OCCURRENCE` instead when customers reserve a published class, tour, workshop, or admission session.

## 2. Create a host application

Choose the closest embedded host:

| Starting host | Choose it when the product needs |
| --- | --- |
| `examples/salon` | Selected, automatic, approval-time, or manual person assignment. |
| `examples/museum` | Fixed sessions, flexible admission, party-size capacity, or both inventory modes. |
| `examples/academy` | Fixed classes, finite recurring reservations, or schedule exceptions. |

For the coaching service, copy the salon host without generated output:

```bash
rsync -a \
  --exclude .next \
  --exclude node_modules \
  examples/salon/ apps/my-reservation/
```

Change the copied `package.json` name to a unique private workspace name:

```json
{
  "name": "@reserbase/my-reservation",
  "private": true
}
```

Keep the existing dependencies and scripts, but replace the package name in the `prebuild` filter:

```json
{
  "prebuild": "pnpm --filter @reserbase/my-reservation^... build"
}
```

The snippets show only the fields that change. Do not replace the rest of the copied manifest. The workspace already includes every directory below `apps/`. Run `pnpm install --frozen-lockfile` again to create the new workspace links.

## 3. Replace the product layer

The copied host separates reusable integration code from product-specific code:

| File | Keep or replace |
| --- | --- |
| `app/api/reserbase/[[...path]]/route.ts` | Keep the explicit App Router mount. Update only the imported instance name if it changes. |
| `next.config.ts` and `tsconfig.json` | Keep for the first build. |
| `src/reserbase.ts` | Keep the composition shape. Rename the scenario, symbol keys, database prefix, adapter imports, and exported instance. |
| `src/browser-app.tsx` | Replace the salon page with the product's discovery and booking form. |
| `src/public-operations.ts` | Replace fixture identifiers and handlers with the product's authorized operation composition. Implement at least availability read, booking create, and booking read for the first customer flow. |
| `src/fixture.ts` | Replace the salon catalog and schedules with the product catalog, or remove the fixture when persistence-backed setup owns that data. |
| `test/reservation.test.ts` | Replace every salon scenario with the product's own acceptance tests. |
| `test/browser/*.browser.ts` | Replace or remove copied salon browser flows before using the package's `test:browser` command. |

For the coaching service, define:

- one organization and one location `ScopeNode`.
- one `Resource` per coach.
- one `ResourcePool` containing coaches eligible for the offering.
- one coaching `Service`.
- one `ON_DEMAND` `ServiceOffering`.
- coach schedules and exceptions.
- a resource requirement that targets either the selected coach or the eligible pool.

Store biographies, specialties, and intake data in host-owned entities. Keep only stable references in Reserbase records.

The copied `x-example-role` adapter grants fixture permissions for deterministic tests. It is acceptable only while building the local prototype. Replace it with the host's `AuthAdapter` before any shared or deployed use.

See [Compose public operations](./building-a-reservation-product.md#5-compose-public-operations) for the persistence-backed service boundary that replaces fixture handlers.

## 4. Connect the customer form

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

Read availability for the selected offering:

```ts
const availability = await client.availabilityRead({
  organizationId: "my-organization",
  query: {
    serviceOfferingId: "coaching-session",
    startLocalDate: "2030-01-01",
    endLocalDate: "2030-01-07",
    durationMinutes: 60,
    displayTimeZone: "Asia/Seoul",
  },
});

const selected = requireAvailabilitySlot(availability);
```

`requireAvailabilitySlot` represents host-side decoding and validation of the returned JSON. Submit the validated `AvailabilitySlot` with a new idempotency key:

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

## 5. Build and run the new host

Type-check and build only the new application:

```bash
pnpm --filter @reserbase/my-reservation typecheck
pnpm --filter @reserbase/my-reservation build
pnpm --filter @reserbase/my-reservation start
```

Open `http://localhost:3000` and complete the new service's booking flow.

The copied development configuration uses an in-memory SQLite database. Move to a file-backed SQLite database when local state must survive a restart. Use PostgreSQL or MySQL before running more than one application process.

## 6. Replace copied evidence with product tests

Do not keep passing salon tests as evidence for a coaching product. Replace them with tests that assert:

- schedule boundaries and timezone behavior.
- selected and automatic coach eligibility.
- conflicting requests cannot exceed coach capacity.
- invalid duration and intake data create no booking or allocation.
- cancellation and rescheduling preserve inventory.
- repeated equivalent mutations with one idempotency key produce one outcome.
- cross-organization and out-of-scope identifiers fail without disclosing the target.

Then run:

```bash
pnpm --filter @reserbase/my-reservation test
pnpm verify
```

The first custom service is ready for further development when its customer flow uses the SDK, its server operations use current authorization state, its booking tests assert committed inventory, and no copied scenario adapter remains in the deployment path.

Continue with [Build a Reservation Product](./building-a-reservation-product.md) for production database, authorization, administration, and extension composition. Use [Examples](./examples.md) to select additional inventory and recurrence patterns without copying their fixture security model.
