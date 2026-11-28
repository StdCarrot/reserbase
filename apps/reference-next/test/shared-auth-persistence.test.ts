import type { DataSource } from "typeorm";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";

import { createTypeormOidcAdapter } from "../../../packages/auth/src/typeorm-oidc-adapter.js";

import {
  destroyReferenceDataSource,
  getReferenceDataSource,
  initializeReferenceDataSource,
  referenceDataSource,
} from "../src/data-source.js";
import { referenceReserbase } from "../src/reserbase.js";

const credentialProtectionKey = vi.hoisted(() => {
  const key = Buffer.alloc(32, 39);
  vi.stubEnv("RESERBASE_CREDENTIAL_PROTECTION_KEY", key.toString("base64url"));
  return key;
});
type BetterSqliteDriver = DataSource["driver"] & {
  databaseConnection?: unknown;
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("reference default authentication persistence", () => {
  afterAll(() => vi.unstubAllEnvs());
  afterEach(async () => {
    await destroyReferenceDataSource();
    vi.restoreAllMocks();
  });

  test("uses one lazy DataSource for core, server, provider, and protocol records", async () => {
    const composition = referenceReserbase;
    const authAdapter = composition.authAdapter;

    expect(authAdapter).toBeDefined();
    expect(composition.coreConfig.authAdapter).toBe(authAdapter);
    expect(composition.dataSource).toBe(referenceDataSource);
    expect(composition.server.dataSource).toBe(referenceDataSource);
    expect(referenceDataSource.isInitialized).toBe(false);

    const initialize = vi.spyOn(referenceDataSource, "initialize");
    const runMigrations = vi.spyOn(referenceDataSource, "runMigrations");
    const initialized = await Promise.all(
      Array.from({ length: 12 }, () => initializeReferenceDataSource()),
    );

    expect(initialized.every((candidate) => candidate === referenceDataSource))
      .toBe(true);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(runMigrations).toHaveBeenCalledTimes(1);
    expect(referenceDataSource.options.synchronize).toBe(false);

    const driver = referenceDataSource.driver as BetterSqliteDriver;
    const nativeConnection = driver.databaseConnection;
    const principalId = "reference-session-principal";
    await authAdapter.identity.createUser({ principalId });
    const session = await authAdapter.identity.issueSession({
      principalId, permissionVersion: 0, expiresInSeconds: 300, source: "PASSWORD",
    });
    const providerSessions = createTypeormOidcAdapter(referenceDataSource, credentialProtectionKey)("Session");
    await providerSessions.upsert(session.sessionId, { accountId: principalId }, 300);
    await expect(authAdapter.identity.resolveSession({ token: session.token }))
      .resolves.toMatchObject({ principalId, sessionId: session.sessionId });
    await expect(providerSessions.find(session.sessionId)).resolves.toMatchObject({ accountId: principalId });
    const records = referenceDataSource.getRepository("ReserbaseProtocolRecord");
    const stored = await records.findBy({ model: "Session" });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ identifierKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u) });
    expect(JSON.stringify(stored)).not.toContain(session.sessionId);

    await authAdapter.revokeSession({ sessionId: session.sessionId });

    await expect(authAdapter.identity.resolveSession({ token: session.token })).resolves.toBeUndefined();
    await expect(providerSessions.find(session.sessionId)).resolves.toBeUndefined();
    await expect(records.countBy({ model: "Session" })).resolves.toBe(0);

    expect(getReferenceDataSource()).toBe(referenceDataSource);
    expect(getReferenceDataSource().driver).toBe(driver);
    expect(
      (getReferenceDataSource().driver as BetterSqliteDriver).databaseConnection,
    ).toBe(nativeConnection);

    const destroy = vi.spyOn(referenceDataSource, "destroy");
    await Promise.all(
      Array.from({ length: 12 }, () => destroyReferenceDataSource()),
    );

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(referenceDataSource.isInitialized).toBe(false);
  });

  test("reopens one valid pool when initialize starts during destruction", async () => {
    const dataSource = referenceDataSource;
    const originalRunMigrations = dataSource.runMigrations.bind(dataSource);
    const migrationStarted = deferred();
    const releaseMigration = deferred();
    const initialize = vi.spyOn(dataSource, "initialize");
    const runMigrations = vi.spyOn(dataSource, "runMigrations")
      .mockImplementationOnce(async () => {
        migrationStarted.resolve();
        await releaseMigration.promise;
        return originalRunMigrations();
      });

    const firstInitialization = initializeReferenceDataSource();
    await migrationStarted.promise;
    const destruction = destroyReferenceDataSource();
    const initializationDuringDestruction = initializeReferenceDataSource();

    releaseMigration.resolve();
    await firstInitialization;
    await destruction;
    const reopened = await initializationDuringDestruction;

    expect(reopened).toBe(dataSource);
    expect(reopened.isInitialized).toBe(true);
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(runMigrations).toHaveBeenCalledTimes(2);
  });

  test("cleans up failed initialization and permits one retry", async () => {
    const dataSource = referenceDataSource;
    const originalRunMigrations = dataSource.runMigrations.bind(dataSource);
    const runMigrations = vi.spyOn(dataSource, "runMigrations")
      .mockRejectedValueOnce(new Error("migration failed"))
      .mockImplementation(originalRunMigrations);
    const destroy = vi.spyOn(dataSource, "destroy");

    await expect(initializeReferenceDataSource()).rejects.toThrow(
      "migration failed",
    );
    expect(dataSource.isInitialized).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);

    await expect(initializeReferenceDataSource()).resolves.toBe(dataSource);
    expect(dataSource.isInitialized).toBe(true);
    expect(runMigrations).toHaveBeenCalledTimes(2);
  });
});
