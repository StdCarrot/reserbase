import { execFile, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { beforeAll, expect, test, vi } from "vitest";

import {
  VERIFICATION_PROCESS_ANCESTRY_ENV,
  VERIFICATION_PROCESS_PARENT_ENV,
  VERIFICATION_PROCESS_REGISTRY_ENV,
  VERIFICATION_PROCESS_SCAN_ARGUMENTS,
  VERIFICATION_PROCESS_TOKEN_ENV,
  VERIFICATION_PROCESS_TREE_ROOT_ENV,
  executeVerificationCommand,
} from "../scripts/verification-process.mjs";
import {
  OWNED_PROCESS_ANCESTRY_ENV,
  OWNED_PROCESS_PARENT_ENV,
  OWNED_PROCESS_REGISTRY_ENV,
  OWNED_PROCESS_TOKEN_ENV,
  OWNED_PROCESS_TREE_ROOT_ENV,
} from "../packages/testing/src/index.js";
import {
  OWNED_PROCESS_SCAN_ARGUMENTS,
} from "../packages/testing/src/process/owned-process.js";

const fixturePath = resolve(
  import.meta.dirname,
  "fixtures/verification-process-child.mjs",
);
const productionHostFixturePath = resolve(
  import.meta.dirname,
  "fixtures/verification-production-host.mjs",
);
const sameGroupFixturePath = resolve(
  import.meta.dirname,
  "fixtures/verification-same-group-child.mjs",
);
const ownedProcessRegistrarFixturePath = resolve(
  import.meta.dirname,
  "fixtures/verification-owned-process-registrar.mjs",
);
const preidentityMultipleFixturePath = resolve(
  import.meta.dirname,
  "fixtures/verification-preidentity-multiple.mjs",
);
const executeFile = promisify(execFile);

beforeAll(async () => {
  await executeFile("pnpm", ["--filter", "@reserbase/testing", "build"], {
    cwd: resolve(import.meta.dirname, ".."),
    timeout: 60_000,
  });
}, 120_000);

test("keeps TypeScript and verifier ownership protocol variables in parity", () => {
  expect({
    ancestry: VERIFICATION_PROCESS_ANCESTRY_ENV,
    parent: VERIFICATION_PROCESS_PARENT_ENV,
    registry: VERIFICATION_PROCESS_REGISTRY_ENV,
    token: VERIFICATION_PROCESS_TOKEN_ENV,
    treeRoot: VERIFICATION_PROCESS_TREE_ROOT_ENV,
  }).toEqual({
    ancestry: OWNED_PROCESS_ANCESTRY_ENV,
    parent: OWNED_PROCESS_PARENT_ENV,
    registry: OWNED_PROCESS_REGISTRY_ENV,
    token: OWNED_PROCESS_TOKEN_ENV,
    treeRoot: OWNED_PROCESS_TREE_ROOT_ENV,
  });
});

test("uses the portable POSIX process scan in both ownership implementations", () => {
  expect(VERIFICATION_PROCESS_SCAN_ARGUMENTS).toEqual({
    darwin: [
      "eww", "-ax", "-o", "pid=", "-o", "pgid=", "-o", "lstart=",
      "-o", "command=",
    ],
    linux: [
      "eww", "-e", "-o", "pid=", "-o", "pgid=", "-o", "lstart=",
      "-o", "command=",
    ],
  });
  expect(OWNED_PROCESS_SCAN_ARGUMENTS).toEqual(
    VERIFICATION_PROCESS_SCAN_ARGUMENTS,
  );
});

test("retains a verifier temporary path that becomes TMPDIR before primary cleanup", async () => {
  const fixtureRoot = await mkdtemp(
    join(tmpdir(), "reserbase-verifier-changing-temp-root-"),
  );
  const initialTemporaryRoot = join(fixtureRoot, "initial");
  const temporaryDirectory = join(fixtureRoot, "owned");
  const sentinelPath = join(temporaryDirectory, "sentinel.txt");
  await Promise.all([
    mkdir(initialTemporaryRoot, { recursive: true }),
    mkdir(temporaryDirectory, { recursive: true }),
  ]);
  await writeFile(sentinelPath, "preserve");
  const previousTmpdir = process.env.TMPDIR;
  let retainedRegistry: string | undefined;
  process.env.TMPDIR = `${initialTemporaryRoot}/`;

  try {
    const result = await executeVerificationCommand({
      arguments: [
        "--eval",
        "console.log('verification-ready');setTimeout(()=>{},100)",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      onStdout(value: string) {
        if (value.includes("verification-ready")) {
          process.env.TMPDIR = `${temporaryDirectory}/`;
        }
      },
      shutdownTimeoutMs: 50,
      temporaryPaths: [temporaryDirectory],
    });
    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];

    expect(result.cleanupDiagnostics.join("\n")).toMatch(
      /temporary path retained.+process temporary root/isu,
    );
    expect(result.exitCode).toBe(1);
    expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
    expect(retainedRegistry).toBeDefined();
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
});

test("retains a verifier temporary path that becomes TMPDIR before emergency cleanup", async () => {
  const fixtureRoot = await mkdtemp(
    join(tmpdir(), "reserbase-verifier-emergency-temp-root-"),
  );
  const initialTemporaryRoot = join(fixtureRoot, "initial");
  const temporaryDirectory = join(fixtureRoot, "owned");
  const sentinelPath = join(temporaryDirectory, "sentinel.txt");
  const statePath = join(fixtureRoot, "state.json");
  await Promise.all([
    mkdir(initialTemporaryRoot, { recursive: true }),
    mkdir(temporaryDirectory, { recursive: true }),
  ]);
  await writeFile(sentinelPath, "preserve");
  const previousTmpdir = process.env.TMPDIR;
  let retainedRegistry: string | undefined;
  let state: FixtureState | undefined;
  process.env.TMPDIR = `${initialTemporaryRoot}/`;

  try {
    const controller = new AbortController();
    const statePromise = waitForState(statePath);
    const resultPromise = executeVerificationCommand({
      abortSignal: controller.signal,
      arguments: [fixturePath, statePath, temporaryDirectory, "wait", "0"],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      onStdout(value: string) {
        if (value.includes("fixture-ready")) {
          process.env.TMPDIR = `${temporaryDirectory}/`;
          controller.abort("SIGTERM");
        }
      },
      shutdownTimeoutMs: 100,
    }, {
      afterClosingMarker() {
        throw new Error("injected primary cleanup failure");
      },
    });
    state = await statePromise;
    const result = await resultPromise;
    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];

    expect(result.cleanupDiagnostics.join("\n")).toMatch(
      /temporary path retained.+process temporary root/isu,
    );
    expect(result.cleanupDiagnostics.join("\n")).toContain(
      "injected primary cleanup failure",
    );
    expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
    expect(await processGroupIsAlive(state.outerProcessGroupId)).toBe(false);
    expect(await processGroupIsAlive(state.listenerProcessGroupId)).toBe(false);
    expect(retainedRegistry).toBeDefined();
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    if (state !== undefined) {
      for (const processGroupId of new Set([
        state.listenerProcessGroupId,
        state.outerProcessGroupId,
      ])) {
        if (await processGroupIsAlive(processGroupId)) {
          signalGroup(processGroupId, "SIGKILL");
        }
      }
    }
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}, 10_000);

test.each(["identity", "registry"] as const)(
  "rolls back the exact verifier group when %s initialization fails",
  async (failurePoint) => {
    const expectedMessage = `${failurePoint} initialization failed`;
    let spawnedPid = 0;
    let spawnedProcessGroupId = 0;
    let registryDirectory: string | undefined;
    const startedAt = Date.now();

    try {
      const result = await executeVerificationCommand({
        arguments: [
          "--eval",
          "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
        ],
        command: process.execPath,
        cwd: resolve(import.meta.dirname, ".."),
        environment: process.env,
        shutdownTimeoutMs: 50,
      }, failurePoint === "identity" ? {
        inspectProcess(pid: number) {
          spawnedPid = pid;
          spawnedProcessGroupId = pid;
          throw new Error(expectedMessage);
        },
      } : {
        async writeRegistryEntry(directory: string, entry: {
          readonly id: string;
          readonly pid: number;
          readonly processGroupId: number;
        }) {
          registryDirectory = directory;
          spawnedPid = entry.pid;
          spawnedProcessGroupId = entry.processGroupId;
          await writeFile(
            join(directory, `.${entry.id}.injected.tmp`),
            "pending",
          );
          throw new Error(expectedMessage);
        },
      });

      expect(result).toMatchObject({ exitCode: 1, timedOut: false });
      expect(result.stderr).toContain(expectedMessage);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(await processIsAlive(spawnedPid)).toBe(false);
      expect(await processGroupIsAlive(spawnedProcessGroupId)).toBe(false);
      if (registryDirectory !== undefined) {
        expect(await pathExists(registryDirectory)).toBe(false);
      }
    } finally {
      if (
        spawnedProcessGroupId > 0
        && await processGroupIsAlive(spawnedProcessGroupId)
      ) {
        signalGroup(spawnedProcessGroupId, "SIGKILL");
      }
    }
  },
);

test("retains verifier starting-reservation resources when TMPDIR changes during initialization rollback", async () => {
  const fixtureRoot = await mkdtemp(
    join(tmpdir(), "reserbase-verifier-starting-temp-root-"),
  );
  const initialTemporaryRoot = join(fixtureRoot, "initial");
  const temporaryDirectory = join(fixtureRoot, "owned");
  const sentinelPath = join(temporaryDirectory, "sentinel.txt");
  await Promise.all([
    mkdir(initialTemporaryRoot, { recursive: true }),
    mkdir(temporaryDirectory, { recursive: true }),
  ]);
  await writeFile(sentinelPath, "preserve");
  const previousTmpdir = process.env.TMPDIR;
  let processGroupId = 0;
  let retainedRegistry: string | undefined;
  process.env.TMPDIR = `${initialTemporaryRoot}/`;

  try {
    const result = await executeVerificationCommand({
      arguments: [
        "--eval",
        "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 50,
      temporaryPaths: [temporaryDirectory],
    }, {
      async writeRegistryEntry(directory: string, entry: {
        readonly processGroupId: number;
      }) {
        retainedRegistry = directory;
        processGroupId = entry.processGroupId;
        process.env.TMPDIR = `${temporaryDirectory}/`;
        throw new Error("injected initialization failure");
      },
    });

    expect(result.stderr).toContain("injected initialization failure");
    expect(result.cleanupDiagnostics.join("\n")).toMatch(
      /temporary path retained.+process temporary root/isu,
    );
    expect(result.exitCode).toBe(1);
    expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
    expect(await processGroupIsAlive(processGroupId)).toBe(false);
    expect(retainedRegistry).toBeDefined();
    expect(await readdir(retainedRegistry!)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^\.starting-/u)]),
    );
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    if (processGroupId > 0 && await processGroupIsAlive(processGroupId)) {
      signalGroup(processGroupId, "SIGKILL");
    }
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}, 10_000);

test("retains an owner-created verifier registry that becomes TMPDIR when spawn fails", async () => {
  const fixtureRoot = await mkdtemp(
    join(tmpdir(), "reserbase-verifier-spawn-registry-root-"),
  );
  const initialTemporaryRoot = join(fixtureRoot, "initial");
  await mkdir(initialTemporaryRoot, { recursive: true });
  const previousTmpdir = process.env.TMPDIR;
  let registryDirectory: string | undefined;
  process.env.TMPDIR = `${initialTemporaryRoot}/`;

  try {
    const request = {
      arguments: [],
      get command() {
        const registryName = readdirSync(initialTemporaryRoot).find((name) => (
          name.startsWith("reserbase-verification-registry-")
        ));
        if (registryName === undefined) {
          throw new Error("Verifier registry was not created before spawn");
        }
        registryDirectory = join(initialTemporaryRoot, registryName);
        process.env.TMPDIR = `${registryDirectory}/`;
        return "/definitely-not-a-reserbase-command";
      },
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
    };
    const result = await executeVerificationCommand(request);

    expect(result.stderr).toMatch(/ENOENT|could not start/iu);
    expect(result.cleanupDiagnostics.join("\n")).toMatch(
      /verification process registry retained.+process temporary root/isu,
    );
    expect(result.exitCode).toBe(1);
    expect(registryDirectory).toBeDefined();
    expect(await pathExists(registryDirectory!)).toBe(true);
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    if (registryDirectory !== undefined) {
      await rm(registryDirectory, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
});

test.each(["registry", "registry child"] as const)(
  "retains an owner-created verifier registry when %s becomes TMPDIR during initialization rollback",
  async (temporaryRootScope) => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-verifier-init-registry-root-"),
    );
    const initialTemporaryRoot = join(fixtureRoot, "initial");
    await mkdir(initialTemporaryRoot, { recursive: true });
    const previousTmpdir = process.env.TMPDIR;
    let processGroupId = 0;
    let registryDirectory: string | undefined;
    let changedTemporaryRoot: string | undefined;
    process.env.TMPDIR = `${initialTemporaryRoot}/`;

    try {
      const result = await executeVerificationCommand({
        arguments: [
          "--eval",
          "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
        ],
        command: process.execPath,
        cwd: resolve(import.meta.dirname, ".."),
        environment: process.env,
        shutdownTimeoutMs: 50,
      }, {
        async writeRegistryEntry(directory: string, entry: {
          readonly processGroupId: number;
        }) {
          registryDirectory = directory;
          processGroupId = entry.processGroupId;
          changedTemporaryRoot = temporaryRootScope === "registry"
            ? directory
            : join(directory, "current-temp-root");
          await mkdir(changedTemporaryRoot, { recursive: true });
          await writeFile(join(changedTemporaryRoot, "sentinel.txt"), "preserve");
          process.env.TMPDIR = `${changedTemporaryRoot}/`;
          throw new Error("injected registry initialization failure");
        },
      });

      expect(result.stderr).toContain("injected registry initialization failure");
      expect(result.cleanupDiagnostics.join("\n")).toMatch(
        /verification process registry retained.+process temporary root/isu,
      );
      expect(result.exitCode).toBe(1);
      expect(await readFile(join(changedTemporaryRoot!, "sentinel.txt"), "utf8")).toBe(
        "preserve",
      );
      expect(await processGroupIsAlive(processGroupId)).toBe(false);
      expect(await pathExists(registryDirectory!)).toBe(true);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      if (processGroupId > 0 && await processGroupIsAlive(processGroupId)) {
        signalGroup(processGroupId, "SIGKILL");
      }
      if (registryDirectory !== undefined) {
        await rm(registryDirectory, { force: true, recursive: true });
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  },
  10_000,
);

test("retains an owner-created verifier registry that becomes TMPDIR before normal cleanup", async () => {
  const fixtureRoot = await mkdtemp(
    join(tmpdir(), "reserbase-verifier-close-registry-root-"),
  );
  const initialTemporaryRoot = join(fixtureRoot, "initial");
  await mkdir(initialTemporaryRoot, { recursive: true });
  const previousTmpdir = process.env.TMPDIR;
  let processGroupId = 0;
  let registryDirectory: string | undefined;
  process.env.TMPDIR = `${initialTemporaryRoot}/`;

  try {
    const result = await executeVerificationCommand({
      arguments: [
        "--eval",
        "console.log('verification-ready');setTimeout(()=>{},100)",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      onStdout(value: string) {
        if (value.includes("verification-ready")) {
          process.env.TMPDIR = `${registryDirectory}/`;
        }
      },
      shutdownTimeoutMs: 50,
    }, {
      async writeRegistryEntry(directory: string, entry: Readonly<{
        readonly id: string;
        readonly processGroupId: number;
      }>) {
        registryDirectory = directory;
        processGroupId = entry.processGroupId;
        await writeFile(join(directory, `${entry.id}.json`), JSON.stringify(entry));
        await writeFile(join(directory, "sentinel.txt"), "preserve");
      },
    });

    expect(result.cleanupDiagnostics.join("\n")).toMatch(
      /verification process registry retained.+process temporary root/isu,
    );
    expect(result.exitCode).toBe(1);
    expect(await readFile(join(registryDirectory!, "sentinel.txt"), "utf8")).toBe(
      "preserve",
    );
    expect(await processGroupIsAlive(processGroupId)).toBe(false);
    expect(await pathExists(registryDirectory!)).toBe(true);
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    if (processGroupId > 0 && await processGroupIsAlive(processGroupId)) {
      signalGroup(processGroupId, "SIGKILL");
    }
    if (registryDirectory !== undefined) {
      await rm(registryDirectory, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}, 10_000);

test.each(["actual", "reuse-initial-discovery"] as const)(
  "drains every token-owned verifier group when identity initialization fails (%s)",
  async (scanMode) => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-verification-preidentity-multiple-"),
    );
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    let state: PreidentityMultipleState | undefined;
    let scanCount = 0;
    let retainedRegistry: string | undefined;

    try {
      const result = await executeVerificationCommand({
        arguments: [preidentityMultipleFixturePath, statePath],
        command: process.execPath,
        cwd: resolve(import.meta.dirname, ".."),
        environment: process.env,
        shutdownTimeoutMs: 50,
        temporaryPaths: [temporaryDirectory],
      }, {
        ...(scanMode !== "reuse-initial-discovery" ? {} : {
          processIdentitiesWithOwnerToken() {
            scanCount += 1;
            const pids = [state!.rootPid, state!.extraPid];
            if (scanCount === 1) {
              const identities = pids.map((pid) => {
                const output = execFileSync("ps", [
                  "-o", "pgid=", "-o", "lstart=", "-p", String(pid),
                ], { encoding: "utf8" }).trim();
                const match = /^(\d+)\s+(.+)$/u.exec(output)!;
                return {
                  pid,
                  processGroupId: Number(match[1]),
                  processStartIdentity: match[2]!.trim(),
                };
              });
              return { diagnostics: [], identities };
            }
            const anyGroupIsLive = pids.some((pid) => {
              try {
                return !execFileSync("ps", ["-o", "state=", "-p", String(pid)], {
                  encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
                }).trim().startsWith("Z");
              } catch { return false; }
            });
            return {
              diagnostics: anyGroupIsLive ? ["Initial discovery was not drained before its absence scan"] : [],
              identities: [],
            };
          },
        }),
        inspectProcess() {
          state = waitForPreidentityStateSync(statePath);
          return undefined;
        },
      });

      retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
        result.registryDiagnostics ?? "",
      )?.[1];
      if (scanMode === "reuse-initial-discovery") expect(scanCount).toBeGreaterThanOrEqual(2);
      expect(result).toMatchObject({
        cleanupDiagnostics: [],
        exitCode: 1,
        registryDiagnostics: null,
        timedOut: false,
      });
      expect(result.stderr).toMatch(/identity could not be registered/iu);
      expect(await processGroupIsAlive(state!.rootProcessGroupId)).toBe(false);
      expect(await processGroupIsAlive(state!.extraProcessGroupId)).toBe(false);
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      if (state !== undefined) {
        for (const processGroupId of new Set([
          state.rootProcessGroupId,
          state.extraProcessGroupId,
        ])) {
          if (await processGroupIsAlive(processGroupId)) {
            signalGroup(processGroupId, "SIGKILL");
          }
        }
      }
      if (retainedRegistry !== undefined) {
        await rm(retainedRegistry, { force: true, recursive: true });
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  },
  10_000,
);

type FixtureState = Readonly<{
  listenerPid: number;
  listenerProcessGroupId: number;
  outerPid: number;
  outerProcessGroupId: number;
  port: number;
}>;

type ProductionHostFixtureState = FixtureState & Readonly<{
  temporaryDirectory: string;
}>;

type OwnedProcessRegistrarState = Readonly<{
  childPid: number;
  childProcessGroupId: number;
  extraPid?: number;
  extraProcessGroupId?: number;
  listenerPid: number;
  port: number;
  registrarPid: number;
  temporaryDirectory: string;
}>;

type PreidentityMultipleState = Readonly<{
  extraPid: number;
  extraProcessGroupId: number;
  rootPid: number;
  rootProcessGroupId: number;
}>;

function waitForPreidentityStateSync(path: string) {
  const deadline = Date.now() + 5_000;
  while (!existsSync(path) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  if (!existsSync(path)) {
    throw new Error("The pre-identity fixture did not publish process state.");
  }
  return JSON.parse(readFileSync(path, "utf8")) as PreidentityMultipleState;
}

function signalGroup(processGroupId: number, signal: NodeJS.Signals) {
  try {
    if (process.platform === "win32") {
      process.kill(processGroupId, signal);
    } else {
      process.kill(-processGroupId, signal);
    }
  } catch (error) {
    if (
      typeof error !== "object"
      || error === null
      || !("code" in error)
      || error.code !== "ESRCH"
    ) {
      throw error;
    }
  }
}

async function waitForState(path: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(path, "utf8")) as FixtureState;
    } catch (error) {
      if (error instanceof SyntaxError) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        continue;
      }
      if (
        typeof error !== "object"
        || error === null
        || !("code" in error)
        || error.code !== "ENOENT"
      ) {
        throw error;
      }
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error("The verification fixture did not publish process state.");
}

async function waitForRegistrarState(path: string) {
  return waitForState(path) as unknown as Promise<OwnedProcessRegistrarState>;
}

async function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ESRCH"
    ) {
      return false;
    }
    throw error;
  }
}

async function processGroupIsAlive(processGroupId: number) {
  if (process.platform !== "win32") {
    try {
      const { stdout } = await executeFile(
        "ps",
        ["-ax", "-o", "pgid=", "-o", "state="],
        { encoding: "utf8" },
      );
      return stdout.split("\n").some((line) => {
        const match = /^\s*(\d+)\s+(\S+)\s*$/u.exec(line);
        return match?.[1] !== undefined
          && Number(match[1]) === processGroupId
          && match[2]?.startsWith("Z") === false;
      });
    } catch {
      // Fall through to the portable signal probe when process inspection fails.
    }
  }
  try {
    process.kill(
      process.platform === "win32" ? processGroupId : -processGroupId,
      0,
    );
    return true;
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ESRCH"
    ) {
      return false;
    }
    throw error;
  }
}

async function pathExists(path: string) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

async function registrySnapshot(directory: string) {
  const names = (await readdir(directory)).sort();
  return Promise.all(names.map(async (name) => ({
    contents: await readFile(join(directory, name), "utf8"),
    name,
  })));
}

async function runNestedFixture(options: {
  readonly behavior: "exit" | "wait";
  readonly exitCode?: number;
  readonly signal?: "SIGINT" | "SIGTERM";
  readonly timeoutMs?: number;
}) {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-verifier-red-"));
  const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
  const statePath = join(fixtureRoot, "state.json");
  let retainedRegistry: string | undefined;
  let state: FixtureState | undefined;

  try {
    const controller = new AbortController();
    const statePromise = waitForState(statePath);
    const resultPromise = executeVerificationCommand({
      abortSignal: controller.signal,
      arguments: [
        fixturePath,
        statePath,
        temporaryDirectory,
        options.behavior,
        String(options.exitCode ?? 0),
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      onStdout(value: string) {
        if (value.includes("fixture-ready") && options.signal !== undefined) {
          controller.abort(options.signal);
        }
      },
      shutdownTimeoutMs: 100,
      timeoutMs: options.timeoutMs,
    });
    state = await statePromise;
    const result = await Promise.race([
      resultPromise,
      new Promise<never>((_resolve, reject) => {
        setTimeout(
          () => reject(new Error("Verification executor did not settle after fixture readiness")),
          7_500,
        ).unref();
      }),
    ]);
    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];

    expect(await processIsAlive(state.listenerPid)).toBe(false);
    expect(await processIsAlive(state.outerPid)).toBe(false);
    expect(await processGroupIsAlive(state.listenerProcessGroupId)).toBe(false);
    expect(await processGroupIsAlive(state.outerProcessGroupId)).toBe(false);
    await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
    expect(await pathExists(temporaryDirectory)).toBe(false);
    expect(result.cleanupDiagnostics).toEqual([]);
    expect(result.registryDiagnostics).toBeNull();
    return result;
  } finally {
    if (state !== undefined) {
      for (const processGroupId of new Set([
        state.listenerProcessGroupId,
        state.outerProcessGroupId,
      ])) {
        if (await processGroupIsAlive(processGroupId)) {
          signalGroup(processGroupId, "SIGKILL");
        }
      }
    }
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}

test.each([
  ["managed", "pause-before-commit", false],
  ["caller-sigint", "pause-before-commit", false],
  ["caller", "pause-before-commit-multiple", true],
] as const)(
  "closes a %s provisional descendant when its registrar is terminated before commit",
  async (signalMode, behavior, expectsExtraProcessGroup) => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-verifier-provisional-registrar-"),
    );
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    const childStatePath = join(fixtureRoot, "child-state.json");
    const controller = new AbortController();
    let retainedRegistry: string | undefined;
    let resultPromise: ReturnType<typeof executeVerificationCommand> | undefined;
    let settled = false;
    let state: OwnedProcessRegistrarState | undefined;
    try {
      const statePromise = waitForRegistrarState(statePath);
      resultPromise = executeVerificationCommand({
        abortSignal: controller.signal,
        arguments: [
          ownedProcessRegistrarFixturePath,
          statePath,
          childStatePath,
          temporaryDirectory,
          behavior,
          signalMode,
        ],
        command: process.execPath,
        cwd: resolve(import.meta.dirname, ".."),
        environment: process.env,
        shutdownTimeoutMs: 1_000,
      });
      state = await statePromise;
      const interruptedAt = Date.now();
      controller.abort(new DOMException(
        "Registrar readiness reached the verifier timeout boundary.",
        "TimeoutError",
      ));
      const result = await resultPromise;
      settled = true;
      retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
        result.registryDiagnostics ?? "",
      )?.[1];

      expect(Date.now() - interruptedAt).toBeLessThan(6_000);
      expect(await processIsAlive(state.registrarPid)).toBe(false);
      expect(await processIsAlive(state.childPid)).toBe(false);
      expect(await processGroupIsAlive(state.childProcessGroupId)).toBe(false);
      if (expectsExtraProcessGroup) {
        expect(state.extraProcessGroupId).toBeGreaterThan(0);
        expect(await processGroupIsAlive(state.extraProcessGroupId!)).toBe(false);
      }
      expect(result).toMatchObject({
        cleanupDiagnostics: [],
        exitCode: 124,
        registryDiagnostics: null,
        signal: "SIGTERM",
        timedOut: true,
      });
      await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      if (!settled && resultPromise !== undefined) {
        if (!controller.signal.aborted) controller.abort("SIGTERM");
        await Promise.race([
          resultPromise,
          new Promise<void>((resolveWait) => {
            setTimeout(resolveWait, 2_000).unref();
          }),
        ]).catch(() => undefined);
      }
      if (state !== undefined) {
        for (const processGroupId of new Set([
          state.childProcessGroupId,
          state.extraProcessGroupId,
          state.registrarPid,
        ].filter((processGroupId): processGroupId is number => (
          processGroupId !== undefined
        )))) {
          if (await processGroupIsAlive(processGroupId)) {
            signalGroup(processGroupId, "SIGKILL");
          }
        }
      }
      if (retainedRegistry !== undefined) {
        await rm(retainedRegistry, { force: true, recursive: true });
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  },
  10_000,
);

test("retains starting evidence when exact owner-token discovery is uncertain", async () => {
  const fixtureRoot = await mkdtemp(
    join(tmpdir(), "reserbase-verifier-owner-token-uncertain-"),
  );
  const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
  const statePath = join(fixtureRoot, "state.json");
  const childStatePath = join(fixtureRoot, "child-state.json");
  const scanDiagnostic = "injected owner-token scan uncertainty";
  const controller = new AbortController();
  let scanCount = 0;
  let retainedRegistry: string | undefined;
  let resultPromise: ReturnType<typeof executeVerificationCommand> | undefined;
  let settled = false;
  let state: OwnedProcessRegistrarState | undefined;
  try {
    const statePromise = waitForRegistrarState(statePath);
    resultPromise = executeVerificationCommand({
      abortSignal: controller.signal,
      arguments: [
        ownedProcessRegistrarFixturePath,
        statePath,
        childStatePath,
        temporaryDirectory,
        "pause-before-commit",
        "caller",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 50,
    }, {
      processIdentitiesWithOwnerToken() {
        scanCount += 1;
        return scanCount === 2
          ? { diagnostics: [scanDiagnostic], identities: [] }
          : { diagnostics: [], identities: [] };
      },
    });
    state = await statePromise;
    controller.abort(new DOMException(
      "Registrar readiness reached the verifier timeout boundary.",
      "TimeoutError",
    ));
    const result = await resultPromise;
    settled = true;
    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];

    expect(result.cleanupDiagnostics.join("\n")).toContain(scanDiagnostic);
    expect(scanCount).toBeGreaterThanOrEqual(3);
    expect(retainedRegistry).toBeDefined();
    expect(await processGroupIsAlive(state.childProcessGroupId)).toBe(false);
    await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
    expect(await pathExists(temporaryDirectory)).toBe(true);
    expect((await readdir(retainedRegistry!)).some(
      (name) => name.startsWith(".starting-"),
    )).toBe(true);
  } finally {
    if (!settled && resultPromise !== undefined) {
      if (!controller.signal.aborted) controller.abort("SIGTERM");
      await Promise.race([
        resultPromise,
        new Promise<void>((resolveWait) => {
          setTimeout(resolveWait, 2_000).unref();
        }),
      ]).catch(() => undefined);
    }
    if (state !== undefined) {
      for (const processGroupId of new Set([
        state.childProcessGroupId,
        state.extraProcessGroupId,
        state.registrarPid,
      ].filter((processGroupId): processGroupId is number => (
        processGroupId !== undefined
      )))) {
        if (await processGroupIsAlive(processGroupId)) {
          signalGroup(processGroupId, "SIGKILL");
        }
      }
    }
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}, 10_000);

test.each(["actual", "after-root-exit", "unregistered-orphan"] as const)(
  "drains a caller-mode subtree when the verifier root registry commit fails (%s)",
  async (scanMode) => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-verifier-initialization-subtree-"),
    );
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    const childStatePath = join(fixtureRoot, "child-state.json");
    const initializationError = new Error("injected verifier root registry failure");
    let registryDirectory: string | undefined;
    let retainedRegistry: string | undefined;
    let rootProcessGroupId = 0;
    let state: OwnedProcessRegistrarState | undefined;
    let absenceScans = 0;
    try {
      const statePromise = waitForRegistrarState(statePath);
      const startedAt = Date.now();
      const result = await executeVerificationCommand({
        arguments: [
          ownedProcessRegistrarFixturePath,
          statePath,
          childStatePath,
          temporaryDirectory,
          scanMode === "unregistered-orphan" ? "registered-multiple" : "registered",
          "caller",
        ],
        command: process.execPath,
        cwd: resolve(import.meta.dirname, ".."),
        environment: process.env,
        shutdownTimeoutMs: 50,
      }, {
        ...(scanMode !== "after-root-exit" ? {} : {
          processIdentitiesWithOwnerToken() {
            absenceScans += 1;
            let rootAlive = false;
            try {
              process.kill(-rootProcessGroupId, 0);
              rootAlive = true;
            } catch (error) {
              expect(error).toMatchObject({ code: "ESRCH" });
            }
            return {
              diagnostics: rootAlive
                ? ["Global discovery preceded recorded root shutdown"]
                : [],
              identities: [],
            };
          },
        }),
        async writeRegistryEntry(directory: string, entry: Readonly<{
          processGroupId: number;
        }>) {
          registryDirectory = directory;
          rootProcessGroupId = entry.processGroupId;
          state = await statePromise;
          throw initializationError;
        },
      });
      state ??= await statePromise;
      retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
        result.registryDiagnostics ?? "",
      )?.[1];

      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(result).toMatchObject({
        cleanupDiagnostics: [],
        exitCode: 1,
        registryDiagnostics: null,
        signal: null,
        timedOut: false,
      });
      expect(result.stderr).toContain(initializationError.message);
      if (scanMode === "after-root-exit") expect(absenceScans).toBeGreaterThan(0);
      if (scanMode === "unregistered-orphan") {
        expect(state.extraProcessGroupId).toBeDefined();
        expect(await processGroupIsAlive(state.extraProcessGroupId!)).toBe(false);
      }
      expect(await processGroupIsAlive(rootProcessGroupId)).toBe(false);
      expect(await processGroupIsAlive(state.childProcessGroupId)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
      expect(await pathExists(temporaryDirectory)).toBe(false);
      expect(await pathExists(registryDirectory!)).toBe(false);
    } finally {
      if (state !== undefined) {
        for (const processGroupId of new Set([
          state.childProcessGroupId,
          state.extraProcessGroupId,
          state.registrarPid,
        ].filter((processGroupId): processGroupId is number => (
          processGroupId !== undefined
        )))) {
          if (await processGroupIsAlive(processGroupId)) {
            signalGroup(processGroupId, "SIGKILL");
          }
        }
      }
      if (retainedRegistry !== undefined) {
        await rm(retainedRegistry, { force: true, recursive: true });
      }
      if (registryDirectory !== undefined) {
        await rm(registryDirectory, { force: true, recursive: true });
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  },
  10_000,
);

test("closes a nested detached listener after its direct parent exits", async () => {
  const result = await runNestedFixture({
    behavior: "exit",
    exitCode: 17,
  });
  expect(result).toMatchObject({
    exitCode: 17,
    signal: null,
    timedOut: false,
  });
}, 10_000);

test("closes registered descendants after a successful direct command", async () => {
  const result = await runNestedFixture({ behavior: "exit" });
  expect(result).toMatchObject({ exitCode: 0, signal: null, timedOut: false });
}, 10_000);

test.skipIf(process.platform === "win32")(
  "closes a group that exits during its owner-token query",
  async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-verifier-query-exit-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "temporary-"));
    let retainedRegistry: string | undefined;
    let processGroupId = 0;
    let witnessCount = 0;
    try {
      const result = await executeVerificationCommand({
        command: process.execPath,
        arguments: ["--eval", "setInterval(()=>{},1000)"],
        cwd: process.cwd(),
        environment: process.env,
        shutdownTimeoutMs: 100,
        timeoutMs: 200,
        temporaryPaths: [temporaryDirectory],
      }, {
        processGroupHasOwnerToken(groupId: number) {
          processGroupId = groupId;
          witnessCount += 1;
          execFileSync(process.execPath, [
            resolve(import.meta.dirname,
              "fixtures/verification-exit-during-owner-query.cjs"),
            String(groupId),
          ]);
          return false;
        },
      });
      retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
        result.registryDiagnostics ?? "",
      )?.[1];
      expect(result).toMatchObject({
        exitCode: 124,
        timedOut: true,
        cleanupDiagnostics: [],
        registryDiagnostics: null,
      });
      expect(witnessCount).toBe(1);
      expect(await processGroupIsAlive(processGroupId)).toBe(false);
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      if (processGroupId > 0 && await processGroupIsAlive(processGroupId)) {
        signalGroup(processGroupId, "SIGKILL");
      }
      if (retainedRegistry !== undefined) {
        await rm(retainedRegistry, { recursive: true, force: true });
      }
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  },
);

