# Reserbase

<img src="./docs/assets/reserbase.png" width="128" height="128" alt="Reserbase hermit crab">

Reserbase is an embeddable reservation platform for Next.js applications. It runs in the host's Node.js process and uses the host's TypeORM `DataSource`. The host owns deployment, customer-facing search and booking pages, and business-specific data.

## Quick Start

Download all twelve `.tgz` packages and `SHA256SUMS` from [Reserbase v0.1.0](https://github.com/reserbase/reserbase/releases/tag/v0.1.0), or [build the archives from source](INSTALLATION.md#pack-the-packages). Keep all Reserbase packages on the same version.

The [Quick Start](docs/en/quick-start.md) installs the archives in a standalone Next.js host with SQLite. It uses the TypeScript SDK to reserve a seat, cancel the booking and verify that capacity returns.

Use the [installation guide](INSTALLATION.md) to add Reserbase to an existing Next.js app. Start with the [customer booking API](docs/en/booking-host.md) if the host already owns identity and catalog management, or use the [product integration guide](docs/en/building-a-reservation-product.md) for the full server.

## Capabilities

- Versioned REST operations, an OpenAPI document, a TypeScript SDK, and a mountable administration interface.
- Multi-organization access control with regional and location scopes.
- Resource-based appointments, fixed occurrences, and finite recurring series. Booking transactions enforce configured capacity under concurrent requests.
- Booking policies for resource assignment, approval, payment, cancellation, and waitlist promotion. The customer booking host can enable [explicit confirmation of eligible, unexpired booking holds](docs/en/booking-host.md#confirming-a-hold).
- Replaceable identity integration with default password, session, recovery, multi-factor, OAuth, OpenID Connect, API credential, and CalDAV application-password flows.
- iCalendar export, policy-aware CalDAV, SMTP notifications, signed outbound webhooks, and transactional outbox jobs.
- Payment and refund workflows and extension points for host-owned data, validation, routes, and administration pages.

The bundled payment provider simulates transactions in memory for tests and examples. Run its payment, refund, and reconciliation jobs in the same process for the lifetime of the simulated payment. Hosts that restart or distribute payment work across workers need a provider with durable transaction state.

## Databases and examples

PostgreSQL is the production reference database. PostgreSQL and MySQL support multi-process deployments. SQLite supports local development, tests, and single-node deployments with one application process and one database file. See the [operations guide](OPERATIONS.md) for deployment constraints.

The [example catalog](docs/en/examples.md) covers meeting rooms, auto service, salons, clinics, museum admission, and recurring academy classes. The [reference Next.js application](apps/reference-next/) shows how to compose the full package stack.

## Documentation

- [Project introduction and package responsibilities](docs/en/README.md)
- [Migrations](MIGRATIONS.md)
- [Backup and recovery](RECOVERY.md)
- [Reference benchmarks](BENCHMARKS.md)
- [Release policy](RELEASING.md)

## License

Reserbase is licensed under the [Apache License 2.0](LICENSE).
