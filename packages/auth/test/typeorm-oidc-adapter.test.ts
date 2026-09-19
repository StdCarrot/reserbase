import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Adapter, AdapterPayload } from "oidc-provider";
import { DataSource } from "typeorm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  createDatabaseNamespace,
  createReserbaseDataSourceConfiguration,
} from "../../typeorm/src/index.js";

type AdapterFactory = (model: string) => Adapter;
type StoredProtocolRecord = {
  consumedAt: Date | null;
  expiresAt: Date | null;
  grantId: string | null;
  identifierKey: string;
  model: string;
  payload: string;
  protectionKeyId: string;
  recordEnvelope: string;
  uidKey: string | null;
  userCodeKey: string | null;
};

const protocolRecordEntityName = "ReserbaseProtocolRecord";
const credentialProtectionKey = randomBytes(32);
const protocolRaceWorker = new URL(
  "./fixtures/protocol-race-worker.mjs",
  import.meta.url,
);

type RaceWorkerConfiguration = Readonly<{
  database: string;
  grantId: string;
  holdReady?: string;
  holdRelease?: string;
  identifier: string;
  model: string;
  mutationReady?: string;
  mutationRelease?: string;
  operation: "consume" | "destroy" | "revokeByGrantId" | "upsert";
  operationStarted?: string;
  protectionKey: string;
  resultFile: string;
  startReady?: string;
  startRelease?: string;
  tablePrefix: string;
}>;

type RaceWorkerResult = Readonly<{
  error?: string;
  status: "fulfilled" | "rejected";
}>;