test("closes an absent process group without waiting for a slow process table", async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-verifier-absent-"));
  const temporaryDirectory = await mkdtemp(join(fixtureRoot, "temporary-"));
  const binDirectory = join(fixtureRoot, "bin");
  const previousPath = process.env.PATH;
  let retainedRegistry: string | undefined;
  try {
    await mkdir(binDirectory);
    await writeFile(join(binDirectory, "ps"),
      `#!/bin/sh\n${await readFile(resolve(import.meta.dirname,
        "fixtures/verification-slow-process-table.sh"), "utf8")}`,
      { mode: 0o755 });
      execFileSync(join(binDirectory, "ps"), ["-p", String(process.pid), "-o", "pid="]);
    process.env.PATH = `${binDirectory}:${previousPath ?? ""}`;
    const result = await executeVerificationCommand({
      command: process.execPath,
      arguments: ["--eval", "setTimeout(() => process.exit(0), 100)"],
      cwd: process.cwd(),
      environment: process.env,
      shutdownTimeoutMs: 50,
      temporaryPaths: [temporaryDirectory],
    });
    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];
    expect(result).toMatchObject({
      exitCode: 0,
      cleanupDiagnostics: [],
      registryDiagnostics: null,
    });
    expect(await pathExists(temporaryDirectory)).toBe(false);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { recursive: true, force: true });
    }
    await rm(fixtureRoot, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(process.platform !== "darwin")(
  "closes a live Darwin group using scoped ownership evidence",
  async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-verifier-live-group-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "temporary-"));
    const binDirectory = join(fixtureRoot, "bin");
    const previousPath = process.env.PATH;
    const previousDelay = process.env.RESERBASE_TEST_PS_DELAY;
    let retainedRegistry: string | undefined;
    let processGroupId = 0;
    try {
      await mkdir(binDirectory);
      await writeFile(join(binDirectory, "ps"),
        `#!/bin/sh\n${await readFile(resolve(import.meta.dirname,
          "fixtures/verification-slow-process-table.sh"), "utf8")}`,
        { mode: 0o755 });
      execFileSync(join(binDirectory, "ps"), ["-p", String(process.pid), "-o", "pid="]);
      process.env.PATH = `${binDirectory}:${previousPath ?? ""}`;
      process.env.RESERBASE_TEST_PS_DELAY = "scoped-witness";
      const result = await executeVerificationCommand({
        command: process.execPath,
        arguments: ["--eval", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
        cwd: process.cwd(),
        environment: process.env,
        shutdownTimeoutMs: 50,
        timeoutMs: 200,
        temporaryPaths: [temporaryDirectory],
      }, {
        async writeRegistryEntry(directory: string, entry: { id: string; processGroupId: number }) {
          processGroupId = entry.processGroupId;
          await writeFile(join(directory, `${entry.id}.json`), JSON.stringify(entry));
        },
      });
      retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
        result.registryDiagnostics ?? "",
      )?.[1];
      expect(result).toMatchObject({
        exitCode: 124,
        signal: "SIGTERM",
        timedOut: true,
        cleanupDiagnostics: [],
        registryDiagnostics: null,
      });
      expect(await processGroupIsAlive(processGroupId)).toBe(false);
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousDelay === undefined) delete process.env.RESERBASE_TEST_PS_DELAY;
      else process.env.RESERBASE_TEST_PS_DELAY = previousDelay;
      if (processGroupId > 0 && await processGroupIsAlive(processGroupId)) {
        signalGroup(processGroupId, "SIGKILL");
      }
      if (retainedRegistry !== undefined) {
        await rm(retainedRegistry, { recursive: true, force: true });
      }
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  },
  15_000,
);

