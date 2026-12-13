# Operate a Reserbase host

Run PostgreSQL or MySQL for multi-process deployments. SQLite supports a single application process and one database file. Schedule SQLite jobs within that process so their transactions share the writer queue with booking requests. Use deployment configuration to set the public origin, database namespace, credentials, and host provider settings.

## Health and migration checks

| Full host check | Canonical path | Path relative to the configured REST mount |
| --- | --- | --- |
| Liveness | `/api/reserbase/health/live` | `/liveness` |
| Readiness | `/api/reserbase/health/ready` | `/readiness` |
| Migrations | `/api/reserbase/health/migrations` | `/migrations` |

Liveness checks the process. Route traffic using readiness, which returns HTTP 503 when a required component is unavailable. Optional health checks can report degraded status while readiness succeeds. The CLI-generated host and the reference host compare the configured namespace and migration catalog with the ledger and read representative schema objects before reporting a current database. Readiness reports `DATABASE_MIGRATIONS_PENDING` for a compatible incomplete ledger and `DATABASE_SCHEMA_INCOMPATIBLE` for unknown ledger records, a mismatched namespace marker, or incompatible schema objects in an otherwise current ledger. In a custom full host, supply a core `readinessProbe` that checks the database contract needed to serve traffic.

Configure the full server's separate `migrationDiagnostics` callback to report applied and pending counts for the runtime DataSource and its configured ledger. The endpoint reports `current` (200), `pending` (503), or `unavailable` (503). Omitting the callback yields `MIGRATION_CHECK_NOT_CONFIGURED` and does not change readiness. A configured SQLite migration response includes `SQLITE_SINGLE_NODE_ONLY`. CLI-generated network checks use dedicated connections with a 1.5-second deadline and close their sockets on cancellation. Keep custom diagnostic callbacks read-only and bound their connection, query, and cleanup time. Apply migrations through the [deployment workflow](MIGRATIONS.md).

These checks use `Cache-Control: no-store`. Use GET for the response body or HEAD for the status. Liveness is public and does not connect to the database. Readiness, migration diagnostics, and legacy `/api/reserbase/health` require explicit `operationalProbeAccess` on the full server. A request without access receives a 404 before the check runs.

Set the server-only `RESERBASE_OPERATIONAL_PROBE_TOKEN` for CLI-generated hosts and the reference and example hosts. Generate 32 random bytes and encode them as base64url. Inject the same secret into the probe runner and send it in the `Authorization` header with the Bearer scheme. Keep the secret out of URLs and logs. Configure readiness and migration access before switching traffic to an upgraded host.

For a custom full host, set `operationalProbeAccess` using `createOperationalProbeBearerAccess` from `@reserbase/server`. The helper accepts 32 to 256 base64url characters. Full hosts can also supply a synchronous probe authorizer or set `operationalProbeAccess: "public"` when access is enforced at an isolated ingress. Use liveness for process startup checks and readiness to decide whether to route traffic. The authorized legacy health check reports `HEALTH_CHECK_TIMEOUT` or `HEALTH_CHECK_FAILED` with HTTP 503 if its check times out or fails.

Use the mount-relative paths for a CLI-generated host. For example, probe `/api/reserbase/v1/readiness` with the default REST mount. The canonical paths and the `/api/reserbase/liveness` and `/api/reserbase/readiness` aliases work when the Next.js host also routes them to the full server. Every mounted readiness alias uses the same access control. Keep readiness and migration diagnostics on an ingress accessible to the platform and operators.

## Ingress and credentials

Terminate HTTPS at a trusted ingress and preserve the browser-facing scheme, host, and path in the request presented to Next.js. Enable only the routes needed by the deployment. Keep reference seeds, demo sign-in, and acceptance fixtures out of public deployments. Preserve `Cache-Control: no-store` for probes, authenticated responses, and responses containing session or credential material.

Persistent reference SQLite deployments require explicit migrations and a stable `RESERBASE_CREDENTIAL_PROTECTION_KEY` containing 32 bytes encoded as base64url. Give each process opening the same database the same key from the secret store. The process-local key and automatic schema creation are reserved for the reference application's in-memory compatibility environment. See [credential recovery and rotation](RECOVERY.md#reference-credential-protection).

