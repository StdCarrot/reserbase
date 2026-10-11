import { DataSource } from "typeorm";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
  createTypeOrmOutboxRepository,
} from "../../dist/index.js";

let dataSource;

function report(type, value = {}) {
  process.send?.({ type, ...value });
}

process.on("message", async (message) => {
  if (message?.type !== "run") return;
  try {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: message.tablePrefix,
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    dataSource = new DataSource({
      type: "better-sqlite3",
      database: message.database,
      entities: [...configuration.entities],
      migrations: [...configuration.migrations],
    });
    await dataSource.initialize();
    if (message.phase === "AFTER_CLAIM") {
      const claimed = await createTypeOrmOutboxRepository(dataSource).claim({
        jobId: message.jobId,
        batchSize: 1,
        attemptLimit: message.attemptLimit,
        leaseOwner: message.leaseOwner,
        leaseDurationSeconds: 30,
      });
      if (claimed.length !== 1) throw new Error("Interruption worker did not claim one event.");
      report("ready", { eventId: claimed[0].eventId });
      return;
    }
    const runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await createTypeOrmOutboxRepository(dataSource, runner.manager).append({
      schemaVersion: 1,
      eventId: message.eventId,
      eventType: "booking.created",
      scope: { kind: "ORGANIZATION", organizationId: "organization-a" },
      aggregate: { type: "booking", id: `booking-${message.eventId}` },
      payload: { phase: message.phase },
      jobId: message.jobId,
      attemptLimit: 3,
    });
    if (message.phase === "AFTER_COMMIT") await runner.commitTransaction();
    report("ready");
  } catch (error) {
    report("error", { error: error instanceof Error ? error.stack ?? error.message : String(error) });
  }
});

process.on("disconnect", () => {
  void (dataSource?.isInitialized ? dataSource.destroy() : Promise.resolve())
    .finally(() => process.exit());
});
