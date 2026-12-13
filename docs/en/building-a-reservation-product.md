# Build a Reservation Product

Decide who owns identity and the catalog, then choose the server boundary. Embed the [customer booking API](./booking-host.md) when the host owns both and needs availability, booking creation, and cancellation. Use the full server for catalog administration, additional booking transitions, calendar access, delivery, or extensions.

## Model the catalog and inventory

Create an `Organization` for each tenant. Within it, use `ScopeNode` records for locations, policy inheritance, and scoped administration. Define capacity-bearing `Resource` records and use a `ResourcePool` where the system can select from eligible resources. Create a `Service` for what the customer reserves and a `ServiceOffering` for how and where the host sells or schedules it. Configure duration, schedules, resource requirements, exceptions, and booking policies at their applicable scope.

| Inventory mode | Use it when | Authority inside the booking transaction |
| --- | --- | --- |
| `ON_DEMAND` | Customers choose a time computed from schedules and availability. | Overlapping allocations and configured resource capacity. |
| `FIXED_OCCURRENCE` | The host publishes an `Occurrence` with stored bounds and finite or unlimited capacity. | The occurrence’s available quantity and any configured resource requirements. |

A product can combine modes. The museum’s [admission model](../../examples/museum/src/admission.ts) covers flexible and scheduled admission. The academy’s [host](../../examples/academy/src/reserbase.ts) composes fixed classes and finite series. Keep vertical data in host-owned entities. The [auto-service extension](../../examples/auto-service/src/extension.ts) shows how vehicle data participates through extension registration.

When a series edit excludes or moves an occurrence, the booking transaction accounts for capacity the replacement bookings retain before recording the release. The waitlist worker uses the net release. For a finite fixed occurrence, eligible entries for the occurrence and entries for the edited series compete in queue order. A series entry must match a stored recurrence for the same occurrence, offering, and scope.

FIFO promotion offers a hold. In a full host, the customer who joined the waitlist accepts their unexpired offer with `waitlistAccept({ path: { waitlistEntryId }, idempotencyKey })`. Acceptance applies the booking's payment and approval requirements.

