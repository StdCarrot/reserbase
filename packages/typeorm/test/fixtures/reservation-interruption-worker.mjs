import { DataSource } from "typeorm";

let dataSource;

async function close() {
  if (dataSource?.isInitialized) {
    await dataSource.destroy();
  }
}

function report(type, value = {}) {
  process.send?.({ type, ...value });
}

process.on("message", async (message) => {
  if (message?.type !== "run") {
    return;
  }
  try {
    dataSource = new DataSource(message.dataSourceOptions);
    await dataSource.initialize();
    const runner = dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      for (const statement of message.statements) {
        await runner.query(statement.sql, statement.parameters);
      }
      if (message.phase === "BEFORE_COMMIT") {
        report("ready");
        return;
      }
      await runner.commitTransaction();
      report("ready");
    } catch (error) {
      if (runner.isTransactionActive) {
        await runner.rollbackTransaction();
      }
      throw error;
    }
  } catch (error) {
    report("error", {
      error: error instanceof Error ? error.stack ?? error.message : String(error),
    });
    await close();
    process.exitCode = 1;
  }
});

process.on("disconnect", () => {
  void close().finally(() => process.exit());
});