test("uses the reserved emergency phase after primary cleanup returns a deadline diagnostic", async () => {
  let registryDirectory: string | undefined;
  try {
    const result = await executeVerificationCommand({
      arguments: ["--eval", "process.exit(0)"],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 50,
    }, {
      async writeRegistryEntry(directory: string, entry: Readonly<{
        id: string;
        ownerPath: readonly string[];
      }> & Readonly<Record<string, unknown>>) {
        registryDirectory = directory;
        await writeFile(join(directory, `${entry.id}.json`), JSON.stringify(entry));
        await writeFile(
          join(directory, ".starting-stuck"),
          JSON.stringify({ ownerPath: [...entry.ownerPath, "stuck"] }),
        );
      },
    });
    const diagnostics = result.cleanupDiagnostics.join("\n");
    const retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];
    const before = await registrySnapshot(registryDirectory!);
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));

    expect(diagnostics).toMatch(/\.starting-stuck.+shape is invalid/isu);
    expect(diagnostics).toMatch(/registry did not drain.+closing deadline/isu);
    expect(diagnostics).toMatch(/emergency.+did not quiesce.+total cleanup deadline/isu);
    expect(diagnostics).toMatch(/unchanged.+reserved emergency stall window/iu);
    expect(retainedRegistry).toBe(registryDirectory);
    expect(await registrySnapshot(registryDirectory!)).toEqual(before);
  } finally {
    if (registryDirectory !== undefined) {
      await rm(registryDirectory, { force: true, recursive: true });
    }
  }
}, 5_000);

