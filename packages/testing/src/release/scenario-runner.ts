import { AssertionError } from "node:assert";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDatabaseFixture, type DatabaseFixture } from "../database-fixture.js";
import { startOwnedProcess, type OwnedProcess } from "../process/owned-process.js";
import {
  createObservedReleaseEvidence,
  releaseScenarioKey,
  type ReleaseScenarioCase,
  type ReleaseScenarioContext,
  type ReleaseScenarioKey,
  type ReleaseScenarioModule,
} from "./scenario-manifest.js";

const processWorker = fileURLToPath(new URL("./process-worker.mjs", import.meta.url));

const instrumentedContentionCases = new Set([
  "CC-03", "CC-04", "CC-05", "CC-07", "CC-08", "CC-09", "CC-11", "CC-12",
  "VS-05", "VS-06", "AC-06",
]);

interface ReleaseProcessIdentity {
  readonly pid: number;
  readonly node: string;
  readonly abi: string;
}

function nextChildIdentity(worker: OwnedProcess): ReleaseProcessIdentity {
  const receipts = [...worker.stdout.matchAll(/^Reserbase release child (\{[^\r\n]+\})$/gmu)];
  const receipt = receipts[0]?.[1];
  if (receipts.length !== 1 || receipt === undefined) {
    throw new Error("Release host did not report exactly one Next child identity");
  }
  const { pid, node, abi } = JSON.parse(receipt) as ReleaseProcessIdentity;
  if (!Number.isSafeInteger(pid) || pid <= 0
    || node !== process.versions.node || abi !== process.versions.modules) {
    throw new Error("Release host did not report the expected Next child runtime");
  }
  return Object.freeze({ pid, node, abi });
}

export interface RunReleaseScenarioOptions {
  readonly row: ReleaseScenarioKey;
  readonly scenario: ReleaseScenarioCase;
  readonly module: ReleaseScenarioModule;
  readonly packageDirectory: string;
  readonly interruptionModule?: string;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
}

export interface ReleaseScenarioExecution {
  readonly key: string;
  readonly processCount: number;
  readonly processes: readonly number[];
  readonly processIdentities: readonly ReleaseProcessIdentity[];
  readonly namespaceStrategy: "schema" | "prefix" | "database";
  readonly origins: readonly string[];
  readonly evidence: ReturnType<typeof createObservedReleaseEvidence>;
}

export class ReleaseScenarioAssertionFailure extends Error {}

async function reservePort() {
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const address = reservation.address();
  if (address === null || typeof address === "string") {
    reservation.close();
    throw new Error("Release host has no assigned TCP port");
  }
  return { reservation, port: address.port };
}

async function closeReservation(reservation: Server) {
  if (!reservation.listening) return;
  await new Promise<void>((resolve, reject) => {
    reservation.close((error) => error === undefined ? resolve() : reject(error));
  });
}

function databaseUrl(fixture: DatabaseFixture) {
  const options = fixture.createDataSource({
    entities: [], migrations: [], synchronize: false,
  }).options;
  if (options.type !== "postgres" && options.type !== "mysql") return undefined;
  const url = new URL(`${options.type}://${options.host ?? "127.0.0.1"}`);
  url.port = String(options.port);
  url.username = options.username ?? "";
  if (typeof options.password === "function") throw new TypeError("Release database fixture has an unsupported credential");
  url.password = options.password ?? "";
  url.pathname = `/${fixture.databaseName}`;
  return url.href;
}

async function isProductionHostLive(origin: string, signal: AbortSignal) {
  const response = await fetch(`${origin}/api/reserbase/health/live`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
  }).catch(() => undefined);
  if (response === undefined) return false;
  await response.body?.cancel();
  return response.ok;
}

