# Reserbase

Reserbase is an embeddable reservation platform for online-to-offline services. It is designed for applications that need scoped administration, resource-aware availability, fixed-capacity sessions, and booking transactions that enforce configured capacity under concurrent requests without running a separate reservation server.

## Product direction

Reserbase will provide:

- a versioned REST API and an OpenAPI-derived TypeScript client.
- an embeddable administration interface for Next.js applications.
- multi-organization access control with regional and location scopes.
- on-demand and fixed-occurrence reservation modes.
- PostgreSQL and MySQL production support, with SQLite for local and single-node use.
- optional authentication, CalDAV, notification, payment, and waitlist modules.
- extension points for host-owned entities, validation, routes, and administration pages.

Reserbase will not ship a customer-facing booking interface. Host applications will build that experience against the public API.

## License

Reserbase is licensed under the [Apache License 2.0](LICENSE).
