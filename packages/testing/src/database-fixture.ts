import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { DataSource, type DataSourceOptions } from "typeorm";

export type DatabaseFixtureDialect = "postgres" | "mysql" | "sqlite";

export type DatabaseFixtureDataSourceConfiguration = Readonly<{
  entities: NonNullable<DataSourceOptions["entities"]>;
  migrations: NonNullable<DataSourceOptions["migrations"]>;
  synchronize: false;
}>;

export type DatabaseFixture = Readonly<{
  databaseName: string;
  dialect: DatabaseFixtureDialect;
  namespaceDatabaseName: string;
  createDataSource: (
    configuration: DatabaseFixtureDataSourceConfiguration,
  ) => DataSource;
  dispose: () => Promise<void>;
}>;

function environmentPort(name: string, fallback: number) {
  const value = process.env[name];

  if (value === undefined) {
    return fallback;
  }

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new TypeError(`${name} must be a valid TCP port`);
  }

  return port;
}

function fixtureIdentifier() {
  return `rb_test_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

function fixtureWithConnection(
  dialect: DatabaseFixtureDialect,
  databaseName: string,
  namespaceDatabaseName: string,
  connectionOptions: DataSourceOptions,
  dispose: () => Promise<void>,
): DatabaseFixture {
  return Object.freeze({
    databaseName,
    dialect,
    namespaceDatabaseName,
    createDataSource: (
      configuration: DatabaseFixtureDataSourceConfiguration,
    ) => new DataSource({
      ...connectionOptions,
      ...configuration,
    } as DataSourceOptions),
    dispose,
  });
}

async function createPostgresFixture() {
  const databaseName = fixtureIdentifier();
  const adminOptions = {
    type: "postgres" as const,
    host: process.env.RESERBASE_POSTGRES_HOST ?? "127.0.0.1",
    port: environmentPort("RESERBASE_POSTGRES_PORT", 55_432),
    username: process.env.RESERBASE_POSTGRES_USER ?? "postgres",
    password: process.env.RESERBASE_POSTGRES_PASSWORD,
    database: process.env.RESERBASE_POSTGRES_ADMIN_DATABASE ?? "postgres",
  };
  const admin = new DataSource(adminOptions);

  await admin.initialize();
  try {
    await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.destroy();
  }

  return fixtureWithConnection(
    "postgres",
    databaseName,
    databaseName,
    { ...adminOptions, database: databaseName },
    async () => {
      const cleanup = new DataSource(adminOptions);
      await cleanup.initialize();
      try {
        await cleanup.query(
          `DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`,
        );
      } finally {
        await cleanup.destroy();
      }
    },
  );
}

async function createMysqlFixture() {
  const databaseName = fixtureIdentifier();
  const namespaceDatabaseName = `${databaseName}_core`;
  const adminOptions = {
    type: "mysql" as const,
    host: process.env.RESERBASE_MYSQL_HOST ?? "127.0.0.1",
    port: environmentPort("RESERBASE_MYSQL_PORT", 53_306),
    username: process.env.RESERBASE_MYSQL_USER ?? "root",
    password: process.env.RESERBASE_MYSQL_PASSWORD,
    database: process.env.RESERBASE_MYSQL_ADMIN_DATABASE ?? "mysql",
  };
  const admin = new DataSource(adminOptions);
  let createdHostDatabase = false;

  await admin.initialize();
  try {
    await admin.query(`CREATE DATABASE \`${databaseName}\``);
    createdHostDatabase = true;
    await admin.query(`CREATE DATABASE \`${namespaceDatabaseName}\``);
  } catch (error) {
    if (createdHostDatabase) {
      await admin.query(`DROP DATABASE IF EXISTS \`${databaseName}\``);
    }
    throw error;
  } finally {
    await admin.destroy();
  }

  return fixtureWithConnection(
    "mysql",
    databaseName,
    namespaceDatabaseName,
    { ...adminOptions, database: databaseName },
    async () => {
      const cleanup = new DataSource(adminOptions);
      await cleanup.initialize();
      try {
        try {
          await cleanup.query(
            `DROP DATABASE IF EXISTS \`${namespaceDatabaseName}\``,
          );
        } finally {
          await cleanup.query(`DROP DATABASE IF EXISTS \`${databaseName}\``);
        }
      } finally {
        await cleanup.destroy();
      }
    },
  );
}

async function createSqliteFixture() {
  const directory = await mkdtemp(join(tmpdir(), "reserbase-sqlite-"));
  const databaseName = join(directory, "compatibility.sqlite");

  return fixtureWithConnection(
    "sqlite",
    databaseName,
    databaseName,
    {
      type: "better-sqlite3",
      database: databaseName,
    },
    async () => {
      await rm(directory, { recursive: true, force: true });
    },
  );
}

export async function createDatabaseFixture(
  dialect: DatabaseFixtureDialect,
): Promise<DatabaseFixture> {
  if (dialect === "postgres") {
    return createPostgresFixture();
  }

  if (dialect === "mysql") {
    return createMysqlFixture();
  }

  return createSqliteFixture();
}
