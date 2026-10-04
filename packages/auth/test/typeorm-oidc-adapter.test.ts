import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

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
const raceWorkerDiagnosticCharacterLimit = 8_192;
const raceWorkerStartupDeadlineMilliseconds = 30_000;

type RaceWorkerConfiguration = Readonly<{
  database: string;
  fixtureBypassProtectionGuard?: boolean;
  fixtureExitCode?: number;
  fixtureMode?: "exit-before-ready" | "ready-only";
  fixtureOutputCharacters?: number;
  fixtureReadinessDelayMilliseconds?: number;
  fixtureStderrMarker?: string;
  fixtureStdoutMarker?: string;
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

type RaceWorkerExit = Readonly<{
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error;
}>;

type RaceWorkerReadiness = Readonly<{
  deadlineMilliseconds?: number;
  marker: string;
  path: string;
  signal?: AbortSignal;
}>;

type RaceWorker = Readonly<{
  child: ReturnType<typeof spawn>;
  closed: Promise<RaceWorkerExit>;
  completed: Promise<void>;
  diagnostics: () => string;
  running: boolean;
  waitForReady: (readiness: RaceWorkerReadiness) => Promise<number>;
}>;

function retainBoundedDiagnostic(current: string, chunk: string) {
  const combined = current + chunk;
  return combined.length <= raceWorkerDiagnosticCharacterLimit
    ? combined
    : combined.slice(-raceWorkerDiagnosticCharacterLimit);
}

function formatRaceWorkerDiagnostics(stdout: string, stderr: string) {
  return [
    `stdout (last ${raceWorkerDiagnosticCharacterLimit} characters):`,
    stdout || "<empty>",
    `stderr (last ${raceWorkerDiagnosticCharacterLimit} characters):`,
    stderr || "<empty>",
  ].join("\n");
}

function describeRaceWorkerExit(exit: RaceWorkerExit) {
  if (exit.spawnError !== undefined) {
    return `spawn error ${String(exit.spawnError)}`;
  }
  if (exit.signal !== null) {
    return `signal ${exit.signal}`;
  }
  return `exit code ${String(exit.code)}`;
}

function startRaceWorker(configuration: RaceWorkerConfiguration): RaceWorker {
  const child = spawn(process.execPath, [fileURLToPath(protocolRaceWorker)], {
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
  let stdout = "";
  let stderr = "";
  let exit: RaceWorkerExit | undefined;
  let spawnError: Error | undefined;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout = retainBoundedDiagnostic(stdout, chunk);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = retainBoundedDiagnostic(stderr, chunk);
  });
  child.once("error", (error) => {
    spawnError = error;
  });
  const closed = new Promise<RaceWorkerExit>((resolve) => {
    child.once("close", (code, signal) => {
      exit = { code, signal, spawnError };
      resolve(exit);
    });
  });
  const diagnostics = () => formatRaceWorkerDiagnostics(stdout, stderr);
  const completed = closed.then((outcome) => {
    if (outcome.code !== 0 || outcome.spawnError !== undefined) {
      throw new Error(
        `Protocol race worker exited with ${describeRaceWorkerExit(outcome)}.\n`
          + diagnostics(),
      );
    }
  });
  void completed.catch(() => undefined);
  const worker: RaceWorker = {
    child,
    closed,
    completed,
    diagnostics,
    get running() {
      return exit === undefined;
    },
    waitForReady(readiness) {
      return waitForRaceWorkerReady(worker, readiness);
    },
  };
  return worker;
}

async function stopRaceWorker(
  worker: RaceWorker | undefined,
) {
  if (worker === undefined || !worker.running) {
    return;
  }
  worker.child.kill("SIGTERM");
  if (await workerClosesWithin(worker, 500)) {
    return;
  }
  if (!worker.running) {
    return;
  }
  worker.child.kill("SIGKILL");
  if (await workerClosesWithin(worker, 2_000)) {
    return;
  }
  if (!worker.running) {
    return;
  }
  throw new Error(
    "Protocol race worker did not stop after SIGKILL.\n"
      + worker.diagnostics(),
  );
}

async function workerClosesWithin(
  worker: RaceWorker,
  timeoutMilliseconds: number,
) {
  if (!worker.running) {
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      worker.closed.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMilliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function readinessMarkerExists(path: string, signal?: AbortSignal) {
  try {
    await readFile(path, { encoding: "utf8", signal });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function waitForReadinessMarker(path: string, signal: AbortSignal) {
  while (true) {
    signal.throwIfAborted();
    if (await readinessMarkerExists(path, signal)) {
      return;
    }
    await delay(10, undefined, { signal });
  }
}

async function markerAppearsWithin(path: string, windowMilliseconds: number) {
  const deadline = Date.now() + windowMilliseconds;
  while (Date.now() < deadline) {
    if (await readinessMarkerExists(path)) {
      return true;
    }
    await delay(10);
  }
  return false;
}

async function waitForRaceWorkerReady(
  worker: RaceWorker,
  readiness: RaceWorkerReadiness,
) {
  const startedAt = Date.now();
  const deadlineMilliseconds = readiness.deadlineMilliseconds
    ?? raceWorkerStartupDeadlineMilliseconds;
  let deadlineTimer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    deadlineTimer = setTimeout(
      () => reject(new Error(
        `Protocol race worker did not reach "${readiness.marker}" readiness `
          + `before the ${deadlineMilliseconds} ms startup deadline.`,
      )),
      deadlineMilliseconds,
    );
  });
  void deadline.catch(() => undefined);
  const exited = worker.closed.then((outcome): never => {
    throw new Error(
      `Protocol race worker exited before "${readiness.marker}" readiness `
        + `with ${describeRaceWorkerExit(outcome)}.\n${worker.diagnostics()}`,
    );
  });
  void exited.catch(() => undefined);
  let abortListener: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    if (readiness.signal === undefined) {
      return;
    }
    abortListener = () => reject(new Error(
      `Protocol race worker readiness for "${readiness.marker}" `
        + "was cancelled by the parent.",
    ));
    if (readiness.signal.aborted) {
      abortListener();
      return;
    }
    readiness.signal.addEventListener("abort", abortListener, { once: true });
  });
  void cancelled.catch(() => undefined);
  const markerPollController = new AbortController();
  const markerReached = waitForReadinessMarker(
    readiness.path,
    markerPollController.signal,
  ).then(() => Date.now() - startedAt);
  void markerReached.catch(() => undefined);

  try {
    return await Promise.race([
      cancelled,
      exited,
      deadline,
      markerReached,
    ]);
  } catch (primaryFailure) {
    try {
      await stopRaceWorker(worker);
    } catch (cleanupFailure) {
      throw attachCleanupDiagnostics(primaryFailure, [cleanupFailure]);
    }
    throw primaryFailure;
  } finally {
    markerPollController.abort();
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
    }
    if (readiness.signal !== undefined && abortListener !== undefined) {
      readiness.signal.removeEventListener("abort", abortListener);
    }
  }
}

