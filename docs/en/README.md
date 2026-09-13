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
| `@reserbase/core` | Domain types, reservation rules, authorization contracts, state transitions, and stable errors. |
| `@reserbase/typeorm` | Entities, migrations, tenant-scoped repositories, and inventory transactions. |
| `@reserbase/server` | Public operation services, REST routing, OpenAPI, idempotency, authorization composition, and extensions. |
| `@reserbase/next` | Next.js App Router handlers and request-boundary integration. |
| `@reserbase/sdk` | The OpenAPI-derived TypeScript client. |
| `@reserbase/admin` | The permission-filtered administration interface and locale catalogs. |
| `@reserbase/testing` | Shared contract and compatibility test support. |

The optional identity, calendar, notification, and payment packages are not complete product integrations in the current development snapshot.

## Available behavior

The current workspace implements:

- organizations, scope trees, principals, memberships, catalog ownership, visibility, and positive permissions.
- resources, pools, services, offerings, schedules, exceptions, and policy inheritance.
- timezone-aware availability for on-demand inventory.
- finite and unlimited fixed occurrences.
- multi-resource allocation with selected, automatic, approval-time, and manual assignment patterns.
- booking holds, approval, rejection, assignment, reassignment, rescheduling, party-size changes, cancellation, completion, and no-show transitions.
- finite recurring series and occurrence, forward, and whole-series edits.
- waitlist entry state and public operations, without background promotion.
- versioned REST operations, stable errors, OpenAPI output, the TypeScript client, Next.js route handlers, and administration pages.
- extension registration for host-owned entities, validation, routes, permissions, and administration navigation.
- English, Korean, Japanese, German, and French administration catalogs.

## Development status

The packages use workspace version `0.0.0` and are not presented as a registry release. The installation CLI and release packaging are still pending. The default credential flows, OAuth and OpenID Connect server, production CalDAV behavior, notification delivery, outbound webhooks, payment and refund processing, waitlist promotion, and operating-release diagnostics are also pending.

Use a host-owned `AuthAdapter` and production database configuration when evaluating an application integration. Treat the authentication headers, in-memory SQLite databases, fixed identifiers, and scenario-specific public-operation adapters in the examples as test fixtures.

## Continue

- [Quick Start](./quick-start.md) adds a custom reservable offering to a host-owned Next.js application.
- [Build a Reservation Product](./building-a-reservation-product.md) maps product requirements to Reserbase composition.
- [Examples](./examples.md) identifies the code path and reservation model demonstrated by each example.
