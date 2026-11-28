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

CalDAV verifies the credential and its current organization access on each request in the reference host. For a custom host, enforce live membership in the CalDAV authentication callback. When a sync request returns HTTP 403 with the WebDAV `valid-sync-token` precondition, send a `sync-collection` report with an empty `sync-token` element. Refresh the local collection from the response and keep the new token. [Calendar sync migration](MIGRATIONS.md#upgrade-notes).

Revoke a compromised API credential in the host that issued it. Bearer access tokens obtained through that credential's exchange are rejected after revocation by the default verifier, including tokens issued before the upgrade. Existing tokens from active credentials retain their expiry. Exchange a replacement credential to resume access. Host-owned authentication adapters must enforce their own credential revocation policy.

## Interactive account and OAuth upgrades

Password reset and TOTP setup, including recovery-code issuance, require a matching password-authenticated session created within the last five minutes. Ask users with an older session to sign in again. Accounts with an active authenticator sign in with a password and either a current authenticator code or an unused recovery code.

The recovery form accepts a single-use recovery code and opens password reset with a separate five-minute session limited to that operation. Successful reset consumes the recovery session and sends the user back to sign-in. The active authenticator and remaining recovery codes continue to work.

Replacing an active authenticator requires proof of the existing factor. A fresh sign-in with an authenticator code or recovery code carries that proof for up to five minutes, including when sign-in consumes the last recovery code. The setup form can also accept a current authenticator code or unused recovery code. Setup issues a protected five-minute challenge tied to the account, session, and current authenticator. The old authenticator stays active until a valid code from the new authenticator confirms setup. Confirmation replaces the factor, consumes any recovery code supplied during setup, and invalidates the old recovery codes. Save the new recovery codes when they are displayed.

OAuth consent accepts a matching interactive password or external sign-in session. Resource bearer credentials cannot submit account-security or consent forms. A custom interaction service must implement `resolveInteractiveSession` if it supplies these forms. A custom renderer for the bundled routes must submit the sign-in factor as `verificationCode`, accept `accountProof` for existing-factor proof on TOTP setup, and return the setup `challenge` unmodified with the new authenticator code at confirmation.

Creating an API credential or CalDAV application password requires a verified first-party interactive session and current management authority in the selected organization. Move scripts that issued credentials with a bearer token to an authorized first-party session. A bearer token with the applicable permissions can still list or revoke credentials. The default identity adapter attests the session. A host-owned adapter supplies `authenticationMethod: "interactive"` through trusted server context after verifying the session.

User authorizations for organization-scoped REST or CalDAV access require a verified active organization. The grant binds that organization to the account and client at consent. Code exchange and refresh preserve the original organization and check that its membership remains active. To access another organization or continue organization access from a grant issued before binding was introduced, select the intended organization in the host and complete authorization again. OpenID Connect sign-in without a resource and Client Credentials continue to work without an active organization. The upgrade uses the existing protocol storage.

Disabling an OAuth client immediately invalidates its existing organization-bound resource access tokens when using the built-in verifier. The verifier checks the current client and organization membership on each request.

## Scheduled jobs and delivery

Configure bounded job execution for the operations the host uses. Invoke the configured server's `jobExecution.runOnce` from a host-owned scheduler. Give each run a bounded batch and deadline. For outbox processing, supply the registered job ID, attempt limit, lease duration and worker identity. Allow for retried delivery and use provider idempotency where applicable.

When requests use TypeORM rate-limit storage, schedule `maintenance.audit-retention` with `createTypeOrmMaintenanceJobRepository` from `@reserbase/typeorm`. For a full server, configure the repository through `jobExecution.maintenanceStore`. For a booking-only host, pass the repository to `createBoundedJobExecution` from `@reserbase/server` and call its `runOnce` from the host scheduler. Use the host's initialized DataSource and supply the maintenance actor's principal ID when creating the repository.

Run the job with `kind: "MAINTENANCE"`, `jobId: "maintenance.audit-retention"`, a bounded `batchSize` and `deadlineMilliseconds`, and the host's `auditRetentionSeconds` and `idempotencyRetentionSeconds`. The TypeORM store uses the remaining batch capacity after processing audit and idempotency records to prune expired rate-limit buckets. An existing schedule using this store also covers bucket cleanup after upgrading.

Monitor job outcomes, outbox lag and dead letters, payment and refund reconciliation age, and inventory retries. Use the authorized dead-letter operations to inspect the failure, repair its cause, and explicitly replay the event when safe. Check effects against the downstream provider before replaying an ambiguous result. The bundled payment provider is for deterministic examples and tests. Configure a production provider if the host moves funds.

Verified captures remain recorded even if the booking has closed. When a captured payment and a booking rejection both exist, the payment service records any refund due under the stored policy once, regardless of which event arrived first.

For a previously captured and rejected booking missing its policy refund request, run an authorized `paymentIntent.reconcile` with a fresh idempotency key so a confirmed capture can enqueue the request. The reference worker can also recover the request when an existing `booking.rejected` dead letter is replayed. If a manual refund reserved the refundable balance and later failed, verify its final outcome with the provider and use `refundIntent.createFull` for the remaining amount if due under the stored policy.

For a previously completed cancellation job whose intent is still `RECONCILING`, submit an authorized `paymentIntent.cancel` with a fresh idempotency key. When a cancellation dead letter exists, follow the normal reconciliation and replay procedure.

Upgrade waitlist workers before enabling booking writes on upgraded processes. The updated worker accepts existing release events and fixed-occurrence release events with the new `seriesRelease` marker. Those events use stored booking history to match eligible series entries against the released occurrence.

Restrict webhook worker egress to approved HTTPS destinations. The bundled webhook network policy checks resolved addresses, and the bundled transport connects to the approved address without following redirects. Keep access to private and local addresses disabled unless the host explicitly authorizes a required destination. Supply equivalent destination and redirect controls if you replace the network policy or transport. Apply destination controls separately to scheduling, SMTP, payment providers, and other host-owned integrations.

Use the [backup and recovery procedure](RECOVERY.md) before changing storage or restoring an installation. See the [reference benchmark](BENCHMARKS.md) for recorded dataset, resource limits and latency conditions.
