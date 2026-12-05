# Examples

The six product examples pair a reservation model with a Next.js host. Reservation tests exercise committed state. Release scenarios run the production hosts with an isolated database, a seeded catalog, and real principal sessions.

## Example catalog

| Example | What it demonstrates | Host entry |
| --- | --- | --- |
| Meeting room | On-demand duration and buffers, scope policy inheritance, tenant isolation, and contention. The home page links to the administration application. | [Meeting room host](../../examples/meeting-room/src/reserbase.ts) |
| Auto service | Atomic technician and bay allocation, vehicle compatibility, reassignment, and an administration extension that persists host-owned vehicle data. | [Auto service host](../../examples/auto-service/src/reserbase.ts) |
| Salon | Customer selection, automatic assignment, manager approval, manual stylist assignment, and explicit hold confirmation in the browser. | [Salon host](../../examples/salon/src/reserbase.ts) |
| Clinic | Specialty and practitioner constraints, eligible pools, and scheduling intake. The shipped page identifies the host. The booking flow is exercised through the API. | [Clinic host](../../examples/clinic/src/reserbase.ts) |
| Museum | Fixed sessions and flexible admission, finite and unlimited capacity, party-size changes, and waitlist promotion. The browser page searches admission times and creates bookings. | [Museum host](../../examples/museum/src/reserbase.ts) |
| Academy | Fixed classes, atomic recurring enrollment, schedule exceptions, waitlist behavior, and series editing. | [Academy host](../../examples/academy/src/reserbase.ts) |

The Clinic example carries specialty, practitioner, and visit type forward to a replacement booking when those fields are omitted. It reads intake by organization and original booking ID, validates the replacement intake against the offering and allocation, and retains the original intake with the original booking. A booking with missing historical intake needs [reconciliation](../../RECOVERY.md#historical-booking-extension-data) before it can be replaced.

Clinic cancellation accepts `CUSTOMER_REQUEST`, `SCHEDULE_CHANGE`, `PRACTITIONER_UNAVAILABLE`, or `null`. Booking detail and list responses show `null` for older cancellation reasons outside this set.

Salon, Museum, and Academy reset customer drafts, receipts, and pending intents when the session changes. They recheck on focus and visibility changes. While visible, they poll every two seconds as a fallback for browser cookie notifications. Their hosts verify the active session before dispatching each browser operation.

## Run the reservation tests

Use Node.js `^22.24.0 || >=24.11.0` and pnpm `11.29.1` from a repository checkout. Install dependencies and run one example:

```bash
pnpm install --frozen-lockfile
pnpm --filter @reserbase/example-meeting-room test
```

Substitute any example package from the catalog. The commands build their workspace dependencies before running the reservation tests.

Run the Auto Service extension contract separately:

```bash
pnpm --filter @reserbase/example-auto-service test:extension
```

The extension contract uses SQLite, PostgreSQL, and MySQL so it can verify migration and data ownership in each supported namespace. By default, the command uses Docker Compose to start disposable PostgreSQL and MySQL fixtures and removes them after the test. To use dedicated test servers instead, set both `RESERBASE_POSTGRES_HOST` and `RESERBASE_POSTGRES_PORT`, and both `RESERBASE_MYSQL_HOST` and `RESERBASE_MYSQL_PORT`. Supply credentials for accounts allowed to create and drop the isolated fixture databases. [Database recovery and backup boundaries](../../RECOVERY.md).

Run all six reservation suites, the shared host tests, and the Auto Service extension contract:

```bash
pnpm verify:stage-3:examples
```

## Run the browser scenarios

Install Docker with Compose, `agent-browser`, and a compatible Chromium executable. Set `AGENT_BROWSER_EXECUTABLE_PATH` when the verifier needs an explicit path. Each browser command builds the selected production host and creates its own disposable PostgreSQL fixture with the catalog and sessions needed to run.

```bash
pnpm --filter @reserbase/example-academy test:browser
pnpm test:browser
```

The first command runs Academy. The second runs Salon, Museum, and Academy in sequence. Add `--plan` to a single example command to list its scenario selection without building the host or opening a database.

## Start a host for inspection

For example, build and start Museum:

```bash
pnpm --filter @reserbase/example-museum build
pnpm --filter @reserbase/example-museum start
```

Open `http://localhost:3000` to inspect the page. Confirm that the process is alive at `/api/reserbase/health/live`. To inspect readiness, set `RESERBASE_OPERATIONAL_PROBE_TOKEN` before starting the example and send the matching Bearer credential to `/api/reserbase/health/ready`. A fresh database reports pending migrations. A standalone example start needs a migrated database, the example catalog, and a session authorized for that organization before it can handle bookings. See [probe configuration](../../OPERATIONS.md#health-and-migration-checks) and the [booking demo](./booking-demo/) for a guided local booking flow.

The [shared host](../../examples/shared/src/production-host.ts) defaults to in-memory SQLite. Persistent SQLite, PostgreSQL, and MySQL require a credential protection key. The application connects on demand and exposes a separate migration function. The release runner calls that function and seeds data before starting a scenario. The fixed example catalog identifiers and test session issuance belong to the examples and their tests. Production hosts should configure their own catalog and identity lifecycle.

## Reference Next.js application

The [reference application](../../apps/reference-next) shows how to compose the packages in a host application.

- The [DataSource](../../apps/reference-next/src/data-source.ts) uses a namespaced TypeORM configuration and runs migrations on first use.
- The [composition](../../apps/reference-next/src/reserbase.ts) configures the default credential, session, recovery, multi-factor, OAuth and OpenID Connect, API credential, and CalDAV application-password flows.
- The [API route](../../apps/reference-next/app/api/reserbase/[[...path]]/route.ts) mounts the standard App Router methods.
- The [administration page](../../apps/reference-next/app/admin/reserbase/[[...path]]/page.tsx) passes a bounded client session to the administration application.
- The [root Proxy](../../apps/reference-next/proxy.ts) mounts calendar routing.

The reference app creates a process-lifetime protection key when `RESERBASE_CREDENTIAL_PROTECTION_KEY` is absent. Its browser fixture identities require explicit test configuration. Use your own identity and key management in a persistent deployment.