function startRaceWorker(configuration: RaceWorkerConfiguration) {
  const child = spawn(process.execPath, [protocolRaceWorker.pathname], {
    cwd: new URL("../../..", import.meta.url),
    env: {
      ...process.env,
      RESERBASE_RACE_WORKER: Buffer.from(
        JSON.stringify(configuration),
        "utf8",
      ).toString("base64url"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const completed = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Protocol race worker exited ${code}: ${stderr}`));
      }
    });
  });
  return { child, completed };
}

async function stopRaceWorker(
  worker: ReturnType<typeof startRaceWorker> | undefined,
) {
  if (worker === undefined) {
    return;
  }
  const settled = await Promise.race([
    worker.completed.then(() => true, () => true),
    delay(2_000).then(() => false),
  ]);
  if (!settled) {
    worker.child.kill("SIGKILL");
  }
  await Promise.allSettled([worker.completed]);
}

async function waitForFile(path: string, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      await readFile(path, "utf8");
      return true;
    } catch {
      await delay(10);
    }
  }
  return false;
}

async function readRaceResult(path: string) {
  return JSON.parse(await readFile(path, "utf8")) as RaceWorkerResult;
}

async function createRaceDatabase() {
  const directory = await mkdtemp(join(tmpdir(), "reserbase-auth-race-"));
  const database = join(directory, "protocol.sqlite");
  const tablePrefix = "race_";
  const configuration = createReserbaseDataSourceConfiguration(
    createDatabaseNamespace({ dialect: "sqlite", tablePrefix }),
  );
  const raceDataSource = new DataSource({
    type: "better-sqlite3",
    database,
    entities: [...configuration.entities],
    migrations: [...configuration.migrations],
    synchronize: configuration.synchronize,
  });
  await raceDataSource.initialize();
  await raceDataSource.runMigrations();
  return {
    dataSource: raceDataSource,
    database,
    directory,
    tablePrefix,
  };
}

describe("oidc-provider TypeORM adapter contract", () => {
  let dataSource: DataSource;
  let adapterFactory: AdapterFactory;

  beforeEach(async () => {
    const configuration = createReserbaseDataSourceConfiguration(
      createDatabaseNamespace({ dialect: "sqlite", tablePrefix: "auth_" }),
    );
    dataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [...configuration.entities],
      migrations: [...configuration.migrations],
      synchronize: configuration.synchronize,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();

    const { createTypeormOidcAdapter } = await import(
      "../src/typeorm-oidc-adapter.js"
    );
    expect(
      createTypeormOidcAdapter,
      "@reserbase/auth must provide its internal oidc-provider adapter factory",
    ).toBeTypeOf("function");
    adapterFactory = createTypeormOidcAdapter(
      dataSource,
      credentialProtectionKey,
    );
  });

  afterEach(async () => {
    if (dataSource.isInitialized) {
      await dataSource.destroy();
    }
  });

  test("implements the complete oidc-provider adapter shape", () => {
    const adapter = adapterFactory("AccessToken");

    expect(Object.keys(adapter).sort()).toEqual([
      "consume",
      "destroy",
      "find",
      "findByUid",
      "findByUserCode",
      "revokeByGrantId",
      "upsert",
    ]);
    for (const method of Object.values(adapter)) {
      expect(method).toBeTypeOf("function");
    }
  });

  test("upserts and reloads a bounded JSON payload by model and identifier", async () => {
    const adapter = adapterFactory("AuthorizationCode");
    const payload: AdapterPayload = {
      accountId: "principal-1",
      grantId: "grant-1",
      params: { scope: "openid profile" },
    };

    await adapter.upsert("credential-1", payload, 300);

    await expect(adapterFactory("AuthorizationCode").find("credential-1"))
      .resolves.toEqual(payload);
    await expect(adapterFactory("RefreshToken").find("credential-1"))
      .resolves.toBeUndefined();

    const record = await dataSource
      .getRepository<StoredProtocolRecord>(protocolRecordEntityName)
      .findOneByOrFail({
        model: "AuthorizationCode",
      });
    expect(JSON.parse(record.payload)).toEqual(payload);
    expect(record.expiresAt?.getTime()).toBeGreaterThan(Date.now());
  });

  test("keeps opaque identifiers and user codes out of every SQLite column", async () => {
    const adapter = adapterFactory("DeviceCode");
    const opaqueIdentifier = "opaque-device-credential-1";
    const userCode = "LOW-ENTROPY-USER-CODE";
    const payload: AdapterPayload = {
      accountId: "principal-1",
      extra: {
        sessions: [{
          cookie: "nested-cookie-1",
          jti: "nested-jti-1",
          uid: "nested-uid-1",
          userCode: "NESTED-USER-CODE",
        }],
      },
      grantId: "grant-1",
      jti: opaqueIdentifier,
      uid: "device-session-uid-1",
      userCode,
    };

    await adapter.upsert(opaqueIdentifier, payload, 300);

    const rows = await dataSource.query(
      'SELECT * FROM "auth_protocol_record"',
    ) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(opaqueIdentifier);
    expect(JSON.stringify(rows)).not.toContain(userCode);
    expect(JSON.stringify(rows)).not.toContain("device-session-uid-1");
    expect(JSON.stringify(rows)).not.toContain("nested-cookie-1");
    expect(JSON.stringify(rows)).not.toContain("nested-jti-1");
    expect(JSON.stringify(rows)).not.toContain("nested-uid-1");
    expect(JSON.stringify(rows)).not.toContain("NESTED-USER-CODE");

    await expect(adapter.find(opaqueIdentifier)).resolves.toEqual(payload);
    await expect(adapter.findByUserCode(userCode)).resolves.toEqual(payload);
    await expect(adapter.findByUid("device-session-uid-1"))
      .resolves.toEqual(payload);
  });

  test("rejects short, wrong, and ciphertext-tampering keys without disclosure", async () => {
    const { createTypeormOidcAdapter } = await import(
      "../src/typeorm-oidc-adapter.js"
    );
    expect(() => createTypeormOidcAdapter(
      dataSource,
      new Uint8Array(31),
    )).toThrow("Protocol credential protection configuration is invalid.");

    const adapter = adapterFactory("DeviceCode");
    const opaqueIdentifier = "opaque-device-credential-2";
    const userCode = "SECOND-LOW-ENTROPY-CODE";
    await adapter.upsert(opaqueIdentifier, {
      jti: opaqueIdentifier,
      uid: "device-session-uid-2",
      userCode,
    }, 300);

    const wrongKey = Uint8Array.from(credentialProtectionKey);
    wrongKey[0] ^= 0xff;
    const wrongKeyAdapter = createTypeormOidcAdapter(
      dataSource,
      wrongKey,
    )("DeviceCode");
    const wrongKeyError = await wrongKeyAdapter.find(opaqueIdentifier)
      .then(() => undefined, (error: unknown) => error);
    expect(String(wrongKeyError)).toBe(
      "TypeError: Protocol persistence operation failed.",
    );
    expect(String(wrongKeyError)).not.toContain(opaqueIdentifier);
    expect(String(wrongKeyError)).not.toContain(userCode);

    await dataSource.query(
      'UPDATE "auth_protocol_record" '
        + 'SET "record_envelope" = "record_envelope" || ?',
      ["tampered"],
    );
    const tamperError = await adapter.findByUserCode(userCode)
      .then(() => undefined, (error: unknown) => error);
    expect(String(tamperError)).toBe(
      "TypeError: Protocol persistence operation failed.",
    );
    expect(String(tamperError)).not.toContain(opaqueIdentifier);
    expect(String(tamperError)).not.toContain(userCode);
  });

  test("rejects same-model ciphertext and payload swaps between records", async () => {
    const repository = dataSource.getRepository<StoredProtocolRecord>(
      protocolRecordEntityName,
    );
    for (const swap of ["ciphertext", "payload", "both"] as const) {
      const model = `Swap${swap}`;
      const adapter = adapterFactory(model);
      const identifierA = `${swap}-identifier-a`;
      const identifierB = `${swap}-identifier-b`;
      await adapter.upsert(identifierA, {
        extra: { marker: `${swap}-payload-a` },
        jti: identifierA,
        uid: `${swap}-uid-a`,
        userCode: `${swap}-user-code-a`,
      }, 300);
      const rowA = await repository.findOneByOrFail({ model });
      await adapter.upsert(identifierB, {
        extra: { marker: `${swap}-payload-b` },
        jti: identifierB,
        uid: `${swap}-uid-b`,
        userCode: `${swap}-user-code-b`,
      }, 300);
      const rows = await repository.findBy({ model });
      const rowB = rows.find(
        ({ identifierKey }) => identifierKey !== rowA.identifierKey,
      )!;
      const protectedColumn = "recordEnvelope";
      const replacement: Record<string, unknown> = {};
      if (swap !== "payload") {
        replacement[protectedColumn] = rowB[
          protectedColumn as keyof StoredProtocolRecord
        ];
      }
      if (swap !== "ciphertext") {
        replacement.payload = rowB.payload;
      }
      await repository.update(
        { model, identifierKey: rowA.identifierKey },
        replacement,
      );

      const error = await adapter.find(identifierA)
        .then(() => undefined, (failure: unknown) => failure);
      expect(String(error)).toBe(
        "TypeError: Protocol persistence operation failed.",
      );
      expect(String(error)).not.toContain(identifierA);
      expect(String(error)).not.toContain(identifierB);
    }
  });

  test.each([
    "protectionKeyId",
    "uidKey",
    "userCodeKey",
  ] as const)("authenticates the %s record column", async (column) => {
    const model = `Tamper${column}`;
    const identifier = `tamper-${column}`;
    const adapter = adapterFactory(model);
    await adapter.upsert(identifier, {
      jti: identifier,
      uid: `uid-${column}`,
      userCode: `user-code-${column}`,
    }, 300);
    await dataSource.getRepository<StoredProtocolRecord>(
      protocolRecordEntityName,
    ).update({ model }, { [column]: "A".repeat(43) });

    await expect(adapter.find(identifier)).rejects.toThrow(
      "Protocol persistence operation failed.",
    );
  });

  test("establishes exactly one protection domain during a mixed-key race", async () => {
    const { createTypeormOidcAdapter } = await import(
      "../src/typeorm-oidc-adapter.js"
    );
    const otherKey = Uint8Array.from(credentialProtectionKey);
    otherKey[0] ^= 0xff;
    const first = createTypeormOidcAdapter(
      dataSource,
      credentialProtectionKey,
    )("AccessToken");
    const second = createTypeormOidcAdapter(
      dataSource,
      otherKey,
    )("AccessToken");

    const results = await Promise.allSettled([
      first.upsert("domain-a", { jti: "domain-a" }, 300),
      second.upsert("domain-b", { jti: "domain-b" }, 300),
    ]);

    expect(results.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const guards = await dataSource.query(
      'SELECT * FROM "auth_protocol_protection_guard"',
    ) as Array<Record<string, unknown>>;
    const records = await dataSource.query(
      'SELECT * FROM "auth_protocol_record"',
    ) as Array<Record<string, unknown>>;
    expect(guards).toHaveLength(1);
    expect(records).toHaveLength(1);
    expect(records[0]?.protection_key_id).toBe(guards[0]?.protection_key_id);
  });

  test("serializes same-key first writes through one protection guard", async () => {
    const first = adapterFactory("AccessToken");
    const second = adapterFactory("RefreshToken");

    await expect(Promise.all([
      first.upsert("same-domain-a", { jti: "same-domain-a" }, 300),
      second.upsert("same-domain-b", { jti: "same-domain-b" }, 300),
    ])).resolves.toHaveLength(2);

    const guards = await dataSource.query(
      'SELECT * FROM "auth_protocol_protection_guard"',
    ) as Array<Record<string, unknown>>;
    expect(guards).toHaveLength(1);
  });

  test.each([
    ["same", credentialProtectionKey, ["fulfilled", "fulfilled"]],
    [
      "different",
      Buffer.from(credentialProtectionKey).map((value, index) =>
        index === 0 ? value ^ 0xff : value
      ),
      ["fulfilled", "rejected"],
    ],
  ] as const)(
    "serializes %s-key first writes across separate processes",
    async (_description, secondKey, expectedStatuses) => {
      const race = await createRaceDatabase();
      const firstResultFile = join(race.directory, "first-result.json");
      const secondResultFile = join(race.directory, "second-result.json");
      const holdReady = join(race.directory, "hold-ready");
      const holdRelease = join(race.directory, "hold-release");
      const secondReady = join(race.directory, "second-ready");
      const secondStarted = join(race.directory, "second-started");
      const secondStartRelease = join(
        race.directory,
        "second-start-release",
      );
      let first: ReturnType<typeof startRaceWorker> | undefined;
      let second: ReturnType<typeof startRaceWorker> | undefined;
      try {
        await race.dataSource.query(
          'CREATE TRIGGER "race_hold_first_writer" '
            + 'BEFORE INSERT ON "race_protocol_record" '
            + "WHEN NEW.\"model\" = 'FirstWriteHold' "
            + 'BEGIN SELECT reserbase_hold_first_record(); END',
        );
        const shared = {
          database: race.database,
          grantId: "separate-process-grant",
          operation: "upsert" as const,
          tablePrefix: race.tablePrefix,
        };
        first = startRaceWorker({
          ...shared,
          holdReady,
          holdRelease,
          identifier: "separate-process-a",
          model: "FirstWriteHold",
          protectionKey: credentialProtectionKey.toString("base64url"),
          resultFile: firstResultFile,
        });
        expect(await waitForFile(holdReady)).toBe(true);

        second = startRaceWorker({
          ...shared,
          identifier: "separate-process-b",
          model: "FirstWriteContender",
          operationStarted: secondStarted,
          protectionKey: secondKey.toString("base64url"),
          resultFile: secondResultFile,
          startReady: secondReady,
          startRelease: secondStartRelease,
        });
        expect(await waitForFile(secondReady)).toBe(true);
        await writeFile(secondStartRelease, "release", "utf8");
        expect(await waitForFile(secondStarted)).toBe(true);
        await delay(50);
        await writeFile(holdRelease, "release", "utf8");
        await Promise.all([first.completed, second.completed]);
        const results = await Promise.all([
          readRaceResult(firstResultFile),
          readRaceResult(secondResultFile),
        ]);

        expect(results).toEqual(expectedStatuses.map((status) =>
          status === "fulfilled"
            ? { status }
            : {
                status,
                error: "TypeError: Protocol persistence operation failed.",
              }
        ));
        const guards = await race.dataSource.query(
          'SELECT * FROM "race_protocol_protection_guard"',
        ) as Array<Record<string, unknown>>;
        const records = await race.dataSource.query(
          'SELECT * FROM "race_protocol_record"',
        ) as Array<Record<string, unknown>>;
        expect(guards).toHaveLength(1);
        expect(records).toHaveLength(
          expectedStatuses.filter((status) => status === "fulfilled").length,
        );
      } finally {
        await writeFile(holdRelease, "release", "utf8");
        await writeFile(secondStartRelease, "release", "utf8");
        await Promise.all([
          stopRaceWorker(first),
          stopRaceWorker(second),
        ]);
        if (race.dataSource.isInitialized) {
          await race.dataSource.destroy();
        }
        await rm(race.directory, { recursive: true, force: true });
      }
    },
    20_000,
  );

  test.each([
    "consume",
    "destroy",
    "revokeByGrantId",
  ] as const)(
    "keeps a wrong-key %s atomic with its guard check during first write",
    async (operation) => {
      const race = await createRaceDatabase();
      const holdReady = join(race.directory, "hold-ready");
      const holdRelease = join(race.directory, "hold-release");
      const mutationReady = join(race.directory, "mutation-ready");
      const mutationRelease = join(race.directory, "mutation-release");
      const wrongReady = join(race.directory, "wrong-ready");
      const wrongStartRelease = join(race.directory, "wrong-start-release");
      const correctResultFile = join(race.directory, "correct-result.json");
      const wrongResultFile = join(race.directory, "wrong-result.json");
      const identifier = `mutation-race-${operation}`;
      const grantId = `mutation-grant-${operation}`;
      const wrongKey = Buffer.from(credentialProtectionKey);
      wrongKey[0] ^= 0xff;
      let correct: ReturnType<typeof startRaceWorker> | undefined;
      let wrong: ReturnType<typeof startRaceWorker> | undefined;
      try {
        await race.dataSource.query(
          'CREATE TRIGGER "race_hold_first_record" '
            + 'BEFORE INSERT ON "race_protocol_record" '
            + 'BEGIN SELECT reserbase_hold_first_record(); END',
        );
        correct = startRaceWorker({
          database: race.database,
          grantId,
          holdReady,
          holdRelease,
          identifier,
          model: "AccessToken",
          operation: "upsert",
          protectionKey: credentialProtectionKey.toString("base64url"),
          resultFile: correctResultFile,
          tablePrefix: race.tablePrefix,
        });
        expect(await waitForFile(
          holdReady,
          operation === "revokeByGrantId" ? 30_000 : 5_000,
        )).toBe(true);

        wrong = startRaceWorker({
          database: race.database,
          grantId,
          identifier,
          model: "AccessToken",
          mutationReady,
          mutationRelease,
          operation,
          protectionKey: wrongKey.toString("base64url"),
          resultFile: wrongResultFile,
          startReady: wrongReady,
          startRelease: wrongStartRelease,
          tablePrefix: race.tablePrefix,
        });
        expect(await waitForFile(wrongReady)).toBe(true);
        await writeFile(wrongStartRelease, "release", "utf8");
        const reachedOldMutationWindow = await waitForFile(
          mutationReady,
          500,
        );
        await writeFile(holdRelease, "release", "utf8");
        await correct.completed;
        if (reachedOldMutationWindow) {
          await writeFile(mutationRelease, "release", "utf8");
        }
        await wrong.completed;

        expect(reachedOldMutationWindow).toBe(false);
        expect(await readRaceResult(correctResultFile)).toEqual({
          status: "fulfilled",
        });
        expect(await readRaceResult(wrongResultFile)).toEqual({
          status: "rejected",
          error: "TypeError: Protocol persistence operation failed.",
        });
        const records = await race.dataSource.query(
          'SELECT * FROM "race_protocol_record"',
        ) as Array<Record<string, unknown>>;
        expect(records).toHaveLength(1);
        expect(records[0]?.consumed_at).toBeNull();
      } finally {
        await writeFile(holdRelease, "release", "utf8");
        await writeFile(mutationRelease, "release", "utf8");
        await writeFile(wrongStartRelease, "release", "utf8");
        await Promise.all([
          stopRaceWorker(correct),
          stopRaceWorker(wrong),
        ]);
        if (race.dataSource.isInitialized) {
          await race.dataSource.destroy();
        }
        await rm(race.directory, { recursive: true, force: true });
      }
    },
    45_000,
  );

  test("rolls back first-write domain initialization when record insert fails", async () => {
    await dataSource.query(
      'CREATE TRIGGER "auth_protocol_record_fail_insert" '
        + 'BEFORE INSERT ON "auth_protocol_record" '
        + 'BEGIN SELECT RAISE(FAIL, "forced record failure"); END',
    );
    const adapter = adapterFactory("AccessToken");

    await expect(adapter.upsert(
      "rollback-domain",
      { jti: "rollback-domain" },
      300,
    )).rejects.toThrow("Protocol persistence operation failed.");
    await dataSource.query('DROP TRIGGER "auth_protocol_record_fail_insert"');

    const guards = await dataSource.query(
      'SELECT * FROM "auth_protocol_protection_guard"',
    ) as Array<Record<string, unknown>>;
    expect(guards).toEqual([]);
    await expect(adapter.upsert(
      "rollback-domain-retry",
      { jti: "rollback-domain-retry" },
      300,
    )).resolves.toBeUndefined();
  });

  test("permits any key on an empty domain but rejects a wrong key after deletion", async () => {
    const { createTypeormOidcAdapter } = await import(
      "../src/typeorm-oidc-adapter.js"
    );
    const otherKey = Uint8Array.from(credentialProtectionKey);
    otherKey[0] ^= 0xff;
    const wrongKeyAdapter = createTypeormOidcAdapter(
      dataSource,
      otherKey,
    )("AccessToken");
    await expect(wrongKeyAdapter.find("not-present")).resolves.toBeUndefined();

    const adapter = adapterFactory("AccessToken");
    await adapter.upsert("domain-record", { jti: "domain-record" }, 300);
    await adapter.destroy("domain-record");

    await expect(wrongKeyAdapter.find("domain-record")).rejects.toThrow(
      "Protocol persistence operation failed.",
    );
  });

  test("rejects a DataSource without protocol-record metadata at construction", async () => {
    const { createTypeormOidcAdapter } = await import(
      "../src/typeorm-oidc-adapter.js"
    );
    const missingMetadataDataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [],
    });

    expect(() => createTypeormOidcAdapter(
      missingMetadataDataSource,
      credentialProtectionKey,
    )).toThrow("Protocol persistence configuration is invalid.");
  });

  test("requires both protection entities but defers unresolved glob metadata", async () => {
    const { createTypeormOidcAdapter } = await import(
      "../src/typeorm-oidc-adapter.js"
    );
    const namespace = createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: "metadata_",
    });
    const configuration = createReserbaseDataSourceConfiguration(namespace);
    const recordOnly = configuration.entities.filter(
      ({ options }) => options.name === protocolRecordEntityName,
    );
    const partialDataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: recordOnly,
    });
    expect(() => createTypeormOidcAdapter(
      partialDataSource,
      credentialProtectionKey,
    )).toThrow("Protocol persistence configuration is invalid.");

    const deferredGlobDataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: ["./dist/entities/*.js"],
    });
    expect(() => createTypeormOidcAdapter(
      deferredGlobDataSource,
      credentialProtectionKey,
    )).not.toThrow();

    const duplicatedDataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: [
        ...configuration.entities,
        configuration.entities.find(
          ({ options }) => options.name === protocolRecordEntityName,
        )!,
      ],
    });
    expect(() => createTypeormOidcAdapter(
      duplicatedDataSource,
      credentialProtectionKey,
    )).toThrow("Protocol persistence configuration is invalid.");
  });

  test("revalidates deferred glob metadata after initialization", async () => {
    const { createTypeormOidcAdapter } = await import(
      "../src/typeorm-oidc-adapter.js"
    );
    const deferredGlobDataSource = new DataSource({
      type: "better-sqlite3",
      database: ":memory:",
      entities: ["./missing-protocol-entities/*.js"],
    });
    const deferredFactory = createTypeormOidcAdapter(
      deferredGlobDataSource,
      credentialProtectionKey,
    );
    const deferredAdapter = deferredFactory("AccessToken");
    try {
      await deferredGlobDataSource.initialize();
      expect(() => deferredFactory("RefreshToken")).toThrow(
        "Protocol persistence configuration is invalid.",
      );
      await expect(deferredAdapter.find("missing-record")).rejects.toThrow(
        "Protocol persistence configuration is invalid.",
      );
    } finally {
      if (deferredGlobDataSource.isInitialized) {
        await deferredGlobDataSource.destroy();
      }
    }
  });

  test("finds indexed records by user code and session UID", async () => {
    const deviceCode = adapterFactory("DeviceCode");
    const session = adapterFactory("Session");
    const devicePayload: AdapterPayload = {
      grantId: "grant-device",
      userCode: "ABCD-EFGH",
    };
    const sessionPayload: AdapterPayload = {
      accountId: "principal-1",
      uid: "session-uid-1",
    };

    await deviceCode.upsert("device-1", devicePayload, 300);
    await session.upsert("session-1", sessionPayload, 300);

    await expect(deviceCode.findByUserCode("ABCD-EFGH"))
      .resolves.toEqual(devicePayload);
    await expect(session.findByUid("session-uid-1"))
      .resolves.toEqual(sessionPayload);
    await expect(session.findByUserCode("ABCD-EFGH"))
      .resolves.toBeUndefined();
    await expect(deviceCode.findByUid("session-uid-1"))
      .resolves.toBeUndefined();
  });

  test("replaces payload, indexes, expiry, and consumption deterministically", async () => {
    const adapter = adapterFactory("DeviceCode");
    await adapter.upsert("device-1", {
      grantId: "grant-old",
      userCode: "OLD-CODE",
    }, 60);
    await adapter.consume("device-1");

    const replacement: AdapterPayload = {
      grantId: "grant-new",
      userCode: "NEW-CODE",
    };
    await adapter.upsert("device-1", replacement, 600);

    await expect(adapter.find("device-1")).resolves.toEqual(replacement);
    await expect(adapter.findByUserCode("OLD-CODE"))
      .resolves.toBeUndefined();
    await expect(adapter.findByUserCode("NEW-CODE"))
      .resolves.toEqual(replacement);
  });

  test("does not return rows after their persisted database expiry", async () => {
    const adapter = adapterFactory("AccessToken");
    await adapter.upsert("expired-1", { grantId: "grant-expired" }, 300);
    await dataSource
      .getRepository<StoredProtocolRecord>(protocolRecordEntityName)
      .update(
        { model: "AccessToken" },
        { expiresAt: new Date(0) },
      );

    await expect(adapter.find("expired-1")).resolves.toBeUndefined();
  });

  test("derives persisted expiry from database time instead of the app clock", async () => {
    const adapter = adapterFactory("AccessToken");
    const [{ epochSeconds: before }] = await dataSource.query(
      'SELECT unixepoch(CURRENT_TIMESTAMP) AS "epochSeconds"',
    ) as Array<{ epochSeconds: number }>;
    const appClock = vi.spyOn(Date, "now").mockReturnValue(
      Date.UTC(2099, 0, 1),
    );

    try {
      await adapter.upsert("database-clock-token", { grantId: "grant-clock" }, 120);
    } finally {
      appClock.mockRestore();
    }

    const [{ epochSeconds: after }] = await dataSource.query(
      'SELECT unixepoch(CURRENT_TIMESTAMP) AS "epochSeconds"',
    ) as Array<{ epochSeconds: number }>;
    const record = await dataSource
      .getRepository<StoredProtocolRecord>(protocolRecordEntityName)
      .findOneByOrFail({ model: "AccessToken" });
    const expirySeconds = Math.floor(record.expiresAt!.getTime() / 1_000);
    expect(expirySeconds).toBeGreaterThanOrEqual(before + 120);
    expect(expirySeconds).toBeLessThanOrEqual(after + 120);
  });

  test("returns the consumption timestamp stored in the database", async () => {
    const adapter = adapterFactory("AuthorizationCode");
    await adapter.upsert("code-1", {
      consumed: 1,
      extra: { consumed: 2 },
      grantId: "grant-consumed",
    }, 300);

    await expect(adapter.find("code-1")).resolves.toEqual({
      extra: { consumed: 2 },
      grantId: "grant-consumed",
    });

    await adapter.consume("code-1");

    const record = await dataSource
      .getRepository<StoredProtocolRecord>(protocolRecordEntityName)
      .findOneByOrFail({
        model: "AuthorizationCode",
      });
    expect(record.consumedAt).toBeInstanceOf(Date);
    await expect(adapterFactory("AuthorizationCode").find("code-1"))
      .resolves.toEqual({
        extra: { consumed: 2 },
        grantId: "grant-consumed",
        consumed: Math.floor(record.consumedAt!.getTime() / 1_000),
      });
  });

  test("allows exactly one concurrent consume transition", async () => {
    const adapter = adapterFactory("AuthorizationCode");
    await adapter.upsert("atomic-code-1", { grantId: "grant-atomic" }, 300);

    const results = await Promise.allSettled([
      adapter.consume("atomic-code-1"),
      adapter.consume("atomic-code-1"),
    ]);

    expect(results.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const rejected = results.find(({ status }) => status === "rejected");
    expect(String(rejected?.status === "rejected" && rejected.reason)).toBe(
      "TypeError: Protocol persistence operation failed.",
    );
    const record = await dataSource
      .getRepository<StoredProtocolRecord>(protocolRecordEntityName)
      .findOneByOrFail({ model: "AuthorizationCode" });
    expect(record.consumedAt).toBeInstanceOf(Date);
  });

  test("rejects consume after database expiry", async () => {
    const adapter = adapterFactory("AuthorizationCode");
    await adapter.upsert("expired-code-1", { grantId: "grant-expired" }, 300);
    await dataSource
      .getRepository<StoredProtocolRecord>(protocolRecordEntityName)
      .update({ model: "AuthorizationCode" }, { expiresAt: new Date(0) });

    await expect(adapter.consume("expired-code-1")).rejects.toThrow(
      "Protocol persistence operation failed.",
    );
  });

  test("rejects consume after record deletion", async () => {
    const adapter = adapterFactory("AuthorizationCode");
    await adapter.upsert("deleted-code-1", { grantId: "grant-deleted" }, 300);
    await adapter.destroy("deleted-code-1");

    await expect(adapter.consume("deleted-code-1")).rejects.toThrow(
      "Protocol persistence operation failed.",
    );
  });

  test("destroys only the selected model and identifier", async () => {
    const accessToken = adapterFactory("AccessToken");
    const refreshToken = adapterFactory("RefreshToken");
    await accessToken.upsert("shared-id", { grantId: "grant-1" }, 300);
    await refreshToken.upsert("shared-id", { grantId: "grant-1" }, 300);

    await accessToken.destroy("shared-id");

    await expect(accessToken.find("shared-id")).resolves.toBeUndefined();
    await expect(refreshToken.find("shared-id")).resolves.toEqual({
      grantId: "grant-1",
    });
  });

  test("revokes every model record associated with a grant", async () => {
    const accessToken = adapterFactory("AccessToken");
    const authorizationCode = adapterFactory("AuthorizationCode");
    const session = adapterFactory("Session");
    await accessToken.upsert("access-1", { grantId: "grant-1" }, 300);
    await authorizationCode.upsert("code-1", { grantId: "grant-1" }, 300);
    await session.upsert("session-1", { uid: "uid-1" }, 300);

    await accessToken.revokeByGrantId("grant-1");

    await expect(accessToken.find("access-1")).resolves.toBeUndefined();
    await expect(authorizationCode.find("code-1"))
      .resolves.toBeUndefined();
    await expect(session.find("session-1")).resolves.toEqual({ uid: "uid-1" });
  });

  test("persists repeated non-circular object references as JSON data", async () => {
    const adapter = adapterFactory("Interaction");
    const shared = { name: "shared-consent-detail" };
    const payload = {
      extra: {
        first: shared,
        second: shared,
      },
    };

    await adapter.upsert("shared-reference", payload, 60);

    await expect(adapter.find("shared-reference")).resolves.toEqual({
      extra: {
        first: { name: "shared-consent-detail" },
        second: { name: "shared-consent-detail" },
      },
    });
  });

  test("treats malformed public lookup values as cache misses", async () => {
    const accessToken = adapterFactory("AccessToken");
    const deviceCode = adapterFactory("DeviceCode");
    const session = adapterFactory("Session");
    const oversized = "x".repeat(256);

    await expect(accessToken.find(oversized)).resolves.toBeUndefined();
    await expect(deviceCode.findByUserCode(oversized))
      .resolves.toBeUndefined();
    await expect(session.findByUid(oversized)).resolves.toBeUndefined();
  });

  test("rejects unsafe or oversized payloads without exposing their values", async () => {
    const adapter = adapterFactory("AccessToken");
    const sensitiveValue = "sensitive-payload-marker";
    const circular: AdapterPayload = { extra: { sensitiveValue } };
    circular.extra!.circular = circular;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const circularError = await adapter.upsert("credential-secret", circular, 60)
        .then(() => undefined, (error: unknown) => error);
      const oversizedError = await adapter.upsert("credential-large", {
        extra: { value: "x".repeat(70_000) },
      }, 60).then(() => undefined, (error: unknown) => error);
      const protectedOversizedError = await adapter.upsert(
        "credential-large-protected",
        { extra: { uid: "x".repeat(70_000) } },
        60,
      ).then(() => undefined, (error: unknown) => error);

      expect(circularError).toBeInstanceOf(TypeError);
      expect(String(circularError)).toContain(
        "Protocol record payload cannot be persisted",
      );
      expect(String(circularError)).not.toContain(sensitiveValue);
      expect(oversizedError).toBeInstanceOf(TypeError);
      expect(String(oversizedError)).toContain(
        "Protocol record payload cannot be persisted",
      );
      expect(protectedOversizedError).toBeInstanceOf(TypeError);
      expect(String(protectedOversizedError)).toContain(
        "Protocol record payload cannot be persisted",
      );
      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleLog).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      consoleLog.mockRestore();
    }
  });

  test("rejects hostile data shapes without invoking code or exposing attacker text", async () => {
    const adapter = adapterFactory("AccessToken");
    const attackerText = "attacker-controlled-payload-text";
    let accessorCalls = 0;
    const accessorPayload = {} as AdapterPayload;
    Object.defineProperty(accessorPayload, "extra", {
      enumerable: true,
      get() {
        accessorCalls += 1;
        throw new Error(attackerText);
      },
    });
    const nestedAccessor = { extra: {} } as AdapterPayload;
    Object.defineProperty(nestedAccessor.extra, "value", {
      enumerable: true,
      get() {
        accessorCalls += 1;
        throw new Error(attackerText);
      },
    });
    const symbolKey = { extra: {} } as AdapterPayload;
    Object.defineProperty(symbolKey.extra, Symbol(attackerText), {
      enumerable: true,
      value: "hidden",
    });
    const cycle = { extra: {} } as AdapterPayload;
    cycle.extra!.cycle = cycle;
    let deep: Record<string, unknown> = { value: true };
    for (let depth = 0; depth < 40; depth += 1) {
      deep = { child: deep };
    }
    const invalidPayloads: AdapterPayload[] = [
      accessorPayload,
      nestedAccessor,
      new Proxy({} as AdapterPayload, {
        ownKeys() {
          throw new Error(attackerText);
        },
      }),
      Object.assign(Object.create({ inherited: attackerText }), {
        extra: { value: true },
      }) as AdapterPayload,
      { extra: { value: Symbol(attackerText) } },
      symbolKey,
      cycle,
      { extra: { missing: undefined } },
      { extra: { executable: () => attackerText } },
      { extra: { bigint: BigInt(1) } },
      { extra: { notANumber: Number.NaN } },
      { extra: { infinite: Number.POSITIVE_INFINITY } },
      { extra: { negativeZero: -0 } },
      { extra: new Date(0) },
      { extra: ["first", , "third"] },
      { extra: deep },
    ];

    for (const [index, payload] of invalidPayloads.entries()) {
      const error = await adapter.upsert(`hostile-${index}`, payload, 60)
        .then(() => undefined, (failure: unknown) => failure);
      expect(String(error)).toBe(
        "TypeError: Protocol record payload cannot be persisted.",
      );
      expect(String(error)).not.toContain(attackerText);
    }
    expect(accessorCalls).toBe(0);
  });

  test("accepts dense plain data and enforces the independent node bound", async () => {
    const adapter = adapterFactory("AccessToken");
    const extra = Object.assign(Object.create(null), {
      enabled: true,
      nested: [null, "value", 42, { valid: true }],
    });

    await adapter.upsert("plain-data-1", { extra }, 60);

    await expect(adapter.find("plain-data-1")).resolves.toEqual({ extra });
    await expect(adapter.upsert("too-many-nodes", {
      extra: Array.from({ length: 10_001 }, () => null),
    }, 60)).rejects.toThrow(
      "Protocol record payload cannot be persisted.",
    );
  });

  test("rejects nested and revoked proxies without invoking any trap", async () => {
    const adapter = adapterFactory("AccessToken");
    let trapInvocations = 0;
    const proxy = new Proxy(Object.create(null) as Record<string, unknown>, {
      get() {
        trapInvocations += 1;
        throw new Error("proxy get trap executed");
      },
      getOwnPropertyDescriptor() {
        trapInvocations += 1;
        throw new Error("proxy descriptor trap executed");
      },
      getPrototypeOf() {
        trapInvocations += 1;
        throw new Error("proxy prototype trap executed");
      },
      ownKeys() {
        trapInvocations += 1;
        throw new Error("proxy ownKeys trap executed");
      },
    });
    const revoked = Proxy.revocable(Object.create(null), {});
    revoked.revoke();
    const benignProxy = new Proxy({ valid: true }, {
      get(target, property, receiver) {
        trapInvocations += 1;
        return Reflect.get(target, property, receiver);
      },
      getOwnPropertyDescriptor(target, property) {
        trapInvocations += 1;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
      getPrototypeOf(target) {
        trapInvocations += 1;
        return Reflect.getPrototypeOf(target);
      },
      ownKeys(target) {
        trapInvocations += 1;
        return Reflect.ownKeys(target);
      },
    });

    for (const [identifier, payload] of [
      ["benign-proxy", { extra: benignProxy }],
      ["nested-proxy", { extra: { proxy } }],
      ["root-proxy", proxy],
      ["revoked-proxy", { extra: revoked.proxy }],
    ] as const) {
      await expect(adapter.upsert(
        identifier,
        payload as AdapterPayload,
        60,
      )).rejects.toThrow("Protocol record payload cannot be persisted.");
    }
    expect(trapInvocations).toBe(0);
  });
});
