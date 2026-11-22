# Backup and recovery

Back up the Reserbase namespace, migration ledger, and related host and extension data at a consistent point. Preserve the matching application versions, namespace configuration, and access to encryption keys and provider credentials. Keep secrets separate from ordinary database dumps and restore them through the secret store. Test recovery to an isolated database before relying on a backup for an upgrade.

Use an engine-supported consistent backup. In PostgreSQL include the dedicated schema and any required host objects. In MySQL include the dedicated database or every Reserbase object and ledger covered by the prefix, with dependent host objects as needed. In SQLite quiesce the writer and use the SQLite backup facility or a verified complete database snapshot that accounts for write-ahead logging.

For a failed upgrade, stop application writes and job triggers. Record the deployed versions, the ledger, and actual database objects before deciding how to recover. Prefer a reviewed forward repair when the schema advanced or a migration cannot be reversed. Use a supported reverse migration only after confirming it preserves the data the earlier application expects. For a restore, select a known consistent backup and confirm which writes after its recovery point will be lost. Validate the restored schema and ledger without enabling traffic.

Before reopening the host, check readiness, migration status, and booking and inventory invariants. Review pending outbox events, dead letters, and payment or refund intents against provider state. A database restore does not undo external effects, so reconcile ambiguous results before replaying jobs. Resume traffic and scheduling once the database, application, and provider state agree.
