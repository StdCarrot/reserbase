# Introduction to Reserbase

Reserbase is a set of reservation packages embedded in a host Next.js application. The host owns deployment, database credentials, identity integration, customer pages, branding, and business-specific data. Reserbase supplies shared reservation behavior through the same Node.js process and TypeORM `DataSource`.

This architecture fits products such as meeting-room booking, vehicle service, salons, appointment scheduling, timed admission, and recurring classes. A host does not need to deploy a separate reservation server.

## Core model

Reserbase separates the concepts that a reservation product must coordinate:

- An `Organization` is a tenant boundary.
- A `ScopeNode` represents an organizational, regional, physical, or virtual scope. It is not bookable inventory.
- A `Resource` is a person, place, asset, or capacity-bearing unit.
- A `ResourcePool` groups eligible resources for automatic or deferred assignment.
- A `Service` describes what a customer can reserve.
- A `ServiceOffering` binds a service to a scope, inventory mode, ownership, visibility, price definition, schedule, resource requirements, and booking policies.
- An `AvailabilitySlot` is a calculated start-time option.
- An `Occurrence` is a stored fixed session with its own inventory.
- A `Booking` reserves one occurrence in time. A finite `BookingSeries` groups recurring bookings.

Two inventory modes cover the representative product types:

| Inventory mode | Use it for | Inventory authority |
| --- | --- | --- |
| `ON_DEMAND` | Appointments, rooms, staff, equipment, and flexible admission windows. | Schedules and overlapping resource allocations. |
| `FIXED_OCCURRENCE` | Classes, tours, sessions, and timed admission. | A stored occurrence with finite or unlimited capacity. |

Booking transactions use the database as the inventory authority. PostgreSQL is the production reference database. MySQL has the same public behavior and safety requirements. SQLite is intended for local development, tests, and single-node installations.

## Package responsibilities

| Package | Responsibility |
| --- | --- |
| `@reserbase/cli` | Installation preview and apply, configuration and compatibility checks, and explicit migration execution. |
| `@reserbase/core` | Domain types, reservation rules, authorization contracts, state transitions, and stable errors. |
| `@reserbase/typeorm` | Entities, migrations, tenant-scoped repositories, and inventory transactions. |
| `@reserbase/server` | Public operation services, REST routing, OpenAPI, idempotency, authorization composition, and extensions. |
| `@reserbase/next` | Next.js App Router handlers and request-boundary integration. |
| `@reserbase/sdk` | The OpenAPI-derived TypeScript client. |
| `@reserbase/admin` | The permission-filtered administration interface and locale catalogs. |
| `@reserbase/auth` | Default credentials, sessions, recovery, multi-factor authentication, OAuth and OpenID Connect, API credentials, and CalDAV application passwords. |
| `@reserbase/caldav` | iCalendar projection and policy-aware CalDAV protocol handling. |
| `@reserbase/notifications` | Localized notification rendering, SMTP transport, and signed outbound webhook delivery. |
| `@reserbase/payments` | Payment-provider contracts and the deterministic reference provider. |
| `@reserbase/testing` | Shared contract and compatibility test support. |

## Available behavior

The current workspace implements:

- organizations, scope trees, principals, memberships, catalog ownership, visibility, and positive permissions.
- resources, pools, services, offerings, schedules, exceptions, and policy inheritance.
- timezone-aware availability for on-demand inventory.
- finite and unlimited fixed occurrences.
- multi-resource allocation with selected, automatic, approval-time, and manual assignment patterns.
- booking lifecycle transitions for holds, explicit hold confirmation, approval, rejection, assignment, reassignment, rescheduling, party-size changes, cancellation, completion, and no-shows.
- finite recurring series and occurrence, forward, and whole-series edits.
- waitlist entry state, public operations, and FIFO hold, automatic, and manual promotion through the ordinary booking transaction.
- versioned REST operations, stable errors, OpenAPI output, the TypeScript client, Next.js route handlers, and administration pages.
- password and session credentials, recovery codes, TOTP, OAuth and OpenID Connect grants, API credentials, and scoped CalDAV application passwords.
- iCalendar projection and CalDAV discovery, collections, ETags, reports, sync tokens, and policy-aware writes.
- transactional outbox processing, bounded jobs, retry, dead-letter inspection and replay, localized SMTP notification delivery, and signed outbound webhooks.
- one-time payment and refund intents, reconciliation, provider callbacks, and booking sagas through the deterministic reference provider.
- extension registration for host-owned entities, validation, routes, permissions, and administration navigation.
- English, Korean, Japanese, German, and French administration catalogs.

## Development status

The public packages use version `0.1.0`. Use the [installation guide](../../INSTALLATION.md) to download or build matching archives and install them in the host. The bundled payment provider simulates payments and refunds for contract tests and examples.

Choose the default identity implementation or supply a host-owned `AuthAdapter`, and use production database configuration when evaluating an application integration. The production-path examples use the shared server, persisted identity, and database-backed operations. The separate headless tests and example seeds use fixture data, which must be replaced for a deployed application.

## Continue

- [Embed the Customer Booking API](./booking-host.md) mounts availability, booking creation, and cancellation in a host that owns identity and catalog management.
- [Quick Start](./quick-start.md) runs a small Next.js booking host with a seeded offering and verifies booking and cancellation over HTTP.
- [Build a Reservation Product](./building-a-reservation-product.md) maps product requirements to Reserbase composition.
- [Examples](./examples.md) identifies the code path and reservation model demonstrated by each example.
