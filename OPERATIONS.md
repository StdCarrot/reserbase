# Operate a Reserbase host

Run PostgreSQL or MySQL for multi-process deployments. SQLite supports a single application process and one database file. Schedule SQLite jobs within that process so their transactions share the writer queue with booking requests. Use deployment configuration to set the public origin, database namespace, credentials, and host provider settings.

## Health and migration checks

| Full host check | Canonical path | Path relative to the configured REST mount |
| --- | --- | --- |
| Liveness | `/api/reserbase/health/live` | `/liveness` |
| Readiness | `/api/reserbase/health/ready` | `/readiness` |
| Migrations | `/api/reserbase/health/migrations` | `/migrations` |

Liveness checks the process. Route traffic using readiness, which returns HTTP 503 when a required component is unavailable. Optional health checks can report degraded status while readiness succeeds. The CLI-generated host checks database connectivity and pending migrations in its readiness probe. In a custom full host, supply a core `readinessProbe` that reports an unavailable database component when migrations are pending if readiness must enforce that deployment gate.

Configure the full server's separate `migrationDiagnostics` callback to report applied and pending counts for the runtime DataSource and its configured ledger. The endpoint reports `current` (200), `pending` (503), or `unavailable` (503). Omitting the callback yields `MIGRATION_CHECK_NOT_CONFIGURED` and does not change readiness. A configured SQLite migration response includes `SQLITE_SINGLE_NODE_ONLY`. Keep the diagnostic callback read-only and apply migrations through the [deployment workflow](MIGRATIONS.md).

These checks use `Cache-Control: no-store`. Use GET for the response body or HEAD for the status.

## Scheduled jobs and delivery

Configure bounded job execution for the operations the host uses. Invoke the configured server's `jobExecution.runOnce` from a host-owned scheduler. Give each run a bounded batch and deadline. For outbox processing, supply the registered job ID, attempt limit, lease duration and worker identity. Allow for retried delivery and use provider idempotency where applicable.

Monitor job outcomes, outbox lag and dead letters, payment and refund reconciliation age, and inventory retries. Use the authorized dead-letter operations to inspect the failure, repair its cause, and explicitly replay the event when safe. Check effects against the downstream provider before replaying an ambiguous result. The bundled payment provider is for deterministic examples and tests. Configure a production provider if the host moves funds.

Use the [backup and recovery procedure](RECOVERY.md) before changing storage or restoring an installation. See the [reference benchmark](BENCHMARKS.md) for recorded dataset, resource limits and latency conditions.
