import { DataSource } from "typeorm";

let dataSource;

function report(type, value = {}) {
  process.send?.({ type, ...value });
}

function port(name, fallback) {
  const supplied = process.env[name];
  return supplied === undefined ? fallback : Number(supplied);
}

function connectionOptions(message) {
  if (message.dialect === "postgres") {
    return {
      type: "postgres",
      host: process.env.RESERBASE_POSTGRES_HOST ?? "127.0.0.1",
      port: port("RESERBASE_POSTGRES_PORT", 55_432),
      username: process.env.RESERBASE_POSTGRES_USER ?? "postgres",
      password: process.env.RESERBASE_POSTGRES_PASSWORD,
      database: message.databaseName,
    };
  }
  if (message.dialect === "mysql") {
    return {
      type: "mysql",
      host: process.env.RESERBASE_MYSQL_HOST ?? "127.0.0.1",
      port: port("RESERBASE_MYSQL_PORT", 53_306),
      username: process.env.RESERBASE_MYSQL_USER ?? "root",
      password: process.env.RESERBASE_MYSQL_PASSWORD,
      database: message.databaseName,
    };
  }
  if (message.dialect === "sqlite") {
    return { type: "better-sqlite3", database: message.databaseName };
  }
  throw new TypeError("Stage 5 interruption dialect is invalid.");
}

process.on("message", async (message) => {
  if (message?.type !== "run") return;
  try {
    const adapter = await import(message.adapterUrl);
    const namespace = adapter.createDatabaseNamespace(message.namespace);
    const configuration = adapter.createReserbaseDataSourceConfiguration(namespace);
    dataSource = new DataSource({
      ...connectionOptions(message),
      entities: [...configuration.entities],
      migrations: [...configuration.migrations],
    });
    await dataSource.initialize();
    const repository = adapter.createTypeOrmOutboxRepository(dataSource);
    if (message.phase === "AFTER_CLAIM") {
      const claimed = await repository.claim({
        jobId: message.jobId,
        batchSize: 1,
        attemptLimit: message.attemptLimit,
        leaseOwner: message.leaseOwner,
        leaseDurationSeconds: 30,
      });
      if (claimed.length !== 1) {
        throw new Error("Stage 5 interruption worker did not claim one event.");
      }
      report("ready", { eventId: claimed[0].eventId });
      return;
    }
    const runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await adapter.createTypeOrmOutboxRepository(dataSource, runner.manager).append({
      schemaVersion: 1,
      eventId: message.eventId,
      eventType: "booking.created",
      scope: { kind: "ORGANIZATION", organizationId: message.organizationId },
      aggregate: { type: "booking", id: `booking-${message.eventId}` },
      payload: { phase: message.phase },
      jobId: message.jobId,
      attemptLimit: message.attemptLimit,
    });
    if (message.phase === "AFTER_COMMIT") await runner.commitTransaction();
    report("ready", { eventId: message.eventId });
  } catch (error) {
    report("error", {
      error: error instanceof Error ? error.stack ?? error.message : String(error),
    });
  }
});

process.on("disconnect", () => {
  void (dataSource?.isInitialized ? dataSource.destroy() : Promise.resolve())
    .finally(() => process.exit());
});
