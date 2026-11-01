# Examples

The repository contains six product examples and one Next.js reference application. They serve two different purposes:

- Headless fixtures exercise reservation and concurrency behavior directly.
- Embedded Next.js hosts demonstrate route mounting, SDK use, customer interaction, and production builds.

The examples are executable specifications. Their fixed identifiers, in-memory SQLite databases, test clocks, fixture-backed public-operation handlers, and request-header roles are not production defaults.

## Example catalog

| Example | Product model | Primary code | What it demonstrates |
| --- | --- | --- | --- |
| Meeting room | One on-demand room with duration, buffers, and policy inheritance. | [`examples/meeting-room/src/fixture.ts`](../../examples/meeting-room/src/fixture.ts) | Availability alignment, overlap rules, tenant isolation, idempotent cancellation, contention, retry, and expired holds. |
| Auto service | One booking atomically needs a technician and service bay. | [`examples/auto-service/src/extension.ts`](../../examples/auto-service/src/extension.ts) | Host-owned vehicle data, compatibility validation, multi-resource allocation, reassignment, and extension registration. |
| Salon | Selected, automatic, approval-time, and manual stylist assignment. | [`examples/salon/src/reserbase.ts`](../../examples/salon/src/reserbase.ts) | An embedded Next.js host, REST route, generated client, role-sensitive actions, and resource-assignment policies. |
| Clinic | Specialty-constrained practitioner scheduling without medical records. | [`examples/clinic/src/fixture.ts`](../../examples/clinic/src/fixture.ts) | Host-owned specialty mapping, explicit eligible pools, cross-scope constraints, and scheduling-only data boundaries. |
| Museum | Fixed sessions and flexible admission with finite or unlimited capacity. | [`examples/museum/src/reserbase.ts`](../../examples/museum/src/reserbase.ts) | Both inventory modes, party-size capacity, fixed occurrence state, flexible admission, and waitlist entry state. |
| Academy | Fixed classes, finite recurring enrollment, and schedule exceptions. | [`examples/academy/src/reserbase.ts`](../../examples/academy/src/reserbase.ts) | Occurrence selection, atomic `BookingSeries` creation, schedule exceptions, and series editing. |

## Reference Next.js application

[`apps/reference-next`](../../apps/reference-next) is the package-composition reference rather than a vertical customer product.

Use these files to understand the host boundary:

- [`src/data-source.ts`](../../apps/reference-next/src/data-source.ts) creates one namespaced TypeORM `DataSource`, initializes it once, and runs migrations.
- [`src/reserbase.ts`](../../apps/reference-next/src/reserbase.ts) composes core, server, Next.js, mount paths, probes, and the development authentication adapter.
- [`app/api/reserbase/[[...path]]/route.ts`](../../apps/reference-next/app/api/reserbase/[[...path]]/route.ts) exports the standard App Router methods.
- [`app/admin/reserbase/[[...path]]/page.tsx`](../../apps/reference-next/app/admin/reserbase/[[...path]]/page.tsx) mounts the administration application from a bounded client session.
- [`proxy.ts`](../../apps/reference-next/proxy.ts) shows the single root Proxy composition point reserved for calendar routing.

The reference application composes the default credential, session, recovery, multi-factor, OAuth and OpenID Connect, API credential, and CalDAV application-password flows through the shared persistence boundary. When `RESERBASE_CREDENTIAL_PROTECTION_KEY` is absent, its generated protection key lasts only for the process. That fallback and the reference fixture identities are not production identity configuration.

## Browser host structure

Salon, museum, and academy share the same integration shape:

```text
app/page.tsx
  -> src/browser-app.tsx
     -> @reserbase/sdk
        -> app/api/reserbase/[[...path]]/route.ts
           -> src/reserbase.ts
              -> @reserbase/next
                 -> @reserbase/server
                    -> reservation operations and TypeORM
```

The reusable parts are:

- one process-level composition stored across development reloads.
- one host `DataSource` with Reserbase migrations.
- an explicit App Router catch-all route.
- customer components that call the generated SDK.
- stable error-code handling and idempotency keys.

Replace these fixture parts:

- `x-example-role` authentication.
- the all-permissions example principal.
- fixed organization and scenario identifiers.
- in-memory SQLite.
- `src/fixture.ts` setup and scenario-specific result stores.
- the incomplete-operation fallback in each `src/public-operations.ts`.

## Example tests

Each vertical has a reservation test file named `test/reservation.test.ts`. The tests assert committed booking, allocation, capacity, scope, series, and extension state rather than relying only on returned status.

Run one example:

```bash
pnpm --filter @reserbase/example-meeting-room test
```

Run the extension contract separately:

```bash
pnpm --filter @reserbase/example-auto-service test:extension
```

Run all example reservation tests serially:

```bash
pnpm verify:stage-3:examples
```

Run production browser flows for the embedded hosts:

```bash
pnpm test:browser
```

Use the meeting-room, auto-service, and clinic examples when the main question is domain or concurrency behavior. Use salon, museum, and academy when the product also needs a customer-facing Next.js integration pattern.