test.each(["timer", "elapsed-clock"] as const)("drains a delayed valid reservation alongside terminal malformed evidence (%s)", async (deadlineObservation) => {
  const fixtureRoot = await mkdtemp(
    join(tmpdir(), "reserbase-verifier-primary-deadline-late-"),
  );
  const lateTemporaryDirectory = await mkdtemp(join(fixtureRoot, "late-owned-"));
  const lateStatePath = join(fixtureRoot, "late-state.json");
  const lateTermPath = join(fixtureRoot, "late-term.txt");
  const lateEntryId = "primary-deadline-late-descendant";
  let registryDirectory: string | undefined;
  let lateProcessGroupId = 0;
  let lateEntry: Readonly<Record<string, unknown>> | undefined;
  let rootEntry: Readonly<{
    id: string;
    ownerPath: readonly string[];
    ownerToken: string;
    treeRootId: string;
  }> & Readonly<Record<string, unknown>> | undefined;
  let primaryPhaseClosed = false;
  const realNow = Date.now;
  let restoreClock: (() => void) | undefined;
  let emergencyReservationScanCount = 0;
  const lateReservationCommitScan = 3;

  const commitLateDescendant = () => {
    if (registryDirectory === undefined || lateEntry === undefined) {
      throw new Error("Late verifier entry was not prepared");
    }
    const pendingPath = join(
      registryDirectory,
      `.${lateEntryId}.pending.tmp`,
    );
    writeFileSync(pendingPath, JSON.stringify(lateEntry), { flag: "wx" });
    renameSync(pendingPath, join(registryDirectory, `${lateEntryId}.json`));
    unlinkSync(join(registryDirectory, `.starting-${lateEntryId}`));
  };

  try {
    const result = await executeVerificationCommand({
      arguments: ["--eval", "process.exit(0)"],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 300,
    }, {
      afterClosingMarker(signal?: AbortSignal) {
        const markPrimaryPhaseClosed = () => {
          primaryPhaseClosed = true;
        };
        signal?.addEventListener("abort", markPrimaryPhaseClosed, { once: true });
        if (signal?.aborted === true) markPrimaryPhaseClosed();
        if (deadlineObservation === "elapsed-clock") {
          // Expire the 600 ms primary phase before its timer callback can run.
          const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 600);
          restoreClock = () => clock.mockRestore();
        }
      },
      processIdentitiesWithOwnerToken() {
        if (primaryPhaseClosed) {
          emergencyReservationScanCount += 1;
          if (emergencyReservationScanCount === lateReservationCommitScan) {
            commitLateDescendant();
          }
        }
        return { diagnostics: [], identities: [] };
      },
      async writeRegistryEntry(directory: string, entry: Readonly<{
        id: string;
        ownerPath: readonly string[];
        ownerToken: string;
        treeRootId: string;
      }> & Readonly<Record<string, unknown>>) {
        registryDirectory = directory;
        rootEntry = entry;
        const lateChild = spawn(process.execPath, [
          "--eval",
          [
            "const fs=require('node:fs')",
            "process.on('SIGTERM',()=>fs.appendFileSync(process.argv[2],'term\\n'))",
            "fs.writeFileSync(process.argv[1],JSON.stringify({pid:process.pid}))",
            "setInterval(()=>{},1000)",
          ].join(";"),
          lateStatePath,
          lateTermPath,
        ], {
          cwd: resolve(import.meta.dirname, ".."),
          detached: process.platform !== "win32",
          env: {
            ...process.env,
            [VERIFICATION_PROCESS_TOKEN_ENV]: entry.ownerToken,
          },
          stdio: "ignore",
        });
        if (lateChild.pid === undefined) {
          throw new Error("Late verifier descendant did not start");
        }
        lateProcessGroupId = lateChild.pid;
        const stateDeadline = Date.now() + 5_000;
        while (!await pathExists(lateStatePath) && Date.now() < stateDeadline) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        }
        const state = JSON.parse(await readFile(lateStatePath, "utf8")) as {
          readonly pid: number;
        };
        const { stdout: lateStdout } = await executeFile(
          "ps",
          ["-o", "pgid=", "-o", "lstart=", "-p", String(state.pid)],
          { encoding: "utf8" },
        );
        const lateIdentity = /^(\d+)\s+(.+)$/u.exec(lateStdout.trim());
        if (lateIdentity?.[1] === undefined || lateIdentity[2] === undefined) {
          throw new Error("Late verifier identity was not inspectable");
        }
        lateProcessGroupId = Number(lateIdentity[1]);
        lateEntry = Object.freeze({
          ...entry,
          command: "late verifier descendant",
          id: lateEntryId,
          listeners: [],
          ownerPath: [...entry.ownerPath, lateEntryId],
          parentId: entry.id,
          pid: state.pid,
          processGroupId: lateProcessGroupId,
          processStartIdentity: lateIdentity[2].trim(),
          registeredAt: Date.now() + 1,
          temporaryPaths: [lateTemporaryDirectory],
        });
        const { stdout } = await executeFile(
          "ps",
          ["-o", "pgid=", "-o", "lstart=", "-p", String(process.pid)],
          { encoding: "utf8" },
        );
        const registrarIdentity = /^(\d+)\s+(.+)$/u.exec(stdout.trim());
        if (registrarIdentity?.[2] === undefined) {
          throw new Error("Late verifier registrar identity was not inspectable");
        }
        const lateReservation = Object.freeze({
          command: "late verifier descendant",
          cwd: resolve(import.meta.dirname, ".."),
          id: lateEntryId,
          listeners: [],
          ownerPath: [...entry.ownerPath, lateEntryId],
          ownerToken: entry.ownerToken,
          parentId: entry.id,
          registeredAt: Date.now() + 1,
          registrarPid: process.pid,
          registrarProcessStartIdentity: registrarIdentity[2].trim(),
          temporaryPaths: [lateTemporaryDirectory],
          treeRootId: entry.treeRootId,
        });
        await writeFile(join(directory, `${entry.id}.json`), JSON.stringify(entry));
        await writeFile(
          join(directory, `.starting-${lateEntryId}`),
          JSON.stringify(lateReservation),
        );
        await writeFile(
          join(directory, ".starting-stuck"),
          JSON.stringify({ ownerPath: [...entry.ownerPath, "stuck"] }),
        );
      },
    });
    const diagnostics = result.cleanupDiagnostics.join("\n");
    const retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];

    expect(diagnostics).toMatch(/registry did not drain.+closing deadline/isu);
    expect(emergencyReservationScanCount).toBeGreaterThanOrEqual(
      lateReservationCommitScan,
    );
    expect(await processGroupIsAlive(lateProcessGroupId)).toBe(false);
    expect(await pathExists(lateTemporaryDirectory)).toBe(false);
    expect((await readFile(lateTermPath, "utf8")).trim().split("\n")).toHaveLength(1);
    expect(diagnostics).toMatch(/unchanged.+reserved emergency stall window/iu);
    expect(retainedRegistry).toBe(registryDirectory);
    expect(await readdir(registryDirectory!)).toContain(`${lateEntryId}.json`);
    expect(await readdir(registryDirectory!)).not.toContain(
      `.starting-${lateEntryId}`,
    );
  } finally {
    restoreClock?.();
    if (lateProcessGroupId > 0 && await processGroupIsAlive(lateProcessGroupId)) {
      signalGroup(lateProcessGroupId, "SIGKILL");
    }
    if (registryDirectory !== undefined) {
      await rm(registryDirectory, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}, 10_000);

test("emergency cleanup re-reads and drains every registered descendant", async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-verifier-emergency-"));
  const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
  const statePath = join(fixtureRoot, "state.json");
  let retainedRegistry: string | undefined;
  let state: FixtureState | undefined;

  try {
    const controller = new AbortController();
    const statePromise = waitForState(statePath);
    const resultPromise = executeVerificationCommand({
      abortSignal: controller.signal,
      arguments: [
        fixturePath,
        statePath,
        temporaryDirectory,
        "wait",
        "0",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      onStdout(value: string) {
        if (value.includes("fixture-ready")) controller.abort("SIGTERM");
      },
      shutdownTimeoutMs: 100,
    }, {
      afterClosingMarker() {
        throw new Error("injected primary cleanup failure");
      },
    });
    state = await statePromise;
    const result = await resultPromise;
    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];

    expect(result.cleanupDiagnostics.join("\n")).toContain(
      "injected primary cleanup failure",
    );
    expect(retainedRegistry).toBeDefined();
    expect((await readdir(retainedRegistry!)).filter(
      (name) => name.endsWith(".json"),
    )).toHaveLength(2);
    expect(await processIsAlive(state!.outerPid)).toBe(false);
    expect(await processIsAlive(state!.listenerPid)).toBe(false);
    expect(await processGroupIsAlive(state!.outerProcessGroupId)).toBe(false);
    expect(await processGroupIsAlive(state!.listenerProcessGroupId)).toBe(false);
    await expect(fetch(`http://127.0.0.1:${state!.port}`)).rejects.toThrow();
  } finally {
    if (state !== undefined) {
      for (const processGroupId of new Set([
        state.listenerProcessGroupId,
        state.outerProcessGroupId,
      ])) {
        if (await processGroupIsAlive(processGroupId)) {
          signalGroup(processGroupId, "SIGKILL");
        }
      }
    }
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}, 10_000);

test.each([
  { description: "owned root", refuseRoot: false },
  { description: "refused root", refuseRoot: true },
])(
  "emergency cleanup drains a descendant committed after its first registry scan with $description",
  async ({ refuseRoot }) => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-verifier-late-emergency-"));
    const lateTemporaryDirectory = await mkdtemp(join(fixtureRoot, "late-owned-"));
    const rootReadyPath = join(fixtureRoot, "root-ready.txt");
    const rootTermPath = join(fixtureRoot, "root-term.txt");
    const lateStatePath = join(fixtureRoot, "late-state.json");
    const lateEntryId = "late-emergency-descendant";
    let registryDirectory: string | undefined;
    let rootEntry: Readonly<Record<string, unknown>> | undefined;
    let rootProcessGroupId = 0;
    let lateProcessGroupId = 0;
    let latePort = 0;
    let lateCommittedAt = 0;
    let lateCommitScheduled = false;
    let resolveLateCommit!: () => void;
    let rejectLateCommit!: (error: unknown) => void;
    const lateCommit = new Promise<void>((resolveCommit, rejectCommit) => {
      resolveLateCommit = resolveCommit;
      rejectLateCommit = rejectCommit;
    });

    const commitLateDescendant = async () => {
      if (registryDirectory === undefined || rootEntry === undefined) {
        throw new Error("Root registry entry was not captured");
      }
      const lateChild = spawn(process.execPath, [
        "--eval",
        [
          "const fs=require('node:fs')",
          "const http=require('node:http')",
          "process.on('SIGTERM',()=>{})",
          "const server=http.createServer((_request,response)=>response.end('late'))",
          "server.listen(0,'127.0.0.1',()=>fs.writeFileSync(process.argv[1],JSON.stringify({pid:process.pid,port:server.address().port})))",
          "setInterval(()=>{},1000)",
        ].join(";"),
        lateStatePath,
      ], {
        cwd: resolve(import.meta.dirname, ".."),
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          [VERIFICATION_PROCESS_TOKEN_ENV]: String(rootEntry.ownerToken),
        },
        stdio: "ignore",
      });
      if (lateChild.pid === undefined) throw new Error("Late descendant did not start");
      lateProcessGroupId = lateChild.pid;
      const stateDeadline = Date.now() + 5_000;
      while (!await pathExists(lateStatePath) && Date.now() < stateDeadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      const lateState = JSON.parse(await readFile(lateStatePath, "utf8")) as {
        readonly pid: number;
        readonly port: number;
      };
      latePort = lateState.port;
      const { stdout } = await executeFile(
        "ps",
        ["-o", "pgid=", "-o", "lstart=", "-p", String(lateState.pid)],
        { encoding: "utf8" },
      );
      const identity = /^(\d+)\s+(.+)$/u.exec(stdout.trim());
      if (identity?.[1] === undefined || identity[2] === undefined) {
        throw new Error("Late descendant identity was not inspectable");
      }
      lateProcessGroupId = Number(identity[1]);
      const lateEntry = {
        command: "late emergency descendant",
        cwd: resolve(import.meta.dirname, ".."),
        id: lateEntryId,
        listeners: [`http://127.0.0.1:${latePort}`],
        ownerPath: [...rootEntry.ownerPath as readonly string[], lateEntryId],
        ownerToken: rootEntry.ownerToken,
        parentId: rootEntry.id,
        pid: lateState.pid,
        processGroupId: lateProcessGroupId,
        processStartIdentity: identity[2].trim(),
        registeredAt: Date.now(),
        temporaryPaths: [lateTemporaryDirectory],
        treeRootId: rootEntry.treeRootId,
      };
      const pendingPath = join(registryDirectory, `.${lateEntryId}.pending.tmp`);
      await writeFile(pendingPath, JSON.stringify(lateEntry), { flag: "wx" });
      await rename(pendingPath, join(registryDirectory, `${lateEntryId}.json`));
      await unlink(join(registryDirectory, `.starting-${lateEntryId}`));
      lateCommittedAt = Date.now();
    };

    try {
      const startedAt = Date.now();
      const result = await executeVerificationCommand({
        arguments: [
          "--eval",
          [
            "const fs=require('node:fs')",
            "process.on('SIGTERM',()=>fs.writeFileSync(process.argv[2],'term'))",
            "fs.writeFileSync(process.argv[1],'ready')",
            "setInterval(()=>{},1000)",
          ].join(";"),
          rootReadyPath,
          rootTermPath,
        ],
        command: process.execPath,
        cwd: resolve(import.meta.dirname, ".."),
        environment: process.env,
        shutdownTimeoutMs: 50,
        timeoutMs: 50,
      }, {
        afterClosingMarker() {
          throw new Error("injected primary cleanup failure");
        },
        processGroupHasOwnerToken(processGroupId: number) {
          if (!lateCommitScheduled) {
            lateCommitScheduled = true;
            setTimeout(() => {
              void commitLateDescendant().then(resolveLateCommit, rejectLateCommit);
            }, 40).unref();
          }
          return !refuseRoot || processGroupId === lateProcessGroupId;
        },
        async writeRegistryEntry(directory: string, entry: Readonly<{
          id: string;
          ownerPath: readonly string[];
          processGroupId: number;
        }> & Readonly<Record<string, unknown>>) {
          registryDirectory = directory;
          rootEntry = entry;
          rootProcessGroupId = entry.processGroupId;
          const readinessDeadline = Date.now() + 5_000;
          while (!await pathExists(rootReadyPath) && Date.now() < readinessDeadline) {
            await new Promise((resolveWait) => setTimeout(resolveWait, 10));
          }
          await writeFile(join(directory, `${entry.id}.json`), JSON.stringify(entry));
          await writeFile(join(directory, `.starting-${lateEntryId}`), JSON.stringify({
            ownerPath: [...entry.ownerPath, lateEntryId],
          }));
        },
      });
      const returnedAt = Date.now();
      await lateCommit;
      const retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
        result.registryDiagnostics ?? "",
      )?.[1];
      const before = await registrySnapshot(retainedRegistry!);
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));

      expect(result.cleanupDiagnostics.join("\n")).toContain(
        "injected primary cleanup failure",
      );
      expect(returnedAt).toBeGreaterThanOrEqual(lateCommittedAt);
      expect(returnedAt - startedAt).toBeLessThan(1_500);
      expect(await processGroupIsAlive(rootProcessGroupId)).toBe(refuseRoot);
      expect(await pathExists(rootTermPath)).toBe(!refuseRoot);
      expect(await processGroupIsAlive(lateProcessGroupId)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${latePort}`)).rejects.toThrow();
      expect(await pathExists(lateTemporaryDirectory)).toBe(false);
      expect(retainedRegistry).toBe(registryDirectory);
      expect((await readdir(retainedRegistry!)).filter(
        (name) => name.endsWith(".json"),
      )).toHaveLength(2);
      expect(await registrySnapshot(retainedRegistry!)).toEqual(before);
      if (refuseRoot) {
        expect(result.cleanupDiagnostics.join("\n")).toMatch(
          /Refused SIGTERM.+owner token/isu,
        );
        expect(result.cleanupDiagnostics.join("\n")).toMatch(
          /did not quiesce.+deadline/isu,
        );
      }
    } finally {
      for (const processGroupId of new Set([
        lateProcessGroupId,
        rootProcessGroupId,
      ])) {
        if (processGroupId > 0 && await processGroupIsAlive(processGroupId)) {
          signalGroup(processGroupId, "SIGKILL");
        }
      }
      if (registryDirectory !== undefined) {
        await rm(registryDirectory, { force: true, recursive: true });
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  },
  10_000,
);

test("orders registered cleanup by dependency depth with deterministic ties", async () => {
  const module = await import("../scripts/verification-process.mjs");
  const root = {
    id: "root",
    parentId: null,
    registeredAt: 500,
  };
  const entries = [
    root,
    { id: "child", parentId: "root", registeredAt: 100 },
    { id: "grandchild", parentId: "child", registeredAt: 1 },
    { id: "sibling-b", parentId: "root", registeredAt: 700 },
    { id: "sibling-a", parentId: "root", registeredAt: 700 },
  ];

  expect(module.orderVerificationProcessEntriesForCleanup(root, entries).map(
    (entry: { readonly id: string }) => entry.id,
  )).toEqual([
    "grandchild",
    "sibling-a",
    "sibling-b",
    "child",
    "root",
  ]);
});

test("selects a late descendant after its parent registry entry is gone", async () => {
  const module = await import("../scripts/verification-process.mjs");
  const root = {
    id: "root",
    ownerPath: ["root"],
    parentId: null,
    registeredAt: 500,
  };
  const lateDescendant = {
    id: "late-descendant",
    ownerPath: ["root", "removed-parent", "late-descendant"],
    parentId: "removed-parent",
    registeredAt: 700,
  };

  expect(module.orderVerificationProcessEntriesForCleanup(
    root,
    [root, lateDescendant],
  ).map((entry: { readonly id: string }) => entry.id)).toEqual([
    "late-descendant",
    "root",
  ]);
});

test("closes a same-group descendant after its direct leader exits", async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-verifier-same-group-"));
  const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
  const statePath = join(fixtureRoot, "state.json");
  let state: FixtureState | undefined;
  try {
    const result = await executeVerificationCommand({
      arguments: [sameGroupFixturePath, statePath, temporaryDirectory],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 100,
    });
    state = await waitForState(statePath);
    expect(result.exitCode).toBe(0);
    expect(result.cleanupDiagnostics).toEqual([]);
    expect(await processIsAlive(state.listenerPid)).toBe(false);
    expect(await processGroupIsAlive(state.listenerProcessGroupId)).toBe(false);
    await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
  } finally {
    if (state !== undefined && await processGroupIsAlive(
      state.listenerProcessGroupId,
    )) {
      signalGroup(state.listenerProcessGroupId, "SIGKILL");
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}, 10_000);

test("rejects a reused-looking verifier group without an owner-token witness", async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-verifier-stale-group-"));
  const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
  const statePath = join(fixtureRoot, "state.json");
  let retainedRegistry: string | undefined;
  let state: FixtureState | undefined;
  let witnessCount = 0;
  try {
    const statePromise = waitForState(statePath);
    const resultPromise = executeVerificationCommand({
      arguments: [sameGroupFixturePath, statePath, temporaryDirectory],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 50,
    }, {
      processGroupHasOwnerToken() {
        witnessCount += 1;
        return false;
      },
    });
    const [publishedState, result] = await Promise.all([
      statePromise,
      resultPromise,
    ]);
    state = publishedState;
    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];
    expect(result.exitCode).not.toBe(0);
    expect(result.cleanupDiagnostics.join("\n")).toMatch(/owner token/iu);
    expect(retainedRegistry).toBeDefined();
    expect((await readdir(retainedRegistry!)).some(
      (name) => name.endsWith(".json"),
    )).toBe(true);
    expect(await processIsAlive(state.listenerPid)).toBe(true);
    expect(await processGroupIsAlive(state.listenerProcessGroupId)).toBe(true);
    expect(witnessCount).toBe(1);
  } finally {
    if (state !== undefined && await processGroupIsAlive(
      state.listenerProcessGroupId,
    )) {
      signalGroup(state.listenerProcessGroupId, "SIGKILL");
    }
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}, 10_000);

test.each([
  ["ownerToken", "tampered-owner-token", /owner token/iu],
  ["processStartIdentity", "tampered-start-identity", /start identity/iu],
] as const)("does not signal a live verifier leader with a tampered %s", async (
  field,
  value,
  diagnostic,
) => {
  let entryId: string | undefined;
  let registryDirectory: string | undefined;
  let spawnedPid = 0;
  let spawnedProcessGroupId = 0;
  try {
    const result = await executeVerificationCommand({
      arguments: [
        "--eval",
        "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 50,
      timeoutMs: 50,
    }, {
      async writeRegistryEntry(directory: string, entry: Readonly<{
        id: string;
        pid: number;
        processGroupId: number;
      }> & Readonly<Record<string, unknown>>) {
        entryId = entry.id;
        registryDirectory = directory;
        spawnedPid = entry.pid;
        spawnedProcessGroupId = entry.processGroupId;
        await writeFile(
          join(directory, `${entry.id}.json`),
          JSON.stringify({ ...entry, [field]: value }),
        );
      },
    });

    expect(result.cleanupDiagnostics.join("\n")).toMatch(diagnostic);
    expect(await processIsAlive(spawnedPid)).toBe(true);
    expect(await processGroupIsAlive(spawnedProcessGroupId)).toBe(true);
    expect(result.registryDiagnostics).toContain(registryDirectory);
    expect(await readdir(registryDirectory!)).toContain(`${entryId!}.json`);
  } finally {
    if (
      spawnedProcessGroupId > 0
      && await processGroupIsAlive(spawnedProcessGroupId)
    ) {
      signalGroup(spawnedProcessGroupId, "SIGKILL");
    }
    if (registryDirectory !== undefined) {
      await rm(registryDirectory, { force: true, recursive: true });
    }
  }
}, 10_000);

test("fails a successful command when listener cleanup cannot be proved", async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-verifier-listener-"));
  const server = createServer((_socket) => undefined);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new TypeError("Listener reservation failed");
  }
  let retainedRegistry: string | undefined;
  try {
    const result = await executeVerificationCommand({
      arguments: ["--eval", "process.exit(0)"],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      listenerPaths: [`http://127.0.0.1:${address.port}`],
      shutdownTimeoutMs: 50,
      temporaryPaths: [fixtureRoot],
    });
    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];
    expect(result.exitCode).not.toBe(0);
    expect(result.cleanupDiagnostics.join("\n")).toMatch(/listener|occupied|refus/iu);
    expect(retainedRegistry).toBeDefined();
    expect((await readdir(retainedRegistry!)).some(
      (name) => name.endsWith(".json"),
    )).toBe(true);
    expect(await pathExists(fixtureRoot)).toBe(true);
  } finally {
    await new Promise<void>((resolveClose, rejectClose) => server.close(
      (error) => error === undefined ? resolveClose() : rejectClose(error),
    ));
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
});

