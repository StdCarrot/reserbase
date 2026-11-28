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

For a failed upgrade, stop application writes and job triggers. Record the deployed versions, the ledger, and actual database objects before deciding how to recover. Prefer a reviewed forward repair when the schema advanced or a migration cannot be reversed. Use a supported reverse migration only after confirming it preserves the data the earlier application expects. For a restore, select a known consistent backup and confirm which writes after its recovery point will be lost. Validate the restored schema and ledger without enabling traffic.

Keep the restored namespace and migration history together. A restored PostgreSQL schema with its matching ledger is already installed. When they disagree, investigate the mismatch before migration apply. Review the [upgrade notes](MIGRATIONS.md#upgrade-notes) for participant capacity and invitation-grant recovery before reverting either change.

Before reopening the host, check readiness, migration status, and booking and inventory invariants. Review pending outbox events, dead letters, and payment or refund intents against provider state. A database restore does not undo external effects, so reconcile ambiguous results before replaying jobs. Resume traffic and scheduling once the database, application, and provider state agree.

## Historical booking extension data

When upgrading a host that used series creation or replacement before those paths ran booking extension preparation, identify the offerings that required host-owned booking facts. For each affected offering, compare its series bookings with the extension records using both organization ID and booking ID. Include replaced or cancelled bookings if the extension retains their historical facts or links.

Reconcile missing or inconsistent links from authoritative host records through a reviewed, tenant-scoped repair. If the source facts cannot be established, have an authorized operator or customer confirm them before repairing the link or replacing the booking. Keep sensitive facts in the host extension store. The upgrade does not backfill historical facts from defaults, other series members, or unrelated bookings.
