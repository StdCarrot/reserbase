# Backup and recovery

Back up the Reserbase namespace, migration ledger, and related host and extension data at a consistent point. Preserve the matching application versions, namespace configuration, and access to encryption keys and provider credentials. Keep secrets separate from ordinary database dumps and restore them through the secret store. Test recovery to an isolated database before relying on a backup for an upgrade.

Use an engine-supported consistent backup. Include the configured TypeORM migration ledger even if it lives outside the Reserbase schema or database, or if its name has no Reserbase table prefix. [Locate the ledger](MIGRATIONS.md).

- **PostgreSQL** — Use `pg_dump` to capture the application database, including the Reserbase schema, ledger, and related host objects. Restore an archive with `pg_restore` into a fresh isolated database. Provision the roles and privileges needed for the restored objects.
- **MySQL** — Include the connection database and any separate Reserbase database in one coordinated backup. With table prefixes, include the host dependencies and ledger alongside the prefixed tables. Restore the dump on an isolated server with the expected database names, then confirm both the ledger and the Reserbase tables are readable.
- **SQLite** — Quiesce the writer and use the SQLite backup facility to include committed data in write-ahead logging. Restore into a fresh file and run an integrity check before pointing a host at it.

```sh
# Use fresh backup and restore filenames in a protected directory.
sqlite3 reservations.sqlite '.backup reservations-backup.sqlite'
sqlite3 reservations-backup.sqlite '.backup reservations-restored.sqlite'
sqlite3 reservations-restored.sqlite 'PRAGMA integrity_check;'
```

Expect `ok` from the SQLite integrity check. Compare the restored ledger with the recorded migration history and verify representative booking data.

For a failed upgrade, stop application writes and job triggers. Record the deployed versions, the ledger, and actual database objects before deciding how to recover. If MySQL stopped before recording migration 26, follow the [schema reconciliation procedure](MIGRATIONS.md#interrupted-mysql-migration-26). Prefer a reviewed forward repair when the schema advanced or a migration cannot be reversed. Use a supported reverse migration only after confirming it preserves the data the earlier application expects. For a restore, select a known consistent backup and confirm which writes after its recovery point will be lost. Validate the restored schema and ledger without enabling traffic.

Keep the restored namespace and migration history together. Start the matching application version on the isolated restore and check readiness and migration status. An incompatible or unavailable result can indicate a partial restore, a namespace mismatch, or a ledger newer than the application. Compare the actual objects and full ledger with the backup before applying migrations. Review the [upgrade notes](MIGRATIONS.md#upgrade-notes) before reversing a migration.

Before reopening the host, check readiness, migration status, and booking and inventory invariants. Review pending outbox events, dead letters, and payment or refund intents against provider state. A database restore does not undo external effects, so reconcile ambiguous results before replaying jobs. Resume traffic and scheduling once the database, application, and provider state agree.

## External webhook secret stores

When a host uses an external webhook secret store, coordinate its recovery point and recovery access with the database backup. Include the current and still-valid previous signing references and key IDs for active subscriptions in the rehearsal. Compare the restored references and the pending retirement queue with the secret store before enabling delivery or retirement. A reference in the restored database can point to a secret retired after that database snapshot.

Verify that each signing reference still in use resolves in the restored environment, and reconcile pending retirement against those live references. Recover a missing secret only if it remains trusted and the store can restore the matching reference. Otherwise rotate or reissue the subscription secret, update the recipient, and verify a signed test delivery before resuming the affected jobs. Rehearse using an isolated store and recipients. The reference store keeps its encrypted signing references in the database and uses the protection key below.

## Reference credential protection

Restore the stable `RESERBASE_CREDENTIAL_PROTECTION_KEY` used when the persistent reference database was backed up. Verify credential use, webhook delivery, and the reference payment callback against isolated provider configuration. Keep the old key for backups that still depend on it.

Changing the key requires a coordinated migration of protected data and a matching change to the reference payment callback signing configuration. Pause traffic and scheduled delivery, reconcile pending work, and migrate recoverable secrets through a host-owned key migration or reissue the affected credentials. Migrate the OAuth storage key guard together with the OAuth records protected by its key. If those records cannot be migrated, invalidate them and rebuild the guard for the new key as part of the same cutover. Either re-protect the OAuth signing keys under the new key while preserving their public keys and key IDs, or coordinate a signing-key rotation with the clients that verify them. Verify the published JWKS and test OAuth issuance and validation before restoring access. Replace webhook secrets and update recipient configuration before resuming delivery.

If an older reference process used a process-local key that is no longer available, follow a reviewed recovery plan for the affected authentication persistence before restoring sign-in or OAuth authorization. Rebuild the OAuth storage key guard and recover or replace signing keys, then reauthorize clients and re-enroll or reissue affected credentials. Replace unavailable webhook secrets and reconcile the provider state before replaying delivery jobs.

## Historical booking extension data

When upgrading a host that used series creation or replacement before those paths ran booking extension preparation, identify the offerings that required host-owned booking facts. For each affected offering, compare its series bookings with the extension records using both organization ID and booking ID. Include replaced or cancelled bookings if the extension retains their historical facts or links.

Reconcile missing or inconsistent links from authoritative host records through a reviewed, tenant-scoped repair. If the source facts cannot be established, have an authorized operator or customer confirm them before repairing the link or replacing the booking. Keep sensitive facts in the host extension store. The upgrade does not backfill historical facts from defaults, other series members, or unrelated bookings.