test("rejects non-loopback verification listener descriptors", async () => {
  await expect(executeVerificationCommand({
    arguments: ["--eval", "setInterval(()=>{},1000)"],
    command: process.execPath,
    cwd: resolve(import.meta.dirname, ".."),
    environment: process.env,
    listenerPaths: ["http://0.0.0.0:43118"],
  })).rejects.toThrow(/explicit loopback/iu);
});

test("retains malformed standalone registry entries and fails the command", async () => {
  const fixtureSource = String.raw`
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const registry = process.env.RESERBASE_VERIFICATION_PROCESS_REGISTRY;
writeFileSync(join(registry, "malformed.json"), "not-json");
setTimeout(() => process.exit(0), 50);
`;
  let retainedRegistry: string | undefined;

  try {
    const result = await executeVerificationCommand({
      arguments: ["--eval", fixtureSource],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 100,
    });
    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];

    expect(result.exitCode).not.toBe(0);
    expect(result.cleanupDiagnostics.join("\n")).toMatch(/malformed\.json/iu);
    expect(retainedRegistry).toBeDefined();
    await expect(readFile(
      join(retainedRegistry!, "malformed.json"),
      "utf8",
    )).resolves.toBe("not-json");
  } finally {
    if (retainedRegistry !== undefined) {
      await rm(retainedRegistry, { force: true, recursive: true });
    }
  }
});

