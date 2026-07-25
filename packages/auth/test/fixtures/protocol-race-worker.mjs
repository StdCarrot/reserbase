import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { DataSource } from "typeorm";
import { createServer } from "vite";

const configuration = JSON.parse(
  Buffer.from(process.env.RESERBASE_RACE_WORKER, "base64url").toString("utf8"),
);
const coreSource = fileURLToPath(
  new URL("../../../core/src/index.ts", import.meta.url),
);
const vite = await createServer({
  appType: "custom",
  logLevel: "silent",
  resolve: {
    alias: [
      {
        find: /^@reserbase\/core$/,
        replacement: coreSource,
      },
    ],
  },
  server: { middlewareMode: true },
});

let dataSource;
let result;
try {
  const [{ createTypeormOidcAdapter }, typeormPackage] = await Promise.all([
    vite.ssrLoadModule("/packages/auth/src/typeorm-oidc-adapter.ts"),
    vite.ssrLoadModule("/packages/typeorm/src/index.ts"),
  ]);
  const namespace = typeormPackage.createDatabaseNamespace({
    dialect: "sqlite",
    tablePrefix: configuration.tablePrefix,
  });
  const dataSourceConfiguration =
    typeormPackage.createReserbaseDataSourceConfiguration(namespace);
  dataSource = new DataSource({
    type: "better-sqlite3",
    database: configuration.database,
    busyTimeout: 5_000,
    entities: [...dataSourceConfiguration.entities],
    migrations: [...dataSourceConfiguration.migrations],
    synchronize: dataSourceConfiguration.synchronize,
  });
  await dataSource.initialize();

  const connection = dataSource.driver.databaseConnection;
  connection.function("reserbase_hold_first_record", () => {
    if (configuration.holdReady !== undefined) {
      writeFileSync(configuration.holdReady, "ready", "utf8");
      while (!existsSync(configuration.holdRelease)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    return null;
  });

  const adapter = createTypeormOidcAdapter(
    dataSource,
    Buffer.from(configuration.protectionKey, "base64url"),
  )(configuration.model);

  if (configuration.mutationReady !== undefined) {
    const repository = dataSource.getRepository("ReserbaseProtocolRecord");
    if (configuration.operation === "consume") {
      const createQueryBuilder = repository.createQueryBuilder.bind(repository);
      repository.createQueryBuilder = (...arguments_) => {
        writeFileSync(configuration.mutationReady, "ready", "utf8");
        return createQueryBuilder(...arguments_);
      };
    } else {
      const deleteRecords = repository.delete.bind(repository);
      repository.delete = async (...arguments_) => {
        writeFileSync(configuration.mutationReady, "ready", "utf8");
        while (!existsSync(configuration.mutationRelease)) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return deleteRecords(...arguments_);
      };
    }
  }

  if (configuration.startReady !== undefined) {
    writeFileSync(configuration.startReady, "ready", "utf8");
    while (!existsSync(configuration.startRelease)) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  if (configuration.operationStarted !== undefined) {
    writeFileSync(configuration.operationStarted, "started", "utf8");
  }

  try {
    if (configuration.operation === "upsert") {
      await adapter.upsert(configuration.identifier, {
        grantId: configuration.grantId,
        jti: configuration.identifier,
      }, 300);
    } else if (configuration.operation === "consume") {
      await adapter.consume(configuration.identifier);
    } else if (configuration.operation === "destroy") {
      await adapter.destroy(configuration.identifier);
    } else if (configuration.operation === "revokeByGrantId") {
      await adapter.revokeByGrantId(configuration.grantId);
    } else {
      throw new TypeError("Unsupported race-worker operation.");
    }
    result = { status: "fulfilled" };
  } catch (error) {
    result = { status: "rejected", error: String(error) };
  }
} finally {
  if (dataSource?.isInitialized) {
    await dataSource.destroy();
  }
  await vite.close();
  if (result !== undefined) {
    writeFileSync(configuration.resultFile, JSON.stringify(result), "utf8");
  }
}
