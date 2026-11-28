# Operate a Reserbase host

Run PostgreSQL or MySQL for multi-process deployments. SQLite supports a single application process and one database file. Schedule SQLite jobs within that process so their transactions share the writer queue with booking requests. Use deployment configuration to set the public origin, database namespace, credentials, and host provider settings.

## Health and migration checks

| Full host check | Canonical path | Path relative to the configured REST mount |
| --- | --- | --- |
| Liveness | `/api/reserbase/health/live` | `/liveness` |
| Readiness | `/api/reserbase/health/ready` | `/readiness` |
| Migrations | `/api/reserbase/health/migrations` | `/migrations` |

Liveness checks the process. Route traffic using readiness, which returns HTTP 503 when a required component is unavailable. Optional health checks can report degraded status while readiness succeeds. The CLI-generated host checks database connectivity and pending migrations in its readiness probe. In a custom full host, supply a core `readinessProbe` that reports an unavailable database component when the database is unreachable or required migrations are pending.

Configure the full server's separate `migrationDiagnostics` callback to report applied and pending counts for the runtime DataSource and its configured ledger. The endpoint reports `current` (200), `pending` (503), or `unavailable` (503). Omitting the callback yields `MIGRATION_CHECK_NOT_CONFIGURED` and does not change readiness. A configured SQLite migration response includes `SQLITE_SINGLE_NODE_ONLY`. Keep the diagnostic callback read-only and apply migrations through the [deployment workflow](MIGRATIONS.md).

These checks use `Cache-Control: no-store`. Use GET for the response body or HEAD for the status. Liveness is public and does not connect to the database. Readiness, migration diagnostics, and legacy `/api/reserbase/health` require explicit `operationalProbeAccess` on the full server. A request without access receives a 404 before the check runs.

Set the server-only `RESERBASE_OPERATIONAL_PROBE_TOKEN` for CLI-generated hosts and the reference and example hosts. Generate 32 random bytes and encode them as base64url. Inject the same secret into the probe runner and send it in the `Authorization` header with the Bearer scheme. Keep the secret out of URLs and logs. Configure readiness and migration access before switching traffic to an upgraded host.

For a custom full host, set `operationalProbeAccess` using `createOperationalProbeBearerAccess` from `@reserbase/server`. The helper accepts 32 to 256 base64url characters. Full hosts can also supply a synchronous probe authorizer or set `operationalProbeAccess: "public"` when access is enforced at an isolated ingress. Use liveness for process startup checks and readiness to decide whether to route traffic. The authorized legacy health check reports `HEALTH_CHECK_TIMEOUT` or `HEALTH_CHECK_FAILED` with HTTP 503 if its check times out or fails.

Use the mount-relative paths for a CLI-generated host. For example, probe `/api/reserbase/v1/readiness` with the default REST mount. The canonical paths and the `/api/reserbase/liveness` and `/api/reserbase/readiness` aliases work when the Next.js host also routes them to the full server. Every mounted readiness alias uses the same access control. Keep readiness and migration diagnostics on an ingress accessible to the platform and operators.

## Ingress and credentials

Terminate HTTPS at a trusted ingress and preserve the browser-facing scheme, host, and path in the request presented to Next.js. Enable only the routes needed by the deployment. Keep reference seeds, demo sign-in, and acceptance fixtures out of public deployments. Preserve `Cache-Control: no-store` for probes, authenticated responses, and responses containing session or credential material.

Apply request-size, connection, and rate limits at the ingress as well as in the host. Built-in body readers allow up to 1 MiB for REST, OAuth, and CalDAV PUT, 64 KiB for CalDAV PROPFIND and REPORT, 16 KiB for authentication interactions, and 2 KiB for API credential exchange. They measure bytes as they arrive and use a 10-second body-read deadline. An oversized body returns 413. A read timeout or interruption returns 408 where the connection is still open. Set limits separately for host routes and providers.

By default, anonymous requests share a bucket per organization, or a system bucket when the request has no organization. If you configure `rateLimit.key(request, context)`, it replaces the default key. Derive it from verified identity or metadata supplied by a trusted proxy, and keep organization and identity namespaces distinct. Strip client-supplied forwarding headers before setting trusted values.

Route CalDAV through the root Proxy at its configured mount when enabled. Forward `OPTIONS`, `PROPFIND`, `REPORT`, `GET`, `HEAD`, `PUT`, and `DELETE` with credentials and DAV headers such as `Depth` and `If-Match`. The enabled mount answers `OPTIONS` without authenticating or connecting to the database. Each server instance admits at most 64 concurrent CalDAV authentication attempts, including any connection initialization. Excess requests receive 503 with `Retry-After: 1`. Authenticated operations remain subject to the shared rate limit.

Verify authenticated discovery, a calendar read, and any enabled write through the deployed ingress. An unconfigured CalDAV mount returns 404. Use a real calendar check when replacing monitoring that depended on the former empty discovery response.

Revoke a compromised API credential in the host that issued it. Bearer access tokens obtained through that credential's exchange are rejected after revocation by the default verifier, including tokens issued before the upgrade. Existing tokens from active credentials retain their expiry. Exchange a replacement credential to resume access. Host-owned authentication adapters must enforce their own credential revocation policy.

## Scheduled jobs and delivery

Configure bounded job execution for the operations the host uses. Invoke the configured server's `jobExecution.runOnce` from a host-owned scheduler. Give each run a bounded batch and deadline. For outbox processing, supply the registered job ID, attempt limit, lease duration and worker identity. Allow for retried delivery and use provider idempotency where applicable.

Schedule `maintenance.audit-retention` to prune expired database rate-limit buckets. The job uses the remaining batch capacity after processing audit and idempotency records. An existing audit-retention schedule also covers this cleanup.

Monitor job outcomes, outbox lag and dead letters, payment and refund reconciliation age, and inventory retries. Use the authorized dead-letter operations to inspect the failure, repair its cause, and explicitly replay the event when safe. Check effects against the downstream provider before replaying an ambiguous result. The bundled payment provider is for deterministic examples and tests. Configure a production provider if the host moves funds.

Restrict webhook worker egress to approved HTTPS destinations. The bundled webhook network policy checks resolved addresses, and the bundled transport connects to the approved address without following redirects. Keep access to private and local addresses disabled unless the host explicitly authorizes a required destination. Supply equivalent destination and redirect controls if you replace the network policy or transport. Apply destination controls separately to scheduling, SMTP, payment providers, and other host-owned integrations.

Use the [backup and recovery procedure](RECOVERY.md) before changing storage or restoring an installation. See the [reference benchmark](BENCHMARKS.md) for recorded dataset, resource limits and latency conditions.