test.each(["SIGINT", "SIGTERM"] as const)(
  "preserves %s while closing nested registered groups",
  async (signal) => {
    const result = await runNestedFixture({ behavior: "wait", signal });
    expect(result).toMatchObject({
      exitCode: signal === "SIGINT" ? 130 : 143,
      signal,
      timedOut: false,
    });
  },
  10_000,
);

test("preserves command timeout metadata while closing nested registered groups", async () => {
  const result = await runNestedFixture({
    behavior: "wait",
    timeoutMs: 500,
  });
  expect(result).toMatchObject({
    exitCode: 124,
    signal: "SIGTERM",
    timedOut: true,
  });
}, 10_000);

test("bounds executor exit when registry cleanup fails before signalling", async () => {
  let entryId: string | undefined;
  let registryDirectory: string | undefined;
  let retainedRegistry: string | undefined;
  let spawnedPid = 0;
  let spawnedProcessGroupId = 0;
  const startedAt = Date.now();
  try {
    const result = await executeVerificationCommand({
      arguments: [
        "--eval",
        "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 50,
      timeoutMs: 50,
    }, {
      async afterClosingMarker() {
        throw new Error("injected cleanup failure");
      },
      async writeRegistryEntry(directory: string, entry: Readonly<{
        readonly id: string;
        readonly pid: number;
        readonly processGroupId: number;
      }> & Readonly<Record<string, unknown>>) {
        entryId = entry.id;
        registryDirectory = directory;
        spawnedPid = entry.pid;
        spawnedProcessGroupId = entry.processGroupId;
        await writeFile(
          join(directory, `${entry.id}.json`),
          JSON.stringify(entry),
        );
      },
    });

    retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];
    expect(result.exitCode).not.toBe(0);
    expect(result.cleanupDiagnostics.join("\n")).toContain(
      "injected cleanup failure",
    );
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(await processIsAlive(spawnedPid)).toBe(false);
    expect(await processGroupIsAlive(spawnedProcessGroupId)).toBe(false);
    expect(retainedRegistry).toBe(registryDirectory);
    expect(await readdir(retainedRegistry!)).toContain(`${entryId!}.json`);
  } finally {
    if (
      spawnedProcessGroupId > 0
      && await processGroupIsAlive(spawnedProcessGroupId)
    ) {
      signalGroup(spawnedProcessGroupId, "SIGKILL");
    }
    const cleanupRegistry = retainedRegistry ?? registryDirectory;
    if (cleanupRegistry !== undefined) {
      await rm(cleanupRegistry, { force: true, recursive: true });
    }
  }
}, 5_000);

