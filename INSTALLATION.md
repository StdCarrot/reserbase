# Install Reserbase in a Next.js application

Use Node.js 22.13.0 or later in the 22.x line, or Node.js 24.11.0 or later. The Next.js adapter has peers Next.js `^16.2.0`, React `^19.2.0`, and React DOM `^19.2.0`. Select matching Reserbase package versions from the same distribution. The repository [Quick Start](docs/en/quick-start.md) covers working directly from source.

Install the CLI, Next.js adapter, server, core, and TypeORM packages in the host application. Install TypeORM and the driver for the chosen dialect. Use `pg` for PostgreSQL, `mysql2` for MySQL, or `better-sqlite3` for SQLite. A host that renders the generated administration page also needs `@reserbase/admin`. The CLI executable is `reserbase`.

Run the following from the host root with the CLI installed locally:

```sh
pnpm exec reserbase init --dry-run
pnpm exec reserbase init --apply "$REVIEW"
pnpm exec reserbase check
pnpm exec reserbase compatibility
```

Set `REVIEW` to the value printed by the preview after reviewing its diff. The CLI creates narrow App Router and Proxy shims and a version 1 `reserbase.config.json`. Preview again after changing inputs. Compose existing routes and Proxy logic where the installer reports a collision. The default server adapter resolves anonymous requests. Supply host identity, operation services, and any configured providers before accepting production traffic.

For custom mounts, set them in `reserbase.config.json` before previewing the generated route files. The following config uses the default mount paths and a dedicated PostgreSQL schema.

```json
{
  "version": 1,
  "mounts": {
    "apiPath": "/api/reserbase/v1",
    "administrationPath": "/admin/reserbase",
    "caldavPath": "/reserbase/dav"
  },
  "database": {
    "namespace": { "dialect": "postgres", "schema": "reserbase" },
    "connectionEnv": "RESERBASE_DATABASE_URL"
  },
  "adapters": { "server": "./reserbase.server.js" }
}
```

Put credentials and connection values in the deployment secret store. Use `requiredEnv` to list any additional required variable names. Keep the browser-facing origin and mount paths consistent across the host, proxy, cookie configuration, and API client.

Review and [apply migrations](MIGRATIONS.md) on the target database before starting traffic. Build and start the host with its production Next.js commands, then verify [readiness and migration state](OPERATIONS.md). For the three-operation customer API, see the [embedded booking host](docs/en/booking-host.md). See the [example catalog](docs/en/examples.md) for reference compositions.
