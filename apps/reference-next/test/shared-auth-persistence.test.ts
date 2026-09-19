import type { AuthAdapter, ReserbaseConfig } from "@reserbase/core";
import type { DataSource } from "typeorm";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  destroyReferenceDataSource,
  getReferenceDataSource,
  initializeReferenceDataSource,
  referenceDataSource,
} from "../src/data-source.js";
import { referenceReserbase } from "../src/reserbase.js";

type ReferenceAuthComposition = typeof referenceReserbase & {
  readonly authAdapter: AuthAdapter;
  readonly coreConfig: ReserbaseConfig;
};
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
  afterEach(async () => {
    await destroyReferenceDataSource();
    vi.restoreAllMocks();
  });

  test("uses one lazy DataSource for core, server, provider, and protocol records", async () => {
    const composition = referenceReserbase as ReferenceAuthComposition;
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
    const createQueryRunner = referenceDataSource.createQueryRunner.bind(
      referenceDataSource,
    );
    let deleteRecord: ReturnType<typeof vi.spyOn> | undefined;
    const createTransactionalQueryRunner = vi.spyOn(
      referenceDataSource,
      "createQueryRunner",
    ).mockImplementation((...arguments_) => {
      const queryRunner = createQueryRunner(...arguments_);
      deleteRecord = vi.spyOn(
        queryRunner.manager.getRepository("ReserbaseProtocolRecord"),
        "delete",
      );
      return queryRunner;
    });
    const getRepository = vi.spyOn(referenceDataSource, "getRepository");

    await authAdapter.revokeSession({ sessionId: "reference-session-1" });

    expect(getRepository).toHaveBeenCalledWith("ReserbaseProtocolRecord");
    expect(createTransactionalQueryRunner).toHaveBeenCalledTimes(2);
    expect(deleteRecord).toBeDefined();
    expect(deleteRecord!).toHaveBeenCalledOnce();
    expect(deleteRecord!).toHaveBeenCalledWith({
      model: "Session",
      identifierKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
    });
    expect(JSON.stringify(deleteRecord!.mock.calls)).not.toContain(
      "reference-session-1",
    );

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
