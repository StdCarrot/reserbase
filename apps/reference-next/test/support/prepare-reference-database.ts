import { open } from "node:fs/promises";
import { createDatabaseNamespace, createReserbaseDataSourceConfiguration } from "@reserbase/typeorm";
import { DataSource } from "typeorm";

export async function prepareReferenceDatabase(database: string) {
  const file = await open(database, "wx", 0o600);
  await file.close();
  const source = new DataSource({
    ...createReserbaseDataSourceConfiguration(createDatabaseNamespace({ dialect: "sqlite" })),
    type: "better-sqlite3",
    database,
    fileMustExist: true,
  });
  await source.initialize();
  try {
    await source.runMigrations();
  } finally {
    await source.destroy();
  }
}