export async function runReleaseScenario(options: RunReleaseScenarioOptions): Promise<ReleaseScenarioExecution> {
  const { row, scenario, packageDirectory } = options;
  if (scenario.id !== row.id || scenario.surface !== row.surface) {
    throw new Error("Release scenario does not match its required row");
  }

  const processCount = row.surface === "contention" && row.target !== "sqlite" ? 2 : 1;
  const root = await mkdtemp(join(tmpdir(), "reserbase-release-"));
  const reservations: Awaited<ReturnType<typeof reservePort>>[] = [];
  const workers: Array<OwnedProcess | undefined> = [];
  const observedWorkers: OwnedProcess[] = [];
  const processes: number[] = [];
  const processIdentities: ReleaseProcessIdentity[] = [];
  const childIds: Array<number | undefined> = [];
  let fixture: DatabaseFixture | undefined;
  let context: ReleaseScenarioContext | undefined;
  let outcome: ReleaseScenarioExecution | undefined;
  let failure: unknown;

  try {
    fixture = await createDatabaseFixture(row.target);
    for (let index = 0; index < processCount; index++) {
      reservations.push(await reservePort());
    }
    const origins = Object.freeze(reservations.map(({ port }) => `http://127.0.0.1:${port}`));
    const interruptionDirectories = Object.freeze(origins.map((_, index) => join(root, `process-${index}`)));
    await Promise.all(interruptionDirectories.map((directory) => mkdir(directory, { mode: 0o700 })));
    const url = databaseUrl(fixture);
    const usesInstrumentation = row.id === "CX-06"
      || (row.surface === "contention" && instrumentedContentionCases.has(row.id));
    const fixtureModule = usesInstrumentation ? options.interruptionModule : undefined;
    const environment = Object.freeze({
      ...process.env,
      ...options.environment,
      NEXT_TELEMETRY_DISABLED: "1",
      RESERBASE_PUBLIC_ORIGIN: origins[0]!,
      RESERBASE_DATABASE_DIALECT: row.target,
      RESERBASE_DATABASE_NAMESPACE: row.namespaceStrategy === "database" ? fixture.namespaceDatabaseName : "rb_release_",
      RESERBASE_DATABASE_NAMESPACE_STRATEGY: row.namespaceStrategy,
      RESERBASE_DATABASE_URL: url,
      RESERBASE_DATABASE_PATH: row.target === "sqlite" ? fixture.databaseName : undefined,
      RESERBASE_CREDENTIAL_PROTECTION_KEY: randomBytes(32).toString("base64url"),
      RESERBASE_EXAMPLE_ACCEPTANCE: "1",
      RESERBASE_EXAMPLE_SCENARIO_ID: row.id,
      RESERBASE_EXAMPLE_INTERRUPTION_DIRECTORY: undefined,
      RESERBASE_EXAMPLE_FIXTURE_MODULE: undefined,
    });
    let recorded: ReturnType<typeof createObservedReleaseEvidence> | undefined;

    function requireOrigin(index: number) {
      const origin = origins[index];
      if (origin === undefined) throw new RangeError("Release host index is invalid");
      return origin;
    }

    async function start(index: number) {
      const origin = requireOrigin(index);
      if (workers[index] !== undefined) throw new Error("Release host is already running");
      const { reservation, port } = reservations[index]!;
      await closeReservation(reservation);
      const owned = await startOwnedProcess({
        command: process.execPath,
        args: [processWorker, String(port)],
        cwd: packageDirectory,
        environment: {
          ...environment,
          NODE_ENV: "production",
          RESERBASE_PUBLIC_ORIGIN: origin,
          RESERBASE_EXAMPLE_INTERRUPTION_DIRECTORY: interruptionDirectories[index],
          RESERBASE_EXAMPLE_FIXTURE_MODULE: fixtureModule,
        },
        listenerPaths: [origin],
      });
      workers[index] = owned;
      observedWorkers.push(owned);
      await owned.waitUntilReady((signal) => isProductionHostLive(origin, signal), {
        description: `release host ${releaseScenarioKey(row)} #${index}`,
        timeoutMs: 30_000,
      });
      const identity = nextChildIdentity(owned);
      childIds[index] = identity.pid;
      processes.push(identity.pid);
      processIdentities.push(identity);
    }

    async function stop(index: number) {
      requireOrigin(index);
      const owned = workers[index];
      if (owned === undefined) throw new Error("Release host is not running");
      await owned.close();
      workers[index] = undefined;
      childIds[index] = undefined;
    }

    context = Object.freeze({
      ...row,
      origin: origins[0]!,
      origins,
      env: environment,
      interruptionDirectories,
      originProcessId(index: number) {
        requireOrigin(index);
        const childId = childIds[index];
        if (childId === undefined) throw new Error("Release host is not running");
        return childId;
      },
      originOutput(index: number) {
        const worker = workers[index];
        if (worker === undefined) throw new Error("Release host is not running");
        return { stdout: worker.stdout, stderr: worker.stderr };
      },
      interruptOrigin: stop,
      async replaceOrigin(index: number) {
        if (workers[index] !== undefined) await stop(index);
        await start(index);
      },
      record(input: Parameters<typeof createObservedReleaseEvidence>[0]) {
        if (recorded !== undefined) throw new Error("Release scenario recorded more than one observation");
        recorded = createObservedReleaseEvidence(input);
      },
    });
    await options.module.prepareReleaseHost?.(context);
    for (let index = 0; index < processCount; index++) await start(index);
    try {
      await scenario.run(context);
    } catch (error) {
      if (error instanceof AssertionError) {
        throw new ReleaseScenarioAssertionFailure("Release scenario assertion failed", { cause: error });
      }
      throw error;
    }
    if (recorded === undefined) throw new Error("Release scenario did not record public and persisted evidence");
    outcome = Object.freeze({
      key: releaseScenarioKey(row), processCount,
      namespaceStrategy: row.namespaceStrategy ?? (row.target === "postgres" ? "schema" : "prefix"),
      origins,
      processes: Object.freeze(processes),
      processIdentities: Object.freeze(processIdentities),
      evidence: recorded,
    });
  } catch (error) {
    failure = error;
  }

  const cleanup = await Promise.allSettled([
    ...workers.map(async (owned) => { await owned?.close(); }),
    ...reservations.map(({ reservation }) => closeReservation(reservation)),
  ]);
  const cleanupFailures = cleanup.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  const releaseSafe = cleanupFailures.length === 0;
  try {
    if (context !== undefined) await options.module.cleanupReleaseHost?.(context);
  } catch (error) {
    cleanupFailures.push(error);
  }
  try {
    if (releaseSafe) {
      await fixture?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  } catch (error) {
    cleanupFailures.push(error);
  }
  if (options.environment?.RESERBASE_RELEASE_DEBUG === "1" && (failure !== undefined || cleanupFailures.length > 0)) {
    for (const worker of observedWorkers) {
      let diagnostic = (worker.stdout + "\n" + worker.stderr)
        .replace(/(?:mysql|postgres(?:ql)?):\/\/[^\s]+/giu, "[database URL redacted]")
        .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=-]+/giu, "[credential redacted]");
      for (const [name, value] of Object.entries(context?.env ?? {})) {
        if (/(?:password|credential|token|secret|key)/iu.test(name) && value !== undefined && value.length >= 8) {
          diagnostic = diagnostic.replaceAll(value, "[credential redacted]");
        }
      }
      if (diagnostic.trim() !== "") process.stderr.write(`Owned Next output for ${releaseScenarioKey(row)}:\n${diagnostic}\n`);
    }
  }
  if (cleanupFailures.length > 0) {
    throw new AggregateError(
      failure === undefined ? cleanupFailures : [failure, ...cleanupFailures],
      `Release environment could not be cleaned for ${releaseScenarioKey(row)}`,
    );
  }
  if (failure !== undefined) throw failure;
  if (outcome === undefined) throw new Error("Release scenario did not finish");
  return outcome;
}