Apply request-size, connection, and rate limits at the ingress as well as in the host. Built-in body readers allow up to 1 MiB for REST, OAuth, and CalDAV PUT, 64 KiB for CalDAV PROPFIND and REPORT, 16 KiB for authentication interactions, and 2 KiB for API credential exchange. They measure bytes as they arrive and use a 10-second body-read deadline. An oversized body returns 413. A read timeout or interruption returns 408 where the connection is still open. Set limits separately for host routes and providers.

By default, anonymous requests share a bucket per organization, or a system bucket when the request has no organization. When the example browser-session probe is enabled, its exact REST path shares the early admission budget and uses a separate contextual bucket with the same limit and window as ordinary operations. Respect `Retry-After` when polling after HTTP 429. If you configure `rateLimit.key(request, context)`, it replaces the default key. Derive it from verified identity or metadata supplied by a trusted proxy, and keep organization and identity namespaces distinct. Strip client-supplied forwarding headers before setting trusted values.

Route CalDAV through the root Proxy at its configured mount when enabled. Forward `OPTIONS`, `PROPFIND`, `REPORT`, `GET`, `HEAD`, `PUT`, and `DELETE` with credentials and DAV headers such as `Depth` and `If-Match`. The enabled mount answers `OPTIONS` without authenticating or connecting to the database. Each server instance admits at most 64 concurrent CalDAV authentication attempts, including any connection initialization. Excess requests receive 503 with `Retry-After: 1`. Authenticated operations remain subject to the shared rate limit.

Verify authenticated discovery, a calendar read, and any enabled write through the deployed ingress. An unconfigured CalDAV mount returns 404. Use a real calendar check when replacing monitoring that depended on the former empty discovery response.