A series edit that would replace a booking with a payment intent returns `PAYMENT_STATE_CONFLICT` before replacing the booking. Preserve the existing booking and handle its payment state through the supported payment and refund operations. [Payment operations](../../OPERATIONS.md#scheduled-jobs-and-delivery).

## Compose public operations

Build one server and one namespaced TypeORM `DataSource` per application process. Include host and extension entities and migrations in that same source when their writes must participate in booking transactions. Apply migrations during deployment before enabling traffic. Runtime initialization opens the connection. [Migration workflow](../../MIGRATIONS.md).

The full server accepts persistence-backed operation services. The reference implementation wraps them with `createAuthorizedCoreOperationServices`. The shared [reference composition](../../examples/shared/src/create-reference-reserbase.ts) wires the real operation services, identity, authorization, and optional delivery. The [production example host](../../examples/shared/src/production-host.ts) demonstrates environment-based database selection and separate runtime initialization and migration calls. Use the runtime and migration split from the production example in deployed applications. The reference application also has a local bootstrap that can run migrations while opening the connection. The [salon host](../../examples/salon/src/reserbase.ts) selects a product configuration from this composition.

Resolve principals and the active organization from authenticated session state or another verified host identity source. Choose the default `@reserbase/auth` implementation or provide a host `AuthAdapter`. Core operation authorization checks persisted tenant membership and operation-specific role, scope, ownership, or resource authority. Treat fixture principals, seeded credentials, and product data as example inputs.

Custom public query repositories must apply `OrganizationOperationScope.readAccess` to detail reads and before paginating lists. For `LINKED_CATALOG`, check current membership with `reserbase.catalog.read`. Require at least one stored offering for a service or resource for a pool. Every link must resolve to a scope within the same organization. For `MANAGER_SUBTREE`, apply the current manager's subtree to the relevant links. For `OFFERING_AUDIENCE`, check visibility for the specified active offering and follow its persisted links. [TypeORM catalog repository](../../packages/typeorm/src/repositories/public-catalog-repository.ts).

Custom authorization repositories that support payment cancellation by a booking creator or participant must implement `findPaymentBookingId(scope, paymentIntentId)`. Look up the stored booking using the exact intent identifier in the scoped organization. Return `null` when the relation cannot be resolved. An absent method or relation denies the ownership path. The separate management path still checks authority over the persisted target scope. [Public authorization repository contract](../../packages/core/src/ports/public-operation-repositories.ts).

Mount the App Router adapter on the Node.js runtime. Keep the API, administration, and CalDAV mounts consistent across server, routes, and clients. The reference application shows the [API route](../../apps/reference-next/app/api/reserbase/[[...path]]/route.ts), the [administration page](../../apps/reference-next/app/admin/reserbase/[[...path]]/page.tsx), and the [root Proxy](../../apps/reference-next/proxy.ts). For the request boundary and deployment routing, see the [cookie mutation contract](./booking-host.md#mount-the-routes) and [ingress controls](../../OPERATIONS.md#ingress-and-credentials).

When mounting administration, derive the page’s client session from verified server context. The server still authorizes each administration operation against current permissions, even when the corresponding page or action is hidden.

To enable CalDAV, route its configured mount through the root Proxy and configure the server to verify a bearer token or per-device application password with the applicable `calendar:read` or `calendar:write` scopes. Keep the primary account password for normal account sign-in. The [reference composition](../../examples/shared/src/create-reference-reserbase.ts) shows both CalDAV credential verifiers.

If the host Proxy applies network or access policy, pass that policy to
`composeReserbaseProxy(next, existingProxy, { davPolicy })` for the CalDAV
mount. The policy receives the request and Next.js event. Return a terminal
response to stop DAV dispatch or return `undefined` to continue to calendar
authentication.

The server's `openApiDocument` describes the configured mounts and published
operations. The reference host derives organization context from verified
credentials. Hosts that resolve trusted organization context for anonymous
requests can select `openApiOrganizationContext: "HOST_RESOLVED"` when
constructing the server.

Versioned REST has a process-local admission budget before authentication
and a separate shared quota keyed by verified request context before body
parsing. Hosts can set `rateLimit.admission` to use a shared ingress quota
that is available before application database initialization.

The reference host enables `caldav.requireAtomicProjection: true` with the TypeORM calendar store. To enable it in a custom host, supply a `DavCalendarStore` whose `withTransaction(transaction)` binds calendar writes to the booking transaction. Inside each custom booking create, reschedule, or cancel operation, await `projectCalDavBookingInTransaction` from `@reserbase/server` with the operation, idempotency key, booking ID, and active transaction before committing. Propagate a projection error so the booking, calendar projection, and sync change roll back together. The compatibility path for legacy stores can write the calendar projection separately.

## Handle customer mutations and retries

Use the generated `@reserbase/sdk` client for public operations. Availability is advisory. A write can fail after a customer selects an available time because the transaction checks current inventory and policy. Handle stable error codes and let the customer choose again when necessary.

Generate a key once per logical mutation where idempotency applies. Retain it with the original input across retries, including after a lost response. A changed input or a later cancellation needs its own key. Follow each operation’s key contract and the host's retention window. For booking retries, see the [customer booking API](./booking-host.md#run-the-booking-flow).

OAuth client creation, API credential creation, application password creation, webhook subscription creation, and webhook secret rotation use one-time secret responses. Send those requests without an idempotency key. If the response is lost, revoke or replace the issued credential using its visible metadata. For a lost webhook creation response, rotate or disable the subscription. For a lost rotation response, rotate again.

## Keep extensions inside the host boundary

Register host entities, migrations, bounded validation, namespaced routes, permissions, and administration entries with `defineReserbaseExtension`. Use the shared booking services to preserve authorization and inventory checks. Schedule external effects such as notifications and payments outside the booking transaction. The bundled payment provider exercises deterministic contracts for tests and examples.

Extension pages can receive the optional `verifySession` callback from `AdminApp`. When present, call it before sending a direct API request and before displaying results or errors, including after reading a response body. Stop when it returns `false`. Enable the proof check in the host's [administration mount](../../INSTALLATION.md#upgrade-an-existing-host). [Auto Service vehicle administration](../../examples/auto-service/src/vehicle-page.tsx).

When upgrading extension routes, declare every path parameter as a required string and every accepted query parameter as a string or integer in `openApi.parameters`. A JSON request body needs an `application/json` object schema with `additionalProperties: false`. Declare one success response that matches the runtime `success` category, and list the runtime `errorCodes` in `openApi["x-reserbase-errors"]`. If `idempotencyRequired` is true, declare `Idempotency-Key` as a required header with a string schema bounded to 1–512 characters. [Auto Service route definitions](../../examples/auto-service/src/extension.ts).

Replace a mutation's `audit.targetId` callback with `audit.targetIdField`, for example `{ source: "parameters", name: "vehicleId" }`. Use `source: "body"` to select a required body field. Select a non-sensitive field whose name ends in `Id` or `Identifier`. Routes with pre-commit validators declare `EXTENSION_VALIDATION_TIMEOUT` in both error lists. Validators receive an `AbortSignal` as their second argument.

Booking creation, series creation, single-occurrence replacement, and whole-series duration edits can carry namespaced `extensionData`. The preparation hook validates and persists facts for each new booking inside the booking transaction. If a fact can belong to only one booking, the extension must reject requests that would create conflicting links. Forward splits and exclusions do not create new bookings. For series already stored before extension preparation covered these paths, see [historical booking extension data](../../RECOVERY.md#historical-booking-extension-data).

Use PostgreSQL or MySQL for multi-process deployments and SQLite only for local or single-node use. [Operating guide](../../OPERATIONS.md).
