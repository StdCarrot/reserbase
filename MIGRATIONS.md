# Database migrations

A Reserbase installation supports a dedicated PostgreSQL schema, a dedicated MySQL database or MySQL table prefix, and a SQLite table prefix in a database file. Keep the namespace and migration ledger the same in runtime, deployment, and recovery. Grant the deployment migration identity access to the chosen namespace and required schema changes. Scope the runtime identity to normal application operations.

- **PostgreSQL** — Provision the connection database and the ledger's schema. Leave the new Reserbase schema absent for the first migration, which creates it. Grant the migration identity `CREATE` on the connection database, `USAGE` on the ledger schema, and `CREATE` on that schema if TypeORM needs to create the ledger. Grant it DDL authority over the objects it migrates, read and write access to the ledger, and `USAGE` on the sequence that supplies ledger IDs if another role owns it. After migration, grant the runtime identity schema usage and the object privileges it needs, including ledger reads for diagnostics.
- **MySQL** — Provision the connection database and, for the dedicated-database strategy, the separate Reserbase database before applying migrations. Grant the migration identity DDL access to the Reserbase tables and read and write access to the ledger in the connection database. Grant `CREATE` in the connection database if TypeORM needs to create the ledger. With a table prefix, the tables and ledger both live in the connection database.
- **SQLite** — Use a persistent, writable file shared by the migration command and the single application process. Ensure the directory permits SQLite to create its supporting files. The CLI rejects `:memory:` for migration apply because the database would disappear when the command closes its connection.

TypeORM stores migration history in a table named `migrations` by default. It selects the ledger location from the DataSource connection and schema options. On PostgreSQL this is the configured DataSource schema or the connection's default schema. On MySQL it is the DataSource connection database. On SQLite it is the connected database file. Independently, the Reserbase namespace controls where its tables are created. A dedicated PostgreSQL schema or MySQL database for Reserbase can therefore differ from the ledger's location. A Reserbase table prefix does not change the ledger name.

For a separate ledger, set TypeORM's `migrationsTableName` on a custom DataSource. In a CLI-generated installation, export `databaseOptions = { migrationsTableName: "reservation_migrations" }` from the configured database adapter module. Use the same table name for migration commands, runtime diagnostics, and recovery. Before adopting a different name on an existing installation, plan an explicit ledger migration and validate the retained history on a restored backup.

Before upgrading, review migration changes and rehearse them against a restored backup with the same engine and namespace. Check the volume of rows touched, lock duration, and any data backfill. Reserve a maintenance window where lock contention or MySQL DDL could interrupt application traffic. Pause writers and scheduled jobs when old and new schemas cannot accept concurrent writes. Record the current migration ledger and [take a restorable backup](RECOVERY.md).

```sh
pnpm exec reserbase migrate --dry-run
pnpm exec reserbase migrate --apply
```

The preview reports the dialect, namespace strategy, and packaged migration count offline. Export or inject the configured connection variable into the migration process before apply. The CLI reads the process environment. A Next.js `.env.local` file alone does not configure the CLI. If the installation config names a database adapter module, its exported `databaseOptions` supplies host entities and migrations to the same DataSource factory used at runtime. Apply runs pending migrations explicitly and closes its connection. Inspect the apply result, then check the migration and readiness endpoints before enabling traffic. Application initialization opens the runtime connection. Keep TypeORM synchronization, schema dropping, and automatic startup migrations disabled.

Run apply with the CLI installed in the target host. PostgreSQL and MySQL apply acquire a database session lock for the configured ledger before reading the migration plan. SQLite uses a lock directory beside the canonical database file. Apply fails when the lock is already held. If a SQLite migration process is interrupted, confirm it stopped, inspect the database and ledger, and remove the stale `.migration-lock` directory only after reconciling state. Coordinate custom migration tools, host migrations using a different ledger, and deployments connecting through pooling proxies with one deployment lock. Use a direct or session-preserving connection for PostgreSQL migration apply.