test("quiesces an aborted cleanup hook before returning retained evidence", async () => {
  let hookStopped = false;
  let registryDirectory: string | undefined;
  let spawnedProcessGroupId = 0;
  try {
    const result = await executeVerificationCommand({
      arguments: [
        "--eval",
        "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 50,
      timeoutMs: 50,
    }, {
      afterClosingMarker(signal?: AbortSignal) {
        return new Promise<void>((resolveHook, rejectHook) => {
          const lateMutation = setTimeout(() => {
            if (registryDirectory === undefined) {
              rejectHook(new Error("Registry path was not captured"));
              return;
            }
            void writeFile(join(registryDirectory, "late-mutation.json"), "late")
              .then(() => rejectHook(new Error("late cleanup mutation")), rejectHook);
          }, 2_250);
          signal?.addEventListener("abort", () => {
            clearTimeout(lateMutation);
            hookStopped = true;
            resolveHook();
          }, { once: true });
        });
      },
      async writeRegistryEntry(directory: string, entry: Readonly<{
        id: string;
        processGroupId: number;
      }> & Readonly<Record<string, unknown>>) {
        registryDirectory = directory;
        spawnedProcessGroupId = entry.processGroupId;
        await writeFile(
          join(directory, `${entry.id}.json`),
          JSON.stringify(entry),
        );
      },
    });
    const before = await registrySnapshot(registryDirectory!);
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));

    expect(hookStopped).toBe(true);
    expect(result.cleanupDiagnostics.join("\n")).toMatch(/deadline/iu);
    expect(await registrySnapshot(registryDirectory!)).toEqual(before);
  } finally {
    if (
      spawnedProcessGroupId > 0
      && await processGroupIsAlive(spawnedProcessGroupId)
    ) {
      signalGroup(spawnedProcessGroupId, "SIGKILL");
    }
    if (registryDirectory !== undefined) {
      await rm(registryDirectory, { force: true, recursive: true });
    }
  }
}, 8_000);

