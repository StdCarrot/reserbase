# Reserbase

Reserbase is an embeddable reservation platform for online-to-offline services. It is designed for applications that need scoped administration, resource-aware availability, fixed-capacity sessions, and booking transactions that enforce configured capacity under concurrent requests without running a separate reservation server.

## Current development scope

The repository currently contains:

- a versioned REST API and an OpenAPI-derived TypeScript client.
- an embeddable administration interface for Next.js applications.
- multi-organization access control with regional and location scopes.
- on-demand and fixed-occurrence reservation modes.
- PostgreSQL and MySQL adapters with verified reservation behavior, plus SQLite for local and single-node use.
- booking lifecycle, finite recurring series, waitlist state, and concurrency-safe inventory transactions.
- default password, session, recovery, multi-factor, OAuth, OpenID Connect, API credential, and CalDAV application-password flows.
- iCalendar export and policy-aware CalDAV discovery, collection, synchronization, and write behavior.
- transactional outbox jobs, SMTP notifications, signed outbound webhooks, payment and refund sagas with a deterministic reference provider, and waitlist promotion.
- extension points for host-owned entities, validation, routes, and administration pages.

Reserbase will not ship a customer-facing booking interface. Host applications will build that experience against the public API.

The packages remain at workspace version `0.0.0` and are not published to a package registry. The bundled payment provider simulates transactions in memory for tests and examples. Run its payment, refund, and reconciliation jobs in the same process for the lifetime of the simulated payment. Hosts that restart or distribute payment work across workers need a provider with durable transaction state.

## Documentation

Start with the [Reserbase documentation](docs/README.md) for the project introduction, runnable booking Quick Start, product integration guide, and example catalog.

- [Installation](INSTALLATION.md)
- [Operations](OPERATIONS.md)
- [Migrations](MIGRATIONS.md)
- [Backup and recovery](RECOVERY.md)
- [Reference benchmarks](BENCHMARKS.md)
- [Release policy](RELEASING.md)

## License

Reserbase is licensed under the [Apache License 2.0](LICENSE).
