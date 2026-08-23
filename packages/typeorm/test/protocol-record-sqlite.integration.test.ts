import { DataSource } from "typeorm";
import { describe, expect, test } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "../src/index.js";
import { namespaceTableName } from "../src/namespace.js";

const compatibilityProofBaseTableName = "compatibility_proof";
const protectionGuardBaseTableName = "protocol_protection_guard";
const protectionGuardEntityName = "ReserbaseProtocolProtectionGuard";
const protocolRecordBaseTableName = "protocol_record";
const protocolRecordEntityName = "ReserbaseProtocolRecord";

async function sqliteTableExists(dataSource: DataSource, tableName: string) {
  const rows = await dataSource.query(
    `SELECT COUNT(*) AS "tableCount"
     FROM sqlite_master
     WHERE type = 'table' AND name = ?`,
    [tableName],
  ) as Array<{ tableCount: number }>;

  return Number(rows[0]?.tableCount) === 1;
}

describe("SQLite protocol-record migration", () => {
  test("applies second in order, persists a record, and reverts without residue", async () => {
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "auth_",
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const protocolMigrations = configuration.migrations.slice(0, 2);
    const compatibilityTableName = namespaceTableName(
      namespace,
      compatibilityProofBaseTableName,
    );
    const protocolTableName = namespaceTableName(
      namespace,
      protocolRecordBaseTableName,
    );
    const protectionGuardTableName = namespaceTableName(
      namespace,
      protectionGuardBaseTableName,
    );
    const dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...protocolMigrations],
      synchronize: configuration.synchronize,
    });

    try {
      expect(configuration.synchronize).toBe(false);
      expect(configuration.entities
        .slice(0, 3)
        .map(({ options }) => options.name))
        .toEqual([
          "ReserbaseCompatibilityProof",
          protectionGuardEntityName,
          protocolRecordEntityName,
        ]);
      expect(protocolMigrations).toHaveLength(2);
      expect(configuration.migrations).toHaveLength(11);

      await dataSource.initialize();
      expect(await sqliteTableExists(dataSource, compatibilityTableName))
        .toBe(false);
      expect(await sqliteTableExists(dataSource, protocolTableName)).toBe(false);
      expect(await sqliteTableExists(dataSource, protectionGuardTableName))
        .toBe(false);

      const applied = await dataSource.runMigrations();

      expect(applied.map(({ name }) => name.slice(-13))).toEqual([
        "0000000000001",
        "0000000000002",
      ]);
      expect(await sqliteTableExists(dataSource, compatibilityTableName))
        .toBe(true);
      expect(await sqliteTableExists(dataSource, protocolTableName)).toBe(true);
      expect(await sqliteTableExists(dataSource, protectionGuardTableName))
        .toBe(true);

      await dataSource.getRepository(protectionGuardEntityName).insert({
        guardKey: "protocol-record-v1",
        protectionKeyId: "protection-key-1",
      });

      const expiresAt = new Date("2030-01-01T00:00:00.000Z");
      const repository = dataSource.getRepository(protocolRecordEntityName);
      await repository.insert({
        model: "AuthorizationCode",
        identifierKey: "identifier-key-1",
        recordEnvelope: "protected-record-1",
        protectionKeyId: "protection-key-1",
        payload: JSON.stringify({ grantId: "grant-1" }),
        grantId: "grant-1",
        userCodeKey: null,
        uidKey: null,
        expiresAt,
        consumedAt: null,
      });
      await expect(repository.findOneByOrFail({
        model: "AuthorizationCode",
        identifierKey: "identifier-key-1",
      })).resolves.toMatchObject({
        payload: JSON.stringify({ grantId: "grant-1" }),
        grantId: "grant-1",
        expiresAt,
      });

      await dataSource.undoLastMigration();

      expect(await sqliteTableExists(dataSource, protocolTableName)).toBe(false);
      expect(await sqliteTableExists(dataSource, protectionGuardTableName))
        .toBe(false);
      expect(await sqliteTableExists(dataSource, compatibilityTableName))
        .toBe(true);

      await dataSource.undoLastMigration();

      expect(await sqliteTableExists(dataSource, compatibilityTableName))
        .toBe(false);
      expect(await sqliteTableExists(dataSource, protocolTableName)).toBe(false);
      expect(await sqliteTableExists(dataSource, protectionGuardTableName))
        .toBe(false);
    } finally {
      if (dataSource.isInitialized) {
        await dataSource.destroy();
      }
    }
  });
});
