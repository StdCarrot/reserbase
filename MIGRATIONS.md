# Database migrations

A Reserbase installation supports a dedicated PostgreSQL schema, a dedicated MySQL database or MySQL table prefix, and a SQLite table prefix in a database file. Keep the namespace and migration ledger the same in runtime, deployment, and recovery. Grant the deployment migration identity access to the chosen namespace and required schema changes. Scope the runtime identity to normal application operations.

Before upgrading, review migration changes and rehearse them against a restored backup with the same engine and namespace. Check the volume of rows touched, lock duration, and any data backfill. Reserve a maintenance window where lock contention or MySQL DDL could interrupt application traffic. Pause writers and scheduled jobs when old and new schemas cannot accept concurrent writes. Record the current migration ledger and [take a restorable backup](RECOVERY.md).

```sh
pnpm exec reserbase migrate --dry-run
pnpm exec reserbase migrate --apply
```

The preview reports the dialect, namespace strategy, and packaged migration count offline. Apply uses the configured connection and namespace. If the installation config names a database adapter module, its exported `databaseOptions` supplies host entities and migrations to the same DataSource factory used at runtime. Apply runs pending migrations explicitly and closes its connection. Inspect the apply result, then check the migration and readiness endpoints before enabling traffic. Application initialization opens the runtime connection. Keep TypeORM synchronization, schema dropping, and automatic startup migrations disabled.

Engine behavior controls rollback. PostgreSQL supports transactional DDL for ordinary schema operations, while MySQL DDL can commit independently of the enclosing migration transaction. Some migrations are forward-only. An unsuccessful command can leave schema changes to reconcile even when its ledger entry is absent. Compare the installed objects and ledger against the expected migration state and follow [recovery and forward repair](RECOVERY.md).