Reference deployments with a persistent SQLite path must apply the repository's TypeORM migrations to that file before startup. Use the CLI SQLite configuration with the default `rb_` prefix and default `migrations` ledger and point it at the same `RESERBASE_DATABASE_PATH`. The reference process requires the existing migrated file and the [credential protection key](OPERATIONS.md#ingress-and-credentials).

The default TypeORM transaction mode is `all`. If a host or extension migration declares its own transaction setting, export `migrationsTransactionMode: "each"` in `databaseOptions`. In that mode each successful migration records its own progress, and a migration that explicitly sets `transaction = false` runs without a transaction. If a later migration fails, inspect the ledger before resuming.

Engine behavior controls rollback. PostgreSQL supports transactional DDL for ordinary schema operations, while MySQL DDL can commit independently of the enclosing migration transaction. An unsuccessful command can leave schema changes to reconcile even when its ledger entry is absent. Compare the installed objects and ledger against the expected migration state and follow [recovery and forward repair](RECOVERY.md).

## MySQL identifier equality

Provision a new Reserbase database with `CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin` before running its first migration. With a table prefix, provision the connection database with this default. The collation compares case, accents, and trailing spaces exactly for inherited identifier columns. MySQL preserves the existing collation of installed columns when a database default changes.

Use the following read-only queries with an account that can inspect the Reserbase namespace and its referencing host schemas. Replace `reservation_database` with the schema that owns the Reserbase tables. For a prefix namespace, replace `rb_` with the installed prefix. For a database namespace, use an empty prefix and review the named Reserbase tables in the results.

```sql
SELECT TABLE_NAME, COLUMN_NAME, CHARACTER_SET_NAME, COLLATION_NAME
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = 'reservation_database'
  AND LEFT(TABLE_NAME, CHAR_LENGTH('rb_')) = 'rb_'
  AND COLUMN_NAME REGEXP '(^id$|_id$)'
  AND COLLATION_NAME IS NOT NULL
  AND COLLATION_NAME <> 'utf8mb4_0900_bin'
ORDER BY TABLE_NAME, ORDINAL_POSITION;

SELECT CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME,
       REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
FROM information_schema.KEY_COLUMN_USAGE
WHERE (TABLE_SCHEMA = 'reservation_database'
       AND LEFT(TABLE_NAME, CHAR_LENGTH('rb_')) = 'rb_'
       AND REFERENCED_TABLE_NAME IS NOT NULL)
   OR (REFERENCED_TABLE_SCHEMA = 'reservation_database'
       AND LEFT(REFERENCED_TABLE_NAME, CHAR_LENGTH('rb_')) = 'rb_')
ORDER BY CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION;
```

For each affected foreign key, match child and parent rows on every column of the existing key and compare the matched identifier spellings. This example counts noncanonical principal references in the membership table of a prefix installation.

```sql
SELECT COUNT(*) AS noncanonical_principal_references
FROM rb_membership AS membership
JOIN rb_principal AS principal ON principal.principal_id = membership.principal_id
WHERE CAST(CONVERT(membership.principal_id USING utf8mb4) AS BINARY)
   <> CAST(CONVERT(principal.principal_id USING utf8mb4) AS BINARY);
```

Include nullable keys and references from host and extension schemas in the review. The operator who owns the identifiers resolves conflicts using the canonical parent spelling and checks affected unique keys, polymorphic references, and identifiers stored outside foreign keys.

Rehearse the column and foreign-key changes on a restored backup with the host and extension migrations. Pause writes and take a restorable backup before deploying the reviewed changes together. MySQL commits each DDL statement independently. Verify constraint definitions and row counts before resuming traffic. The bundled migrations preserve existing column collations and host-owned foreign keys.

## Upgrade notes