function attachCleanupDiagnostics(
  primaryFailure: unknown,
  cleanupFailures: readonly unknown[],
) {
  const cleanupDiagnostics = new AggregateError(
    cleanupFailures,
    "Protocol race worker cleanup failed.",
  );
  if (primaryFailure instanceof Error) {
    try {
      Object.defineProperty(primaryFailure, "cause", {
        configurable: true,
        value: primaryFailure.cause === undefined
          ? cleanupDiagnostics
          : new AggregateError(
              [primaryFailure.cause, cleanupDiagnostics],
              "Protocol race worker failure has additional cleanup diagnostics.",
            ),
      });
      return primaryFailure;
    } catch {
      // Fall through when an immutable error cannot retain cleanup diagnostics.
    }
  }
  return new AggregateError(
    [primaryFailure, cleanupDiagnostics],
    "Protocol race worker operation and cleanup failed.",
  );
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

type RaceDatabase = Awaited<ReturnType<typeof createRaceDatabase>>;

function fixtureWorkerConfiguration(
  race: RaceDatabase,
  name: string,
  overrides: Partial<RaceWorkerConfiguration> = {},
): RaceWorkerConfiguration {
  return {
    database: race.database,
    grantId: "fixture-grant",
    identifier: "fixture-identifier",
    model: "AccessToken",
    operation: "upsert",
    protectionKey: credentialProtectionKey.toString("base64url"),
    resultFile: join(race.directory, `${name}-result.json`),
    tablePrefix: race.tablePrefix,
    ...overrides,
  };
}

type RaceScenarioContext = Readonly<{
  deferCleanup: (cleanup: () => Promise<void>) => void;
  race: RaceDatabase;
  startWorker: (configuration: RaceWorkerConfiguration) => RaceWorker;
}>;

async function runRaceScenario<Result>(
  operation: (context: RaceScenarioContext) => Promise<Result>,
) {
  const race = await createRaceDatabase();
  const workers: RaceWorker[] = [];
  const deferredCleanups: Array<() => Promise<void>> = [];
  let failed = false;
  let primaryFailure: unknown;
  let result!: Result;
  try {
    result = await operation({
      deferCleanup(cleanup) {
        deferredCleanups.push(cleanup);
      },
      race,
      startWorker(configuration) {
        const worker = startRaceWorker(configuration);
        workers.push(worker);
        return worker;
      },
    });
  } catch (error) {
    failed = true;
    primaryFailure = error;
  }

  const cleanupFailures: unknown[] = [];
  for (const cleanup of deferredCleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  const workerCleanupResults = await Promise.allSettled(
    workers.map((worker) => stopRaceWorker(worker)),
  );
  for (const cleanupResult of workerCleanupResults) {
    if (cleanupResult.status === "rejected") {
      cleanupFailures.push(cleanupResult.reason);
    }
  }
  try {
    if (race.dataSource.isInitialized) {
      await race.dataSource.destroy();
    }
  } catch (error) {
    cleanupFailures.push(error);
  }
  try {
    await rm(race.directory, { recursive: true, force: true });
  } catch (error) {
    cleanupFailures.push(error);
  }

  if (failed) {
    if (cleanupFailures.length > 0) {
      throw attachCleanupDiagnostics(primaryFailure, cleanupFailures);
    }
    throw primaryFailure;
  }
  if (cleanupFailures.length > 0) {
    throw new AggregateError(
      cleanupFailures,
      "Protocol race worker cleanup failed.",
    );
  }
  return result;
}

async function expectRaceScenarioCleaned(
  worker: RaceWorker,
  directory: string,
) {
  expect(worker.running).toBe(false);
  await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
}

async function runWrongKeyMutationRace(
  operation: "consume" | "destroy" | "revokeByGrantId",
  fixtureBypassProtectionGuard = false,
) {
  return runRaceScenario(async ({ deferCleanup, race, startWorker }) => {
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
    deferCleanup(() => writeFile(holdRelease, "release", "utf8"));
    deferCleanup(() => writeFile(mutationRelease, "release", "utf8"));
    deferCleanup(() => writeFile(
      wrongStartRelease,
      "release",
      "utf8",
    ));
    await race.dataSource.query(
      'CREATE TRIGGER "race_hold_first_record" '
        + 'BEFORE INSERT ON "race_protocol_record" '
        + 'BEGIN SELECT reserbase_hold_first_record(); END',
    );
    const correct = startWorker({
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
    await correct.waitForReady({
      marker: "correct-worker first-write trigger barrier",
      path: holdReady,
    });

    const wrong = startWorker({
      database: race.database,
      fixtureBypassProtectionGuard,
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
    await wrong.waitForReady({
      marker: "wrong-key worker start barrier",
      path: wrongReady,
    });
    await writeFile(wrongStartRelease, "release", "utf8");
    const reachedMutationWindow = await markerAppearsWithin(
      mutationReady,
      500,
    );
    await writeFile(holdRelease, "release", "utf8");
    await correct.completed;
    if (reachedMutationWindow) {
      await writeFile(mutationRelease, "release", "utf8");
    }
    await wrong.completed;

    const [correctResult, wrongResult] = await Promise.all([
      readRaceResult(correctResultFile),
      readRaceResult(wrongResultFile),
    ]);
    const records = await race.dataSource.query(
      'SELECT * FROM "race_protocol_record"',
    ) as Array<Record<string, unknown>>;
    return { correctResult, reachedMutationWindow, records, wrongResult };
  });
}

describe("protocol race worker orchestration", () => {
  test("reports exit before readiness with the worker exit code", async () => {
    let directory = "";
    let worker: RaceWorker | undefined;
    const error = await runRaceScenario(async ({ race, startWorker }) => {
      directory = race.directory;
      const ready = join(directory, "early-exit-ready");
      worker = startWorker(fixtureWorkerConfiguration(race, "early-exit", {
        fixtureExitCode: 23,
        fixtureMode: "exit-before-ready",
      }));
      await worker.waitForReady({
        deadlineMilliseconds: 2_000,
        marker: "early-exit",
        path: ready,
      });
    }).then(() => undefined, (failure: unknown) => failure);

    expect(String(error)).toMatch(/exited before .* readiness.*exit code 23/isu);
    await expectRaceScenarioCleaned(worker!, directory);
  });

  test("gives a nonzero exit precedence when the worker writes a marker", async () => {
    let directory = "";
    let worker: RaceWorker | undefined;
    const error = await runRaceScenario(async ({ race, startWorker }) => {
      directory = race.directory;
      const ready = join(directory, "exited-with-marker-ready");
      worker = startWorker(fixtureWorkerConfiguration(
        race,
        "exited-with-marker",
        {
          fixtureExitCode: 31,
          fixtureMode: "exit-before-ready",
          startReady: ready,
        },
      ));
      await worker.closed;
      await worker.waitForReady({
        marker: "worker marker plus nonzero exit",
        path: ready,
      });
    }).then(() => undefined, (failure: unknown) => failure);

    expect(String(error)).toMatch(
      /worker marker plus nonzero exit.*exit code 31/isu,
    );
    await expectRaceScenarioCleaned(worker!, directory);
  });

  test("gives an already-aborted parent precedence over a marker", async () => {
    let directory = "";
    let worker: RaceWorker | undefined;
    const error = await runRaceScenario(async ({ race, startWorker }) => {
      directory = race.directory;
      const ready = join(directory, "pre-aborted-ready");
      await writeFile(ready, "ready", "utf8");
      worker = startWorker(fixtureWorkerConfiguration(race, "pre-aborted", {
        fixtureMode: "ready-only",
        fixtureReadinessDelayMilliseconds: 5_000,
      }));
      const controller = new AbortController();
      controller.abort();
      await worker.waitForReady({
        marker: "pre-aborted marker",
        path: ready,
        signal: controller.signal,
      });
    }).then(() => undefined, (failure: unknown) => failure);

    expect(String(error)).toContain("pre-aborted marker");
    expect(String(error)).toContain("cancelled by the parent");
    await expectRaceScenarioCleaned(worker!, directory);
  });

  test("retains bounded output when a worker exits before readiness", async () => {
    const stdoutMarker = "unique-protocol-worker-stdout-marker";
    const stderrMarker = "unique-protocol-worker-stderr-marker";
    let directory = "";
    let worker: RaceWorker | undefined;
    const error = await runRaceScenario(async ({ race, startWorker }) => {
      directory = race.directory;
      const ready = join(directory, "stderr-exit-ready");
      worker = startWorker(fixtureWorkerConfiguration(race, "stderr-exit", {
        fixtureExitCode: 29,
        fixtureMode: "exit-before-ready",
        fixtureOutputCharacters: 20_000,
        fixtureStderrMarker: stderrMarker,
        fixtureStdoutMarker: stdoutMarker,
      }));
      await worker.waitForReady({
        deadlineMilliseconds: 2_000,
        marker: "stderr-exit",
        path: ready,
      });
    }).then(() => undefined, (failure: unknown) => failure);

    expect(String(error)).toContain(stdoutMarker);
    expect(String(error)).toContain(stderrMarker);
    expect(String(error).length).toBeLessThan(17_500);
    await expectRaceScenarioCleaned(worker!, directory);
  });

  test("accepts readiness after the former five-second boundary", async () => {
    let directory = "";
    let worker: RaceWorker | undefined;
    const readinessMilliseconds = await runRaceScenario(async ({
      deferCleanup,
      race,
      startWorker,
    }) => {
      directory = race.directory;
      const ready = join(directory, "delayed-ready");
      const release = join(directory, "delayed-release");
      deferCleanup(() => writeFile(release, "release", "utf8"));
      worker = startWorker(fixtureWorkerConfiguration(race, "delayed", {
        fixtureMode: "ready-only",
        fixtureReadinessDelayMilliseconds: 5_100,
        startReady: ready,
        startRelease: release,
      }));

      const elapsed = await worker.waitForReady({
        marker: "delayed fixture",
        path: ready,
      });
      await writeFile(release, "release", "utf8");
      await worker.completed;
      return elapsed;
    });

    expect(readinessMilliseconds).toBeGreaterThanOrEqual(5_000);
    await expectRaceScenarioCleaned(worker!, directory);
  }, raceWorkerStartupDeadlineMilliseconds + 5_000);

  test("terminates a worker at its named readiness deadline", async () => {
    let directory = "";
    let worker: RaceWorker | undefined;
    const error = await runRaceScenario(async ({ race, startWorker }) => {
      directory = race.directory;
      const ready = join(directory, "timeout-ready");
      worker = startWorker(fixtureWorkerConfiguration(race, "timeout", {
        fixtureMode: "ready-only",
        fixtureReadinessDelayMilliseconds: 5_000,
        startReady: ready,
      }));
      await worker.waitForReady({
        deadlineMilliseconds: 100,
        marker: "timeout fixture marker",
        path: ready,
      });
    }).then(() => undefined, (failure: unknown) => failure);

    expect(String(error)).toContain("timeout fixture marker");
    expect(String(error)).toContain("100 ms startup deadline");
    await expectRaceScenarioCleaned(worker!, directory);
  });

  test("propagates non-missing readiness filesystem errors", async () => {
    let directory = "";
    let worker: RaceWorker | undefined;
    const error = await runRaceScenario(async ({ race, startWorker }) => {
      directory = race.directory;
      worker = startWorker(fixtureWorkerConfiguration(race, "filesystem", {
        fixtureMode: "ready-only",
        fixtureReadinessDelayMilliseconds: 5_000,
      }));
      await worker.waitForReady({
        deadlineMilliseconds: 100,
        marker: "filesystem error fixture",
        path: directory,
      });
    }).then(() => undefined, (failure: unknown) => failure);

    expect(error).toMatchObject({ code: "EISDIR" });
    await expectRaceScenarioCleaned(worker!, directory);
  });

  test("cleans a blocked worker without replacing an assertion failure", async () => {
    const primaryFailure = new Error("intentional parent assertion failure");
    const cleanupFailure = new Error("unique cleanup diagnostic");
    let directory = "";
    let worker: RaceWorker | undefined;
    const error = await runRaceScenario(async ({
      deferCleanup,
      race,
      startWorker,
    }) => {
      directory = race.directory;
      const ready = join(directory, "assertion-ready");
      worker = startWorker(fixtureWorkerConfiguration(race, "assertion", {
        fixtureMode: "ready-only",
        startReady: ready,
        startRelease: join(directory, "unreleased-assertion-worker"),
      }));
      deferCleanup(async () => {
        throw cleanupFailure;
      });
      await worker.waitForReady({ marker: "assertion fixture", path: ready });
      throw primaryFailure;
    }).then(() => undefined, (failure: unknown) => failure);

    expect(error).toBe(primaryFailure);
    expect(primaryFailure.cause).toBeInstanceOf(AggregateError);
    expect((primaryFailure.cause as AggregateError).errors).toContain(
      cleanupFailure,
    );
    await expectRaceScenarioCleaned(worker!, directory);
  });

  test("terminates readiness when the parent cancels", async () => {
    let directory = "";
    let worker: RaceWorker | undefined;
    const error = await runRaceScenario(async ({ race, startWorker }) => {
      directory = race.directory;
      const ready = join(directory, "cancelled-ready");
      worker = startWorker(fixtureWorkerConfiguration(race, "cancelled", {
        fixtureMode: "ready-only",
        fixtureReadinessDelayMilliseconds: 5_000,
        startReady: ready,
      }));
      await worker.waitForReady({
        marker: "parent-cancelled fixture",
        path: ready,
        signal: AbortSignal.timeout(50),
      });
    }).then(() => undefined, (failure: unknown) => failure);

    expect(String(error)).toContain("parent-cancelled fixture");
    expect(String(error)).toContain("cancelled by the parent");
    await expectRaceScenarioCleaned(worker!, directory);
  });
});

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
      await runRaceScenario(async ({ deferCleanup, race, startWorker }) => {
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
        deferCleanup(() => writeFile(holdRelease, "release", "utf8"));
        deferCleanup(() => writeFile(
          secondStartRelease,
          "release",
          "utf8",
        ));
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
        const first = startWorker({
          ...shared,
          holdReady,
          holdRelease,
          identifier: "separate-process-a",
          model: "FirstWriteHold",
          protectionKey: credentialProtectionKey.toString("base64url"),
          resultFile: firstResultFile,
        });
        await first.waitForReady({
          marker: "first-writer trigger barrier",
          path: holdReady,
        });

        const second = startWorker({
          ...shared,
          identifier: "separate-process-b",
          model: "FirstWriteContender",
          operationStarted: secondStarted,
          protectionKey: secondKey.toString("base64url"),
          resultFile: secondResultFile,
          startReady: secondReady,
          startRelease: secondStartRelease,
        });
        await second.waitForReady({
          marker: "second-worker start barrier",
          path: secondReady,
        });
        await writeFile(secondStartRelease, "release", "utf8");
        await second.waitForReady({
          marker: "second-worker operation start",
          path: secondStarted,
        });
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
      });
    },
    75_000,
  );

  test.each([
    "consume",
    "destroy",
    "revokeByGrantId",
  ] as const)(
    "keeps a wrong-key %s atomic with its guard check during first write",
    async (operation) => {
      const observation = await runWrongKeyMutationRace(operation);

      expect(observation.reachedMutationWindow).toBe(false);
      expect(observation.correctResult).toEqual({ status: "fulfilled" });
      expect(observation.wrongResult).toEqual({
        status: "rejected",
        error: "TypeError: Protocol persistence operation failed.",
      });
      expect(observation.records).toHaveLength(1);
      expect(observation.records[0]?.consumed_at).toBeNull();
    },
    75_000,
  );

  test("detects an intentionally non-atomic wrong-key mutation fixture", async () => {
    const observation = await runWrongKeyMutationRace(
      "revokeByGrantId",
      true,
    );

    expect(observation.reachedMutationWindow).toBe(true);
    expect(observation.correctResult).toEqual({ status: "fulfilled" });
    expect(observation.wrongResult).toEqual({ status: "fulfilled" });
    expect(observation.records).toHaveLength(0);
  }, 75_000);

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
