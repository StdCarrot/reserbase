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
- extension points for host-owned entities, validation, routes, and administration pages.

Reserbase will not ship a customer-facing booking interface. Host applications will build that experience against the public API.

The packages remain at workspace version `0.0.0`. Default identity flows, calendar protocols, external notification and payment delivery, waitlist promotion, installation tooling, and release packaging are not complete.

## Documentation

Start with the [Reserbase documentation](docs/README.md) for the project introduction, repository Quick Start, product integration guide, and example catalog.

## License

Reserbase is licensed under the [Apache License 2.0](LICENSE).