Upgrade application processes and workers with the same package set. Pause writes and job triggers, take a consistent backup, and apply migrations before starting the upgraded processes. Update [existing administration mounts](INSTALLATION.md#upgrade-an-existing-host) and check [custom repositories](docs/en/building-a-reservation-product.md#compose-public-operations) and [SDK availability calls](docs/en/booking-host.md#run-the-booking-flow) before deploying. Confirm authorized readiness and migration diagnostics, then resume workers and traffic. [Probe configuration and worker compatibility](OPERATIONS.md).

For rollback, stop the upgraded processes and triggers before reversing a migration or restoring the backup. Validate the schema and migration ledger with the earlier application on an isolated database. Before enabling workers or traffic, reconcile external effects, outstanding delivery work, and writes made since the backup. [Backup and recovery](RECOVERY.md).

| Migration | Change and rehearsal | Recovery boundary |
| --- | --- | --- |
| 22 | Adds `capacity_unit_basis` to resource requirements. Existing rows retain per-booking capacity through the `PER_BOOKING` default. Rehearse the table alteration and measure lock duration and any engine table rebuild on a representative copy. | The migration is forward-only. Schema 21 is the last pre-feature schema. To return to it, restore a pre-migration backup or explicitly review a repair that disables participant-based requirements before manually reversing the schema. Validate the earlier application against the repaired state. |
| 23 | Creates the offering invitation table and its foreign keys to offerings and memberships. It does not populate invitation grants. Rehearse the DDL with concurrent catalog activity representative of the deployment. | Reversal drops the invitation table. Retain a backup or export its grants before reversal and account for those grants before restoring invitation-based access. |
| 24 | Adds the original outbox availability delay. The migration backfills unattempted rows from their original schedule. Attempted rows keep an unknown original delay because a retry or replay may have already changed their availability. Rehearse the alteration and update on a copy with the production outbox volume. | Reversal drops the stored delay. Stop writers and workers before reversing, and account for queued delivery work before restoring an older application. |
| 25 | Adds persistent CalDAV sync state for each collection and updates stored generated series iCalendar data and ETags. The migration initializes the sync state from retained changes. Existing sync clients must refresh their local collection against the upgraded host. | Reversal restores the former series serialization and drops the persisted collection positions and retention boundaries. Rebuild client collections after rollback or restoration to avoid reusing tokens from a different database state. |
| 26 | Adds booking delivery checkpoints, a queue for retiring webhook secrets, and the nullable notification redaction timestamp. It normalizes stored webhook response media types, removing parameters and discarding invalid values. Existing notification snapshots remain until retention processing claims them. Maintenance finds expired or disabled webhook secrets from existing subscriptions. | Reversal drops the new checkpoints, queue, and timestamp. Drain secret retirement work and reconcile delivery state before reversal. Reversal cannot restore redacted notification snapshots or removed webhook media-type data. |

### Interrupted MySQL migration 26

Migration 26 uses the installed `outbox_record.event_id` character set and collation for the new checkpoint foreign key. Rehearse legacy upgrades with the database defaults and host foreign keys from the installation. The migration leaves the parent column and host constraints in place.

If apply stops with core migration 25 recorded and migration 26 absent, keep application writes and job triggers paused. Record the full ledger and take a backup of the interrupted state. In the configured core database or table prefix, inspect `booking_delivery_effect`, `webhook_secret_retirement` and its due index, `notification_delivery.redacted_at`, and the `webhook_delivery.response_content_type` backfill. MySQL can commit the DDL and some or all of the backfill before it records migration 26.

Rehearse reconciliation on an isolated restore. An operator who owns the schema can remove the migration 26 objects that already exist if their definitions match the completed DDL steps, any new tables are empty, an existing redaction column contains only `NULL`, and no host object depends on them. The retirement table can exist before its index is created. Remove the redaction column, then drop the retirement table, then drop the checkpoint table. Skip objects that are absent and retain the existing webhook rows, including media types already normalized. If these conditions fail, preserve the data and use a reviewed forward repair or restore the pre-upgrade backup. Keep the ledger with the state it records.

Run the normal migration command after reconciling the schema. The backfill can process already-normalized values again. Verify the checkpoint foreign key against the physical parent column, the retirement index and redaction column, and the migration 26 ledger entry. In the rehearsal, compare the retained webhook delivery IDs and row counts with the interrupted backup. Scan the stored content types in batches and confirm each value is `NULL` or agrees with migration 26 normalization. It keeps the lowercase media type without surrounding space or parameters and replaces invalid values with `NULL`. Confirm readiness before resuming writers and jobs.