test("shares one total deadline between primary and emergency cleanup", async () => {
  const server = createServer(() => undefined);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new TypeError("Listener reservation failed");
  }
  let registryDirectory: string | undefined;
  let spawnedProcessGroupId = 0;
  try {
    const startedAt = Date.now();
    const result = await executeVerificationCommand({
      arguments: [
        "--eval",
        "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      listenerPaths: [`http://127.0.0.1:${address.port}`],
      shutdownTimeoutMs: 50,
      timeoutMs: 50,
    }, {
      afterClosingMarker(signal?: AbortSignal) {
        return new Promise<void>((resolveHook) => {
          signal?.addEventListener("abort", () => resolveHook(), { once: true });
          if (signal?.aborted === true) resolveHook();
        });
      },
      async writeRegistryEntry(directory: string, entry: Readonly<{
        id: string;
        processGroupId: number;
      }> & Readonly<Record<string, unknown>>) {
        registryDirectory = directory;
        spawnedProcessGroupId = entry.processGroupId;
        await writeFile(join(directory, `${entry.id}.json`), JSON.stringify(entry));
      },
    });
    const elapsed = Date.now() - startedAt;

    expect(elapsed).toBeLessThan(1_500);
    expect(result.cleanupDiagnostics.join("\n")).toMatch(/deadline/iu);
    expect(result.cleanupDiagnostics.join("\n")).toMatch(/listener|occupied|refus/iu);
    expect(result.registryDiagnostics).toContain(registryDirectory);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    if (
      spawnedProcessGroupId > 0
      && await processGroupIsAlive(spawnedProcessGroupId)
    ) {
      signalGroup(spawnedProcessGroupId, "SIGKILL");
    }
    if (registryDirectory !== undefined) {
      await rm(registryDirectory, { force: true, recursive: true });
    }
  }
}, 5_000);

test("shares one cleanup deadline across occupied registered listeners", async () => {
  const servers = Array.from({ length: 6 }, () => createServer(() => undefined));
  const listenerPaths: string[] = [];
  let registryDirectory: string | undefined;
  try {
    for (const server of servers) {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(0, "127.0.0.1", resolveListen);
      });
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new TypeError("Listener reservation failed");
      }
      listenerPaths.push(`http://127.0.0.1:${address.port}`);
    }
    const startedAt = Date.now();
    const result = await executeVerificationCommand({
      arguments: ["--eval", "process.exit(0)"],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 50,
    }, {
      async writeRegistryEntry(directory: string, entry: Readonly<{
        id: string;
        ownerPath: readonly string[];
      }> & Readonly<Record<string, unknown>>) {
        registryDirectory = directory;
        await writeFile(
          join(directory, `${entry.id}.json`),
          JSON.stringify(entry),
        );
        await Promise.all(listenerPaths.map(async (listener, index) => {
          const id = `occupied-listener-${index}`;
          await writeFile(join(directory, `${id}.json`), JSON.stringify({
            ...entry,
            id,
            listeners: [listener],
            ownerPath: [...entry.ownerPath, id],
            parentId: entry.id,
            registeredAt: Number(entry.registeredAt) + index + 1,
          }));
        }));
      },
    });
    const elapsed = Date.now() - startedAt;
    const retainedRegistry = /Registry retained at ([^\n]+)\./u.exec(
      result.registryDiagnostics ?? "",
    )?.[1];
    const before = await registrySnapshot(retainedRegistry!);
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));

    expect(elapsed).toBeLessThan(1_500);
    expect(result.cleanupDiagnostics.join("\n")).toMatch(/listener/iu);
    expect(retainedRegistry).toBe(registryDirectory);
    expect(await registrySnapshot(retainedRegistry!)).toEqual(before);
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    })));
    if (registryDirectory !== undefined) {
      await rm(registryDirectory, { force: true, recursive: true });
    }
  }
}, 5_000);

test("revalidates the verifier owner witness before KILL escalation", async () => {
  const fixtureRoot = await mkdtemp(
    join(tmpdir(), "reserbase-verifier-signal-witness-"),
  );
  const readyMarkerPath = join(fixtureRoot, "ready.txt");
  const termMarkerPath = join(fixtureRoot, "term.txt");
  let entryId: string | undefined;
  let registryDirectory: string | undefined;
  let spawnedProcessGroupId = 0;
  let witnessCount = 0;
  try {
    const result = await executeVerificationCommand({
      arguments: [
        "--eval",
        [
          "const fs=require('node:fs')",
          "process.on('SIGTERM',()=>fs.writeFileSync(process.argv[1],'term'))",
          "fs.writeFileSync(process.argv[2],'ready')",
          "setInterval(()=>{},1000)",
        ].join(";"),
        termMarkerPath,
        readyMarkerPath,
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, ".."),
      environment: process.env,
      shutdownTimeoutMs: 100,
      timeoutMs: 50,
    }, {
      processGroupHasOwnerToken() {
        witnessCount += 1;
        return witnessCount === 1;
      },
      async afterClosingMarker() {
        throw new Error("injected cleanup failure");
      },
      async writeRegistryEntry(directory: string, entry: Readonly<{
        id: string;
        processGroupId: number;
      }> & Readonly<Record<string, unknown>>) {
        entryId = entry.id;
        registryDirectory = directory;
        spawnedProcessGroupId = entry.processGroupId;
        const readinessDeadline = Date.now() + 5_000;
        while (
          !await pathExists(readyMarkerPath)
          && Date.now() < readinessDeadline
        ) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        }
        expect(await pathExists(readyMarkerPath)).toBe(true);
        await writeFile(
          join(directory, `${entry.id}.json`),
          JSON.stringify(entry),
        );
      },
    });

    expect(witnessCount).toBe(2);
    expect(await readFile(termMarkerPath, "utf8")).toBe("term");
    expect(result.cleanupDiagnostics.join("\n")).toMatch(
      /Refused SIGKILL.+owner token/isu,
    );
    expect(await processGroupIsAlive(spawnedProcessGroupId)).toBe(true);
    expect(result.registryDiagnostics).toContain(registryDirectory);
    expect(await readdir(registryDirectory!)).toContain(`${entryId!}.json`);
  } finally {
    if (
      spawnedProcessGroupId > 0
      && await processGroupIsAlive(spawnedProcessGroupId)
    ) {
      signalGroup(spawnedProcessGroupId, "SIGKILL");
    }
    if (registryDirectory !== undefined) {
      await rm(registryDirectory, { force: true, recursive: true });
    }
    await rm(fixtureRoot, { force: true, recursive: true });
  }
}, 5_000);

test("bounds command output tails", async () => {
  const result = await executeVerificationCommand({
    arguments: ["--eval", `process.stdout.write("${"x".repeat(2_048)}")`],
    command: process.execPath,
    cwd: resolve(import.meta.dirname, ".."),
    environment: process.env,
    outputLimitBytes: 128,
    shutdownTimeoutMs: 100,
  });

  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("diagnostic output truncated");
  expect(result.stdout.length).toBeLessThan(256);
});

test.each([
  { exitCode: 130, signal: "SIGINT" as const },
  { exitCode: 143, signal: "SIGTERM" as const },
  { exitCode: 124, signal: undefined },
])(
  "closes a nested production host on verifier interruption $exitCode",
  async ({ exitCode, signal }) => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-production-interrupt-"));
    const statePath = join(fixtureRoot, "state.json");
    const controller = new AbortController();
    let resultPromise: ReturnType<typeof executeVerificationCommand> | undefined;
    let settled = false;
    let state: ProductionHostFixtureState | undefined;
    try {
      const statePromise = waitForState(statePath) as Promise<ProductionHostFixtureState>;
      resultPromise = executeVerificationCommand({
        abortSignal: controller.signal,
        arguments: [productionHostFixturePath, statePath, fixtureRoot, "wait"],
        command: process.execPath,
        cwd: resolve(import.meta.dirname, ".."),
        environment: process.env,
        onStdout(value: string) {
          if (signal !== undefined && value.includes("production-host-ready")) {
            controller.abort(signal);
          }
        },
        shutdownTimeoutMs: 100,
      });
      state = await statePromise;
      if (signal === undefined) {
        controller.abort(new DOMException(
          "Production host readiness reached the verifier timeout boundary.",
          "TimeoutError",
        ));
      }
      const result = await Promise.race([
        resultPromise,
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () => reject(new Error("Production verifier did not settle after fixture readiness")),
            7_500,
          ).unref();
        }),
      ]);
      settled = true;

      expect(result).toMatchObject({
        cleanupDiagnostics: [],
        exitCode,
        signal: signal ?? "SIGTERM",
        timedOut: signal === undefined,
      });
      expect(await processIsAlive(state.outerPid)).toBe(false);
      expect(await processIsAlive(state.listenerPid)).toBe(false);
      expect(await processGroupIsAlive(state.outerProcessGroupId)).toBe(false);
      expect(await processGroupIsAlive(state.listenerProcessGroupId)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
      expect(await pathExists(state.temporaryDirectory)).toBe(false);
      expect(await readdirWithoutOrdering(fixtureRoot)).toEqual(["state.json"]);
    } finally {
      if (!settled && resultPromise !== undefined) {
        if (!controller.signal.aborted) controller.abort("SIGTERM");
        await Promise.race([
          resultPromise,
          new Promise<void>((resolveWait) => {
            setTimeout(resolveWait, 2_000).unref();
          }),
        ]).catch(() => undefined);
      }
      if (state !== undefined) {
        for (const processGroupId of new Set([
          state.listenerProcessGroupId,
          state.outerProcessGroupId,
        ])) {
          if (await processGroupIsAlive(processGroupId)) {
            signalGroup(processGroupId, "SIGKILL");
          }
        }
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  },
  10_000,
);

async function readdirWithoutOrdering(path: string) {
  const { readdir } = await import("node:fs/promises");
  return (await readdir(path)).sort();
}