CalDAV verifies the credential and its current organization access on each request in the reference host. For a custom host, enforce live membership in the CalDAV authentication callback. When a sync request returns HTTP 403 with the WebDAV `valid-sync-token` precondition, send a `sync-collection` report with an empty `sync-token` element. Refresh the local collection from the response and keep the new token. [Calendar sync migration](MIGRATIONS.md#upgrade-notes).

Revoke a compromised API credential in the host that issued it. Bearer access tokens obtained through that credential's exchange are rejected after revocation by the default verifier, including tokens issued before the upgrade. Existing tokens from active credentials retain their expiry. Exchange a replacement credential to resume access. Host-owned authentication adapters must enforce their own credential revocation policy.

## Interactive account and OAuth upgrades

Ordinary password reset and TOTP setup, including recovery-code issuance, require a matching password-authenticated session created within the last five minutes. A valid recovery session can also authorize password reset. Ask users with an older ordinary session to sign in again. Accounts with an active authenticator sign in with a password and either a current authenticator code or an unused recovery code.

Set `RESERBASE_MFA_REQUIRED_ORGANIZATIONS` to a comma-separated list of organization identifiers in the reference or example host. Active organization administrators in those organizations and system administrators must enroll TOTP. A password verified before enrollment opens a five-minute TOTP setup session. Sign in with the password and a second factor after confirming enrollment to open an ordinary session.

The reference and example hosts persist self-service password, authenticator, and recovery changes with their system audit entries. When a custom host mounts the default identity interactions, supply `interactiveAudit` to `createAuthAdapter`. Append with the supplied transaction manager so the audit entry and credential change commit together. The host identity authority enforces global principal suspension and retains its audit record.

The recovery form accepts a single-use recovery code and opens password reset with a separate five-minute session limited to that operation. Successful reset consumes the recovery session and sends the user back to sign-in. The active authenticator and remaining recovery codes continue to work.

Replacing an active authenticator requires proof of the existing factor. A fresh sign-in with an authenticator code or recovery code carries that proof for up to five minutes, including when sign-in consumes the last recovery code. The setup form can also accept a current authenticator code or unused recovery code. Setup issues a protected five-minute challenge tied to the account, session, and current authenticator. The old authenticator stays active until a valid code from the new authenticator confirms setup. Confirmation replaces the factor, consumes any recovery code supplied during setup, and invalidates the old recovery codes. Save the new recovery codes when they are displayed.

OAuth consent accepts a matching interactive password or external sign-in session. Resource bearer credentials cannot submit account-security or consent forms. A custom interaction service must implement `resolveInteractiveSession` if it supplies these forms. A custom renderer for the bundled routes must submit the sign-in factor as `verificationCode`, accept `accountProof` for existing-factor proof on TOTP setup, and return the setup `challenge` unmodified with the new authenticator code at confirmation.

The reference and example host compositions accept same-origin sign-in links through `externalProviders`. The host owns each provider's start and callback routes, binds the state to the initiating browser, and verifies the provider response before calling `externalSignIn.complete`. Pass the configured provider identifier and callback URI to `externalSignIn.begin` and `externalSignIn.complete`. The `authorize` callback checks the linked principal's eligibility, including host suspension, and selects any organization from trusted host state. The composition requires an active membership for that organization. Accounts subject to local TOTP use the password sign-in flow. The host callback applies the session cookie, rotates the CSRF proof, and validates the return destination.

Creating an API credential or CalDAV application password requires a verified first-party interactive session and current management authority in the selected organization. Move scripts that issued credentials with a bearer token to an authorized first-party session. A bearer token with the applicable permissions can still list or revoke credentials. The default identity adapter attests the session. A host-owned adapter supplies `authenticationMethod: "interactive"` through trusted server context after verifying the session. API credential exchange and use of its resource token require a current active membership for the credential principal in its organization.

User authorizations for organization-scoped REST or CalDAV access require a verified active organization. The grant binds that organization to the account and client at consent. Code exchange and refresh preserve the original organization and check that its membership remains active. To access another organization or continue organization access from a grant issued before binding was introduced, select the intended organization in the host and complete authorization again. OpenID Connect sign-in without a resource and Client Credentials continue to work without an active organization. The upgrade uses the existing protocol storage.

REST and CalDAV resource access tokens are signed JWTs. An OpenID Connect grant requested without a resource can issue an opaque access token for UserInfo. REST and CalDAV reject that token.

The reference and example hosts use permission version zero by default. If you configure `permissionVersion`, use the same version source across processes. In a custom composition, pass the same resolver to the auth adapter, interactive sign-in, API credential exchange, and any separately configured resource token verifier such as CalDAV. Resolve the current version from the principal and optional organization. For tenantless Client Credentials, the principal identifier is the OAuth client identifier. Return a stable, nonnegative signed 32-bit integer. Advancing it invalidates sessions and resource JWTs issued with the previous value. If introducing a resolver changes the current value, users need to sign in again and clients need to obtain fresh tokens. Membership, resource permissions, and credential revocation remain live checks.

Disabling an OAuth client immediately invalidates its existing organization-bound resource access tokens when using the built-in verifier. The verifier checks the current client and organization membership on each request.

## Scheduled jobs and delivery

Configure bounded job execution for the operations the host uses. Invoke the configured server's `jobExecution.runOnce` from a host-owned scheduler. Give each run a bounded batch and deadline. For outbox processing, supply the registered job ID, attempt limit, lease duration and worker identity. Allow for retried delivery and use provider idempotency where applicable.

When requests use TypeORM rate-limit storage, schedule `maintenance.audit-retention` with `createTypeOrmMaintenanceJobRepository` from `@reserbase/typeorm`. For a full server, configure the repository through `jobExecution.maintenanceStore`. For a booking-only host, pass the repository to `createBoundedJobExecution` from `@reserbase/server` and call its `runOnce` from the host scheduler. Use the host's initialized DataSource and supply the maintenance actor's principal ID when creating the repository.

Run the job with `kind: "MAINTENANCE"`, `jobId: "maintenance.audit-retention"`, a bounded `batchSize` and `deadlineMilliseconds`, and the host's `auditRetentionSeconds` and `idempotencyRetentionSeconds`. The TypeORM store uses the remaining batch capacity after processing audit and idempotency records to prune expired rate-limit buckets. An existing schedule using this store also covers bucket cleanup after upgrading.

Monitor job outcomes, outbox lag and dead letters, payment and refund reconciliation age, and inventory retries. Use the authorized dead-letter operations to inspect the failure, repair its cause, and explicitly replay the event when safe. Check effects against the downstream provider before replaying an ambiguous result. The bundled payment provider is for deterministic examples and tests. Configure a production provider if the host moves funds.

The TypeORM outbox reports dead letters created while claiming work, including exhausted leases and available events already at the configured attempt limit. A run's `deadLettered` count includes these transitions and any dead letters created while finalizing failed attempts. Custom stores still implement `claim`. To include claim-time transitions in the run count, implement the optional `claimWithResult(input)` and return `{ claimed, deadLettered }` from the same atomic operation. Count only records moved to `DEAD_LETTER` by that claim.

Verified captures remain recorded even if the booking has closed. When a captured payment and a booking rejection both exist, the payment service records any refund due under the stored policy once, regardless of which event arrived first.

After a booking hold expires, the payment worker cancels an intent locally when the attempt history verifies the create job is on its first attempt and the intent has no provider observation or unresolved result. An earlier attempt or provider observation requires reconciliation with the existing intent identifier. A lookup miss leaves the provider outcome unresolved.

For a previously captured and rejected booking missing its policy refund request, run an authorized `paymentIntent.reconcile` with a fresh idempotency key so a confirmed capture can enqueue the request. The reference worker can also recover the request when an existing `booking.rejected` dead letter is replayed. If a manual refund reserved the refundable balance and later failed, verify its final outcome with the provider and use `refundIntent.createFull` for the remaining amount if due under the stored policy.

For a previously completed cancellation job whose intent is still `RECONCILING`, submit an authorized `paymentIntent.cancel` with a fresh idempotency key. When a cancellation dead letter exists, follow the normal reconciliation and replay procedure.

Upgrade waitlist workers before enabling booking writes on upgraded processes. The updated worker accepts existing release events and fixed-occurrence release events with the new `seriesRelease` marker. Those events use stored booking history to match eligible series entries against the released occurrence.

Restrict webhook worker egress to approved HTTPS destinations. The bundled webhook network policy checks resolved addresses, and the bundled transport connects to the approved address without following redirects. Keep access to private and local addresses disabled unless the host explicitly authorizes a required destination. Supply equivalent destination and redirect controls if you replace the network policy or transport. Apply destination controls separately to scheduling, SMTP, payment providers, and other host-owned integrations.

Use implicit TLS with a trusted relay certificate for SMTP authentication. The built-in transport supports plaintext SMTP without credentials for trusted relays.

When configuring SMTP, supply a host-owned `NotificationAudienceResolver`. For `waitlist.offered`, look up the offer booking using the event's organization ID and booking ID. Resolve delivery addresses using the booking's `createdByPrincipalId` within the same organization.

The TypeORM audit-retention job redacts SMTP recipient identifiers, addresses and rendered messages after 30 days for delivered, dead-lettered and terminal render-failure records. The render-failure window starts when the recipient's failure is recorded, regardless of when the outbox event finishes. When a claim exhausts a reduced attempt limit without starting another attempt, the dead-letter retention window uses the most recent completed attempt. Configure `notificationSnapshotRetentionSeconds` on the maintenance repository to change the window. The job retains stable delivery identities and outcomes. A replay can send to eligible recipients whose snapshots still exist.

When composing webhook administration, supply an `issuanceTransaction` that binds the subscription repository and audit store to the same database transaction. Pass the repository created by `createTypeOrmBookingDeliveryProgressRepository` as the booking delivery handler's `progress` to checkpoint completed effects across retries.

Supply `webhookSecrets` to `createTypeOrmMaintenanceJobRepository` so the audit-retention job can retire signing references when a subscription is disabled or its previous key expires. The reference composition includes the secret store. Retirement and redaction use the available maintenance batch capacity. External stores should allocate a distinct opaque reference per issuance and support idempotent removal. Reconcile provider-side allocations left unreferenced by process interruption before the subscription transaction commits.

Use the [backup and recovery procedure](RECOVERY.md) before changing storage or restoring an installation. See the [reference benchmark](BENCHMARKS.md) for recorded dataset, resource limits and latency conditions.
