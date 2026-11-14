import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
  OWNED_PROCESS_ANCESTRY_ENV,
  OWNED_PROCESS_PARENT_ENV,
  OWNED_PROCESS_REGISTRY_ENV,
  OWNED_PROCESS_TOKEN_ENV,
  OWNED_PROCESS_TREE_ROOT_ENV,
  type OwnedProcess,
  startOwnedProcess,
  withOwnedProcess,
} from "../src/index.js";

const nestedFixturePath = resolve(
  import.meta.dirname,
  "../../../tests/fixtures/verification-process-child.mjs",
);
const sameGroupFixturePath = resolve(
  import.meta.dirname,
  "../../../tests/fixtures/verification-same-group-child.mjs",
);
const ownedProcessRegistrarFixturePath = resolve(
  import.meta.dirname,
  "../../../tests/fixtures/verification-owned-process-registrar.mjs",
);
const preidentityMultipleFixturePath = resolve(
  import.meta.dirname,
  "../../../tests/fixtures/verification-preidentity-multiple.mjs",
);
const executeFile = promisify(execFile);
const ownershipEnvironmentNames = Object.freeze([
  OWNED_PROCESS_ANCESTRY_ENV,
  OWNED_PROCESS_PARENT_ENV,
  OWNED_PROCESS_REGISTRY_ENV,
  OWNED_PROCESS_TOKEN_ENV,
  OWNED_PROCESS_TREE_ROOT_ENV,
]);
const inheritedOwnershipEnvironment = new Map(
  ownershipEnvironmentNames.map((name) => [name, process.env[name]]),
);

beforeAll(async () => {
  await executeFile("pnpm", ["--filter", "@reserbase/testing", "build"], {
    cwd: resolve(import.meta.dirname, "../../.."),
  });
  for (const name of ownershipEnvironmentNames) delete process.env[name];
});

afterAll(() => {
  for (const name of ownershipEnvironmentNames) {
    const value = inheritedOwnershipEnvironment.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("isolates lifecycle fixtures from an enclosing verifier registry", () => {
  expect(Object.fromEntries(ownershipEnvironmentNames.map((name) => [
    name,
    process.env[name],
  ]))).toEqual(Object.fromEntries(ownershipEnvironmentNames.map((name) => [
    name,
    undefined,
  ])));
});

type FixtureState = Readonly<{
  listenerPid: number;
  listenerProcessGroupId: number;
  outerPid: number;
  outerProcessGroupId: number;
  port: number;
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

async function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "EPERM"
    ) {
      return true;
    }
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
      && error.code === "EPERM"
    ) {
      return true;
    }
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

type InterruptListener = ReturnType<typeof process.listeners>[number];

function listenerMultiplicity(
  listeners: readonly InterruptListener[],
  candidate: InterruptListener,
) {
  return listeners.filter((listener) => listener === candidate).length;
}

function listenersFitWithinBaseline(
  listeners: readonly InterruptListener[],
  baseline: readonly InterruptListener[],
) {
  return [...new Set(listeners)].every((listener) => (
    listenerMultiplicity(listeners, listener)
      <= listenerMultiplicity(baseline, listener)
  ));
}

function expectManagedInterruptHandlerActive(
  listenersBefore: readonly InterruptListener[],
) {
  const listeners = process.listeners("SIGINT");
  const newListeners = [...new Set(listeners.filter(
    (listener) => !listenersBefore.includes(listener),
  ))];
  expect(listeners.length).toBeGreaterThan(0);
  expect(newListeners.length).toBeLessThanOrEqual(1);
  for (const listener of new Set(listeners)) {
    expect(listenerMultiplicity(listeners, listener)).toBeLessThanOrEqual(
      Math.max(1, listenerMultiplicity(listenersBefore, listener)),
    );
  }
}

async function waitForInterruptHandlerSettlement(
  listenersBefore: readonly InterruptListener[],
) {
  const deadline = Date.now() + 2_000;
  while (
    !listenersFitWithinBaseline(process.listeners("SIGINT"), listenersBefore)
    && Date.now() < deadline
  ) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  expect(listenersFitWithinBaseline(
    process.listeners("SIGINT"),
    listenersBefore,
  )).toBe(true);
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
  throw new Error("The owned process fixture did not publish process state.");
}

async function waitForRegistrarState(path: string) {
  return waitForState(path) as unknown as Promise<OwnedProcessRegistrarState>;
}

describe("owned process lifecycle", () => {
  test("treats EPERM process liveness probes as alive", async () => {
    const originalKillDescriptor = Object.getOwnPropertyDescriptor(
      process,
      "kill",
    );
    if (originalKillDescriptor === undefined) {
      throw new Error("process.kill descriptor is unavailable");
    }
    Object.defineProperty(process, "kill", {
      configurable: true,
      value() {
        throw Object.assign(new Error("injected kill EPERM"), { code: "EPERM" });
      },
      writable: true,
    });

    try {
      await expect(processIsAlive(1)).resolves.toBe(true);
      await expect(processGroupIsAlive(1)).resolves.toBe(true);
    } finally {
      Object.defineProperty(process, "kill", originalKillDescriptor);
    }
  });

  test.each([
    "spawn failure",
    "ancestry failure",
  ] as const)("removes owner-created resources after %s before any child exists", async (
    failurePoint,
  ) => {
    const isolationRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-early-failure-"),
    );
    const temporaryDirectory = await mkdtemp(join(isolationRoot, "owned-"));
    const spawnMarkerPath = join(isolationRoot, "spawned.txt");
    const previousTmpdir = process.env.TMPDIR;
    const interruptListenerCountBefore = process.listenerCount("SIGINT");
    let compatibleOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    process.env.TMPDIR = `${isolationRoot}/`;

    try {
      const failure = await startOwnedProcess({
        args: failurePoint === "spawn failure"
          ? []
          : [
              "--eval",
              "require('node:fs').writeFileSync(process.argv[1],'spawned')",
              spawnMarkerPath,
            ],
        command: failurePoint === "spawn failure"
          ? "/definitely-not-a-reserbase-command"
          : process.execPath,
        cwd: process.cwd(),
        environment: failurePoint === "spawn failure"
          ? process.env
          : {
              ...process.env,
              [OWNED_PROCESS_ANCESTRY_ENV]: "not-json",
              [OWNED_PROCESS_PARENT_ENV]: "injected-parent",
            },
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
        temporaryPaths: [temporaryDirectory],
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect(await pathExists(temporaryDirectory)).toBe(false);
      expect(await pathExists(spawnMarkerPath)).toBe(false);
      expect(await readdir(isolationRoot)).toEqual([]);
      expect(process.listenerCount("SIGINT")).toBe(interruptListenerCountBefore);

      compatibleOwned = await startOwnedProcess({
        args: ["--eval", "setInterval(()=>{},1000)"],
        command: process.execPath,
        cwd: process.cwd(),
        processSignalHandling: "caller-sigint",
        shutdownTimeoutMs: 50,
      });
      await compatibleOwned.close();
      compatibleOwned = undefined;
      expect(await readdir(isolationRoot)).toEqual([]);
    } finally {
      if (compatibleOwned !== undefined) {
        await compatibleOwned.close().catch(() => undefined);
        if (await processGroupIsAlive(compatibleOwned.processGroupId)) {
          process.kill(
            process.platform === "win32"
              ? compatibleOwned.processGroupId
              : -compatibleOwned.processGroupId,
            "SIGKILL",
          );
        }
      }
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      await rm(isolationRoot, { force: true, recursive: true });
    }
  });

  test("preserves an inherited registry after a no-child spawn failure", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-inherited-early-failure-"),
    );
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const sentinelPath = join(registryDirectory, "sentinel.txt");
    const interruptListenerCountBefore = process.listenerCount("SIGINT");
    await writeFile(sentinelPath, "preserve");
    let compatibleOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;

    try {
      const failure = await startOwnedProcess({
        args: [],
        command: "/definitely-not-a-reserbase-command",
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
        temporaryPaths: [temporaryDirectory],
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect(await pathExists(registryDirectory)).toBe(true);
      expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
      expect(await pathExists(temporaryDirectory)).toBe(false);
      expect(process.listenerCount("SIGINT")).toBe(interruptListenerCountBefore);

      compatibleOwned = await startOwnedProcess({
        args: ["--eval", "setInterval(()=>{},1000)"],
        command: process.execPath,
        cwd: process.cwd(),
        processSignalHandling: "caller-sigint",
        shutdownTimeoutMs: 50,
      });
      await compatibleOwned.close();
      compatibleOwned = undefined;
    } finally {
      if (compatibleOwned !== undefined) {
        await compatibleOwned.close().catch(() => undefined);
        if (await processGroupIsAlive(compatibleOwned.processGroupId)) {
          process.kill(
            process.platform === "win32"
              ? compatibleOwned.processGroupId
              : -compatibleOwned.processGroupId,
            "SIGKILL",
          );
        }
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test.each([
    "parent",
    "same",
    "alias",
  ] as const)("rejects a temporary-path %s that overlaps an inherited registry", async (
    relationship,
  ) => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-inherited-overlap-"),
    );
    const realRoot = join(fixtureRoot, "real");
    const registryDirectory = join(realRoot, "registry");
    const sentinelPath = join(registryDirectory, "sentinel.txt");
    await mkdir(registryDirectory, { recursive: true });
    await writeFile(sentinelPath, "preserve");
    let temporaryPath = realRoot;

    try {
      if (relationship === "alias") {
        const aliasRoot = join(fixtureRoot, "alias");
        await symlink(
          realRoot,
          aliasRoot,
          process.platform === "win32" ? "junction" : "dir",
        );
        temporaryPath = join(aliasRoot, "registry", "owned");
        await mkdir(join(registryDirectory, "owned"));
      } else if (relationship === "same") {
        temporaryPath = registryDirectory;
      }

      const failure = await startOwnedProcess({
        args: [],
        command: "/definitely-not-a-reserbase-command",
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
        temporaryPaths: [temporaryPath],
      }).catch((error: unknown) => error) as Error & {
        readonly cleanupDiagnostics?: readonly string[];
      };

      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toMatch(/temporary path.+must not overlap.+registry/isu);
      expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
      expect(await pathExists(temporaryPath)).toBe(true);
      expect(failure.cleanupDiagnostics).toBeUndefined();
    } finally {
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("removes only its owned registry when a temporary-path parent overlaps it", async () => {
    const isolationRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-registry-parent-"),
    );
    const temporaryDirectory = join(isolationRoot, "owned");
    const automaticRegistryRoot = join(temporaryDirectory, "automatic");
    const sentinelPath = join(temporaryDirectory, "sentinel.txt");
    await mkdir(automaticRegistryRoot, { recursive: true });
    await writeFile(sentinelPath, "preserve");
    const previousTmpdir = process.env.TMPDIR;
    const interruptListenerCountBefore = process.listenerCount("SIGINT");
    let compatibleOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    process.env.TMPDIR = `${automaticRegistryRoot}/`;

    try {
      const failure = await startOwnedProcess({
        args: [],
        command: "/definitely-not-a-reserbase-command",
        cwd: process.cwd(),
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
        temporaryPaths: [temporaryDirectory],
      }).catch((error: unknown) => error) as Error & {
        readonly cleanupDiagnostics?: readonly string[];
      };

      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toMatch(/temporary path.+must not overlap.+registry/isu);
      expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
      expect(await readdir(automaticRegistryRoot)).toEqual([]);
      expect(failure.cleanupDiagnostics).toBeUndefined();
      expect(process.listenerCount("SIGINT")).toBe(interruptListenerCountBefore);

      compatibleOwned = await startOwnedProcess({
        args: ["--eval", "setInterval(()=>{},1000)"],
        command: process.execPath,
        cwd: process.cwd(),
        processSignalHandling: "caller-sigint",
        shutdownTimeoutMs: 50,
      });
      await compatibleOwned.close();
      compatibleOwned = undefined;
      expect(await readdir(automaticRegistryRoot)).toEqual([]);
    } finally {
      if (compatibleOwned !== undefined) {
        await compatibleOwned.close().catch(() => undefined);
        if (await processGroupIsAlive(compatibleOwned.processGroupId)) {
          process.kill(
            process.platform === "win32"
              ? compatibleOwned.processGroupId
              : -compatibleOwned.processGroupId,
            "SIGKILL",
          );
        }
      }
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      await rm(isolationRoot, { force: true, recursive: true });
    }
  });

  test("rejects the process temporary root as an owned temporary path", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-temp-root-"),
    );
    const processTemporaryRoot = join(fixtureRoot, "process-tmp");
    const registryDirectory = join(fixtureRoot, "registry");
    const sentinelPath = join(processTemporaryRoot, "sentinel.txt");
    await mkdir(processTemporaryRoot, { recursive: true });
    await mkdir(registryDirectory, { recursive: true });
    await writeFile(sentinelPath, "preserve");
    const previousTmpdir = process.env.TMPDIR;
    const interruptListenerCountBefore = process.listenerCount("SIGINT");
    process.env.TMPDIR = `${processTemporaryRoot}/`;

    try {
      const failure = await startOwnedProcess({
        args: [],
        command: "/definitely-not-a-reserbase-command",
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
        temporaryPaths: [processTemporaryRoot],
      }).catch((error: unknown) => error) as Error;

      expect(failure).toBeInstanceOf(TypeError);
      expect(failure.message).toMatch(/temporary root/iu);
      expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
      expect(await pathExists(registryDirectory)).toBe(true);
      expect(process.listenerCount("SIGINT")).toBe(interruptListenerCountBefore);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("retains a temporary path that becomes the process temporary root before cleanup", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-changing-temp-root-"),
    );
    const initialTemporaryRoot = join(fixtureRoot, "initial");
    const laterTemporaryRoot = join(fixtureRoot, "later");
    const sentinelPath = join(laterTemporaryRoot, "sentinel.txt");
    await mkdir(initialTemporaryRoot, { recursive: true });
    await mkdir(laterTemporaryRoot, { recursive: true });
    await writeFile(sentinelPath, "preserve");
    const listenerPaths: string[] = [];
    Object.defineProperty(listenerPaths, 0, {
      configurable: true,
      enumerable: true,
      get() {
        process.env.TMPDIR = `${laterTemporaryRoot}/`;
        return "not-a-listener-origin";
      },
    });
    listenerPaths.length = 1;
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = `${initialTemporaryRoot}/`;

    try {
      const failure = await startOwnedProcess({
        args: [],
        command: process.execPath,
        cwd: process.cwd(),
        listenerPaths,
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
        temporaryPaths: [laterTemporaryRoot],
      }).catch((error: unknown) => error) as Error & {
        readonly cleanupDiagnostics?: readonly string[];
      };

      expect(failure).toBeInstanceOf(TypeError);
      expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
      expect(await readdir(initialTemporaryRoot)).toEqual([]);
      expect(failure.cleanupDiagnostics?.join("\n")).toMatch(
        /temporary path retained.+process temporary root/isu,
      );
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("retains a returned owner's temporary path when it becomes the process temporary root", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-returned-temp-root-"),
    );
    const initialTemporaryRoot = join(fixtureRoot, "initial");
    const temporaryDirectory = join(fixtureRoot, "owned");
    const sentinelPath = join(temporaryDirectory, "sentinel.txt");
    await mkdir(initialTemporaryRoot, { recursive: true });
    await mkdir(temporaryDirectory, { recursive: true });
    await writeFile(sentinelPath, "preserve");
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = `${initialTemporaryRoot}/`;
    let owned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;

    try {
      owned = await startOwnedProcess({
        args: ["--eval", "setInterval(()=>{},1000)"],
        command: process.execPath,
        cwd: process.cwd(),
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
        temporaryPaths: [temporaryDirectory],
      });
      process.env.TMPDIR = `${temporaryDirectory}/`;

      const failure = await owned.close().catch((error: unknown) => error) as Error & {
        readonly diagnostics?: readonly string[];
      };

      expect(failure).toBeInstanceOf(Error);
      expect(failure.diagnostics?.join("\n")).toMatch(
        /temporary path retained.+process temporary root/isu,
      );
      expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
      expect(await processGroupIsAlive(owned.processGroupId)).toBe(false);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      if (owned !== undefined && await processGroupIsAlive(owned.processGroupId)) {
        process.kill(
          process.platform === "win32"
            ? owned.processGroupId
            : -owned.processGroupId,
          "SIGKILL",
        );
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("retains starting-reservation resources when TMPDIR changes during PID initialization rollback", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-initialization-temp-root-"),
    );
    const initialTemporaryRoot = join(fixtureRoot, "initial");
    const temporaryDirectory = join(fixtureRoot, "owned");
    const sentinelPath = join(temporaryDirectory, "sentinel.txt");
    await mkdir(initialTemporaryRoot, { recursive: true });
    await mkdir(temporaryDirectory, { recursive: true });
    await writeFile(sentinelPath, "preserve");
    const previousTmpdir = process.env.TMPDIR;
    const initializationError = new Error("injected post-PID initialization failure") as Error & {
      cleanupDiagnostics?: readonly string[];
    };
    let registryDirectory: string | undefined;
    let processGroupId = 0;
    process.env.TMPDIR = `${initialTemporaryRoot}/`;

    try {
      const failure = await startOwnedProcess({
        args: ["--eval", "setInterval(()=>{},1000)"],
        command: process.execPath,
        cwd: process.cwd(),
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
        temporaryPaths: [temporaryDirectory],
      }, {
        async writeRegistryEntry(directory, entry) {
          registryDirectory = directory;
          processGroupId = entry.processGroupId;
          process.env.TMPDIR = `${temporaryDirectory}/`;
          throw initializationError;
        },
      }).catch((error: unknown) => error);

      expect(failure).toBe(initializationError);
      expect(initializationError.cleanupDiagnostics?.join("\n")).toMatch(
        /temporary path retained.+process temporary root/isu,
      );
      expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
      expect(await processGroupIsAlive(processGroupId)).toBe(false);
      expect(registryDirectory).toBeDefined();
      expect((await readdir(registryDirectory!)).some(
        (name) => name.startsWith(".starting-"),
      )).toBe(true);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      if (processGroupId > 0 && await processGroupIsAlive(processGroupId)) {
        process.kill(
          process.platform === "win32" ? processGroupId : -processGroupId,
          "SIGKILL",
        );
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("retains an owner-created registry that becomes TMPDIR during pre-spawn cleanup", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-no-child-registry-root-"),
    );
    const previousTmpdir = process.env.TMPDIR;
    const listenerPaths: string[] = [];
    let registryDirectory: string | undefined;
    process.env.TMPDIR = `${fixtureRoot}/`;
    Object.defineProperty(listenerPaths, 0, {
      configurable: true,
      enumerable: true,
      get() {
        const registryName = readdirSync(fixtureRoot).find(
          (name) => name.startsWith("reserbase-process-registry-"),
        );
        if (registryName === undefined) {
          throw new Error("Owner-created registry was not present before listener validation");
        }
        registryDirectory = join(fixtureRoot, registryName);
        process.env.TMPDIR = `${registryDirectory}/`;
        return "not-a-listener-origin";
      },
    });
    listenerPaths.length = 1;

    try {
      const failure = await startOwnedProcess({
        args: [],
        command: process.execPath,
        cwd: process.cwd(),
        listenerPaths,
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
      }).catch((error: unknown) => error) as Error & {
        readonly cleanupDiagnostics?: readonly string[];
      };

      expect(failure).toBeInstanceOf(TypeError);
      expect(failure.cleanupDiagnostics?.join("\n")).toMatch(
        /owned process registry retained.+process temporary root/isu,
      );
      expect(registryDirectory).toBeDefined();
      expect(await pathExists(registryDirectory!)).toBe(true);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test.each(["registry", "registry child"] as const)(
    "retains an owner-created registry when %s becomes TMPDIR before returned-owner close",
    async (temporaryRootScope) => {
      const fixtureRoot = await mkdtemp(
        join(tmpdir(), "reserbase-owned-returned-registry-root-"),
      );
      const initialTemporaryRoot = join(fixtureRoot, "initial");
      await mkdir(initialTemporaryRoot, { recursive: true });
      const previousTmpdir = process.env.TMPDIR;
      let registryDirectory: string | undefined;
      let owned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
      process.env.TMPDIR = `${initialTemporaryRoot}/`;

      try {
        owned = await startOwnedProcess({
          args: ["--eval", "setInterval(()=>{},1000)"],
          command: process.execPath,
          cwd: process.cwd(),
          processSignalHandling: "managed",
          shutdownTimeoutMs: 50,
        }, {
          async writeRegistryEntry(directory, entry) {
            registryDirectory = directory;
            await writeFile(join(directory, `${entry.id}.json`), JSON.stringify(entry));
          },
        });
        const changedTemporaryRoot = temporaryRootScope === "registry"
          ? registryDirectory!
          : join(registryDirectory!, "current-temp-root");
        await mkdir(changedTemporaryRoot, { recursive: true });
        const sentinelPath = join(changedTemporaryRoot, "sentinel.txt");
        await writeFile(sentinelPath, "preserve");
        process.env.TMPDIR = `${changedTemporaryRoot}/`;

        const failure = await owned.close().catch((error: unknown) => error) as Error & {
          readonly diagnostics?: readonly string[];
        };

        expect(failure).toBeInstanceOf(Error);
        expect(failure.diagnostics?.join("\n")).toMatch(
          /owned process registry retained.+process temporary root/isu,
        );
        expect(await readFile(sentinelPath, "utf8")).toBe("preserve");
        expect(await processGroupIsAlive(owned.processGroupId)).toBe(false);
      } finally {
        if (previousTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTmpdir;
        if (owned !== undefined && await processGroupIsAlive(owned.processGroupId)) {
          process.kill(
            process.platform === "win32"
              ? owned.processGroupId
              : -owned.processGroupId,
            "SIGKILL",
          );
        }
        await rm(fixtureRoot, { force: true, recursive: true });
      }
    },
  );

  test.each(["identity", "registry"] as const)(
    "rolls back the exact spawned group when %s initialization fails",
    async (failurePoint) => {
      const registryDirectory = await mkdtemp(
        join(tmpdir(), "reserbase-owned-initialization-"),
      );
      const expectedError = new Error(`${failurePoint} initialization failed`);
      let spawnedPid = 0;
      let spawnedProcessGroupId = 0;
      const startedAt = Date.now();
      let cleanupStartedAt: number | undefined;
      const cleanupObservation = {
        afterClosingMarker() { cleanupStartedAt = Date.now(); },
      };

      try {
        const failure = await startOwnedProcess({
          command: process.execPath,
          args: [
            "--eval",
            "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
          ],
          cwd: process.cwd(),
          environment: {
            ...process.env,
            [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
          },
          shutdownTimeoutMs: 50,
        }, failurePoint === "identity" ? {
          ...cleanupObservation,
          inspectProcess(pid) {
            spawnedPid = pid;
            spawnedProcessGroupId = pid;
            throw expectedError;
          },
        } : {
          ...cleanupObservation,
          async writeRegistryEntry(directory, entry) {
            spawnedPid = entry.pid;
            spawnedProcessGroupId = entry.processGroupId;
            await writeFile(
              join(directory, `.${entry.id}.injected.tmp`),
              "pending",
            );
            throw expectedError;
          },
        }).catch((error: unknown) => error);

        expect(failure).toBe(expectedError);
        expect(cleanupStartedAt).toBeDefined();
        expect(Date.now() - cleanupStartedAt!).toBeLessThan(1_000);
        // Startup and rollback identity discovery precede the shared cleanup budget.
        expect(Date.now() - startedAt).toBeLessThan(2_000);
        expect(spawnedPid).toBeGreaterThan(0);
        expect(await processIsAlive(spawnedPid)).toBe(false);
        expect(await processGroupIsAlive(spawnedProcessGroupId)).toBe(false);
        expect(await readdir(registryDirectory)).toEqual([]);
      } finally {
        if (
          spawnedProcessGroupId > 0
          && await processGroupIsAlive(spawnedProcessGroupId)
        ) {
          process.kill(
            process.platform === "win32"
              ? spawnedProcessGroupId
              : -spawnedProcessGroupId,
            "SIGKILL",
          );
        }
        await rm(registryDirectory, { force: true, recursive: true });
      }
    },
  );

  test.each(["actual", "reuse-initial-discovery"] as const)(
    "drains every token-owned group when identity initialization fails (%s)",
    async (scanMode) => {
      const fixtureRoot = await mkdtemp(
        join(tmpdir(), "reserbase-owned-preidentity-multiple-"),
      );
      const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
      const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
      const statePath = join(fixtureRoot, "state.json");
      let state: PreidentityMultipleState | undefined;
      let scanCount = 0;
      try {
        const failure = await startOwnedProcess({
          args: [preidentityMultipleFixturePath, statePath],
          command: process.execPath,
          cwd: resolve(import.meta.dirname, "../../.."),
          environment: {
            ...process.env,
            [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
          },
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
        }).catch((error: unknown) => error);

        if (scanMode === "reuse-initial-discovery") expect(scanCount).toBeGreaterThanOrEqual(2);
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toMatch(/identity could not be registered/iu);
        expect(await processGroupIsAlive(state!.rootProcessGroupId)).toBe(false);
        expect(await processGroupIsAlive(state!.extraProcessGroupId)).toBe(false);
        expect(await pathExists(temporaryDirectory)).toBe(false);
        expect((await readdir(registryDirectory)).filter(
          (name) => name.endsWith(".json") || name.startsWith(".starting-"),
        )).toEqual([]);
      } finally {
        if (state !== undefined) {
          for (const processGroupId of new Set([
            state.rootProcessGroupId,
            state.extraProcessGroupId,
          ])) {
            if (await processGroupIsAlive(processGroupId)) {
              process.kill(-processGroupId, "SIGKILL");
            }
          }
        }
        await rm(fixtureRoot, { force: true, recursive: true });
      }
    },
    10_000,
  );

  test("closes a provisional descendant that is paused before registry commit", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-provisional-registrar-"),
    );
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    const childStatePath = join(fixtureRoot, "child-state.json");
    let state: OwnedProcessRegistrarState | undefined;
    const parent = await startOwnedProcess({
      args: [
        ownedProcessRegistrarFixturePath,
        statePath,
        childStatePath,
        temporaryDirectory,
        "pause-before-commit-multiple",
        "managed",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, "../../.."),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      shutdownTimeoutMs: 1_000,
    });

    try {
      state = await waitForRegistrarState(statePath);
      const startedAt = Date.now();
      await parent.close();

      expect(Date.now() - startedAt).toBeLessThan(6_000);
      expect(await processGroupIsAlive(parent.processGroupId)).toBe(false);
      expect(await processGroupIsAlive(state.childProcessGroupId)).toBe(false);
      expect(state.extraProcessGroupId).toBeGreaterThan(0);
      expect(await processGroupIsAlive(state.extraProcessGroupId!)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
      expect(await pathExists(temporaryDirectory)).toBe(false);
      expect((await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json") || name.startsWith(".starting-"),
      )).toEqual([]);
    } finally {
      await parent.close().catch(() => undefined);
      if (state !== undefined) {
        for (const processGroupId of new Set([
          state.childProcessGroupId,
          state.extraProcessGroupId,
          state.registrarPid,
        ].filter((processGroupId): processGroupId is number => (
          processGroupId !== undefined
        )))) {
          if (await processGroupIsAlive(processGroupId)) {
            process.kill(-processGroupId, "SIGKILL");
          }
        }
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }, 10_000);

  test("retains shared provisional artifacts while one token-owned group remains", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-provisional-partial-"),
    );
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    const childStatePath = join(fixtureRoot, "child-state.json");
    let state: OwnedProcessRegistrarState | undefined;
    const parent = await startOwnedProcess({
      args: [
        ownedProcessRegistrarFixturePath,
        statePath,
        childStatePath,
        temporaryDirectory,
        "pause-before-commit-multiple",
        "managed",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, "../../.."),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      shutdownTimeoutMs: 50,
    }, {
      processGroupHasOwnerToken(processGroupId) {
        return processGroupId !== state?.extraProcessGroupId;
      },
    });

    try {
      state = await waitForRegistrarState(statePath);
      const failure = await parent.close().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect(await processGroupIsAlive(parent.processGroupId)).toBe(false);
      expect(await processGroupIsAlive(state.childProcessGroupId)).toBe(false);
      expect(await processGroupIsAlive(state.extraProcessGroupId!)).toBe(true);
      expect(await pathExists(temporaryDirectory)).toBe(true);
      expect((await readdir(registryDirectory)).some(
        (name) => name.startsWith(".starting-"),
      )).toBe(true);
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
            process.kill(-processGroupId, "SIGKILL");
          }
        }
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }, 10_000);

  test("keeps final owner-token scan uncertainty sticky across cleanup scans", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-final-scan-uncertain-"),
    );
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    const childStatePath = join(fixtureRoot, "child-state.json");
    const scanDiagnostic = "injected final owner-token scan uncertainty";
    let scanCount = 0;
    let state: OwnedProcessRegistrarState | undefined;
    const parent = await startOwnedProcess({
      args: [
        ownedProcessRegistrarFixturePath,
        statePath,
        childStatePath,
        temporaryDirectory,
        "pause-before-commit",
        "managed",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, "../../.."),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      shutdownTimeoutMs: 50,
    }, {
      processIdentitiesWithOwnerToken() {
        scanCount += 1;
        return scanCount === 2
          ? { diagnostics: [scanDiagnostic], identities: [] }
          : { diagnostics: [], identities: [] };
      },
    });

    try {
      state = await waitForRegistrarState(statePath);
      const failure = await parent.close().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain(scanDiagnostic);
      expect(scanCount).toBeGreaterThanOrEqual(3);
      expect(await processGroupIsAlive(parent.processGroupId)).toBe(false);
      expect(await processGroupIsAlive(state.childProcessGroupId)).toBe(false);
      expect(await pathExists(temporaryDirectory)).toBe(true);
      expect((await readdir(registryDirectory)).some(
        (name) => name.startsWith(".starting-"),
      )).toBe(true);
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
            process.kill(-processGroupId, "SIGKILL");
          }
        }
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }, 10_000);

  test.each(["actual", "after-root-exit", "unregistered-orphan"] as const)(
    "drains a caller-mode subtree when root registry initialization fails (%s)",
    async (scanMode) => {
      const fixtureRoot = await mkdtemp(
        join(tmpdir(), "reserbase-owned-initialization-subtree-"),
      );
      const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
      const statePath = join(fixtureRoot, "state.json");
      const childStatePath = join(fixtureRoot, "child-state.json");
      const initializationError = new Error("injected owned root registry failure");
      let registryDirectory: string | undefined;
      let rootProcessGroupId = 0;
      let state: OwnedProcessRegistrarState | undefined;
      let absenceScans = 0;
      try {
        const statePromise = waitForRegistrarState(statePath);
        const failure = await startOwnedProcess({
          args: [
            ownedProcessRegistrarFixturePath,
            statePath,
            childStatePath,
            temporaryDirectory,
            scanMode === "unregistered-orphan" ? "registered-multiple" : "registered",
            "caller",
          ],
          command: process.execPath,
          cwd: resolve(import.meta.dirname, "../../.."),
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
          async writeRegistryEntry(directory, entry) {
            registryDirectory = directory;
            rootProcessGroupId = entry.processGroupId;
            state = await statePromise;
            throw initializationError;
          },
        }).catch((error: unknown) => error);
        state ??= await statePromise;

        expect(failure).toBe(initializationError);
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
              process.kill(-processGroupId, "SIGKILL");
            }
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

  test("retains initialization ownership evidence when rollback cannot prove shutdown", async () => {
    const initializationError = new Error("registry initialization failed");
    const cleanupError = new Error("injected initialization cleanup failure");
    let registryDirectory: string | undefined;
    let entryId: string | undefined;
    let initializationOwner: OwnedProcess | undefined;
    let spawnedPid = 0;
    let spawnedProcessGroupId = 0;
    let cleanupBlocked = true;
    const startWithDependencies = startOwnedProcess as unknown as (
      options: Parameters<typeof startOwnedProcess>[0],
      dependencies: {
        readonly afterClosingMarker: () => Promise<void>;
        readonly observeInitializationOwner: (owned: OwnedProcess) => void;
        readonly writeRegistryEntry: (
          directory: string,
          entry: Readonly<{
            id: string;
            pid: number;
            processGroupId: number;
          }>,
        ) => Promise<void>;
      },
    ) => ReturnType<typeof startOwnedProcess>;

    try {
      const failure = await startWithDependencies({
        command: process.execPath,
        args: [
          "--eval",
          "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
        ],
        cwd: process.cwd(),
        shutdownTimeoutMs: 50,
      }, {
        async afterClosingMarker() {
          if (cleanupBlocked) throw cleanupError;
        },
        observeInitializationOwner(owned) {
          initializationOwner = owned;
        },
        async writeRegistryEntry(directory, entry) {
          registryDirectory = directory;
          entryId = entry.id;
          spawnedPid = entry.pid;
          spawnedProcessGroupId = entry.processGroupId;
          await writeFile(
            join(directory, `.${entry.id}.injected.tmp`),
            "pending",
          );
          throw initializationError;
        },
      }).catch((error: unknown) => error) as Error & {
        readonly cleanupDiagnostics?: readonly string[];
      };

      expect(failure).toBe(initializationError);
      expect(failure.cleanupDiagnostics).toContain(cleanupError.message);
      expect(registryDirectory).toBeDefined();
      expect(entryId).toBeDefined();
      expect(await pathExists(registryDirectory!)).toBe(true);
      expect(await readdir(registryDirectory!)).toEqual(expect.arrayContaining([
        `.starting-${entryId!}`,
        `.${entryId!}.injected.tmp`,
      ]));
      expect(await processIsAlive(spawnedPid)).toBe(true);
      expect(await processGroupIsAlive(spawnedProcessGroupId)).toBe(true);
      process.kill(
        process.platform === "win32"
          ? spawnedProcessGroupId
          : -spawnedProcessGroupId,
        "SIGKILL",
      );
      const exitDeadline = Date.now() + 1_000;
      while (
        await processGroupIsAlive(spawnedProcessGroupId)
        && Date.now() < exitDeadline
      ) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(await processGroupIsAlive(spawnedProcessGroupId)).toBe(false);
    } finally {
      cleanupBlocked = false;
      if (registryDirectory !== undefined && entryId !== undefined) {
        await rm(join(registryDirectory, `.${entryId}.injected.tmp`), {
          force: true,
        });
      }
      if (
        spawnedProcessGroupId > 0
        && await processGroupIsAlive(spawnedProcessGroupId)
      ) {
        process.kill(
          process.platform === "win32"
            ? spawnedProcessGroupId
            : -spawnedProcessGroupId,
          "SIGKILL",
        );
      }
      if (initializationOwner !== undefined) {
        await initializationOwner.waitForExit();
        await initializationOwner.close();
      }
      if (registryDirectory !== undefined) {
        await rm(registryDirectory, { force: true, recursive: true });
      }
    }
  });

  test("revalidates the owner witness before initialization KILL escalation", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-signal-witness-"),
    );
    const readyMarkerPath = join(fixtureRoot, "ready.txt");
    const termMarkerPath = join(fixtureRoot, "term.json");
    const initializationError = new Error("injected registry failure");
    let entryId: string | undefined;
    let initializationOwner: OwnedProcess | undefined;
    let registryDirectory: string | undefined;
    let spawnedProcessGroupId = 0;
    let witnessCount = 0;

    try {
      const failure = await startOwnedProcess({
        command: process.execPath,
        args: [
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
        cwd: process.cwd(),
        shutdownTimeoutMs: 100,
      }, {
        processGroupHasOwnerToken() {
          witnessCount += 1;
          return witnessCount === 1;
        },
        observeInitializationOwner(owned) {
          initializationOwner = owned;
        },
        async writeRegistryEntry(directory, entry) {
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
            join(directory, `.${entry.id}.injected.tmp`),
            "pending",
          );
          throw initializationError;
        },
      }).catch((error: unknown) => error) as Error & {
        readonly cleanupDiagnostics?: readonly string[];
      };

      expect(failure).toBe(initializationError);
      expect(witnessCount).toBe(2);
      expect(await readFile(termMarkerPath, "utf8")).toBe("term");
      expect(failure.cleanupDiagnostics?.join("\n")).toMatch(
        /Refused SIGKILL.+owner token/isu,
      );
      expect(await processGroupIsAlive(spawnedProcessGroupId)).toBe(true);
      expect(registryDirectory).toBeDefined();
      expect(await pathExists(registryDirectory!)).toBe(true);
      expect(await readdir(registryDirectory!)).toEqual(expect.arrayContaining([
        `.starting-${entryId!}`,
        `.${entryId!}.injected.tmp`,
      ]));
    } finally {
      if (registryDirectory !== undefined && entryId !== undefined) {
        await rm(join(registryDirectory, `.${entryId}.injected.tmp`), {
          force: true,
        });
      }
      if (
        spawnedProcessGroupId > 0
        && await processGroupIsAlive(spawnedProcessGroupId)
      ) {
        process.kill(
          process.platform === "win32"
            ? spawnedProcessGroupId
            : -spawnedProcessGroupId,
          "SIGKILL",
        );
      }
      if (initializationOwner !== undefined) {
        await initializationOwner.waitForExit();
        await initializationOwner.close();
      }
      if (registryDirectory !== undefined) {
        await rm(registryDirectory, { force: true, recursive: true });
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("drains a registration whose atomic commit races tree closing", async () => {
    const registryDirectory = await mkdtemp(
      join(tmpdir(), "reserbase-owned-closing-race-"),
    );
    let closingMarked!: () => void;
    const closingMarker = new Promise<void>((resolveMarker) => {
      closingMarked = resolveMarker;
    });
    let commitReached!: () => void;
    const atCommit = new Promise<void>((resolveCommit) => {
      commitReached = resolveCommit;
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolveCommit) => {
      releaseCommit = resolveCommit;
    });
    const parent = await startOwnedProcess({
      command: process.execPath,
      args: ["--eval", "setInterval(()=>{},1000)"],
      cwd: process.cwd(),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      shutdownTimeoutMs: 50,
    }, {
      afterClosingMarker() {
        closingMarked();
      },
    });
    const [parentEntryName] = (await readdir(registryDirectory)).filter(
      (name) => name.endsWith(".json"),
    );
    if (parentEntryName === undefined) throw new Error("Parent entry is missing");
    const parentEntry = JSON.parse(await readFile(
      join(registryDirectory, parentEntryName),
      "utf8",
    )) as { readonly id: string };
    let childPid = 0;
    let childProcessGroupId = 0;

    try {
      const childStart = startOwnedProcess({
        command: process.execPath,
        args: [
          "--eval",
          "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
        ],
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_PARENT_ENV]: parentEntry.id,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        shutdownTimeoutMs: 50,
      }, {
        async beforeRegistryCommit(entry) {
          childPid = entry.pid;
          childProcessGroupId = entry.processGroupId;
          commitReached();
          await commitGate;
        },
      });
      await atCommit;
      const closeParent = parent.close();
      await closingMarker;
      const parentEntryPath = join(registryDirectory, parentEntryName);
      const deletionDeadline = Date.now() + 1_000;
      while (await pathExists(parentEntryPath) && Date.now() < deletionDeadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(await pathExists(parentEntryPath)).toBe(false);
      releaseCommit();

      await expect(childStart).rejects.toThrow(/tree is closing/iu);
      await closeParent;
      expect(await processIsAlive(childPid)).toBe(false);
      expect(await processGroupIsAlive(childProcessGroupId)).toBe(false);
      expect((await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json") || name.startsWith(".starting-"),
      )).toEqual([]);
    } finally {
      releaseCommit();
      await parent.close().catch(() => undefined);
      if (childProcessGroupId > 0 && await processGroupIsAlive(childProcessGroupId)) {
        process.kill(-childProcessGroupId, "SIGKILL");
      }
      await rm(registryDirectory, { force: true, recursive: true });
    }
  });

  test("registers an immediately exiting normal child before observing exit", async () => {
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: ["--eval", "process.exit(0)"],
      cwd: process.cwd(),
    });

    await expect(owned.waitForExit()).resolves.toMatchObject({
      code: 0,
      signal: null,
    });
    await owned.close();
    expect(await processIsAlive(owned.pid)).toBe(false);
    expect(await processGroupIsAlive(owned.processGroupId)).toBe(false);
  });

  test("closes normally exited children idempotently with bounded output", async () => {
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: [
        "--eval",
        `process.stdout.write("${"x".repeat(1_024)}");setTimeout(() => process.exit(0), 50)`,
      ],
      cwd: process.cwd(),
      outputLimitBytes: 128,
    });

    await expect(owned.waitForExit()).resolves.toMatchObject({
      code: 0,
      signal: null,
    });
    expect(owned.stdout.length).toBeLessThanOrEqual(256);
    expect(owned.stdout).toContain("diagnostic output truncated");
    await owned.close();
    await owned.close();
    expect(await processIsAlive(owned.pid)).toBe(false);
    expect(await processGroupIsAlive(owned.processGroupId)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "closes a group that exits during its owner-token query",
    async () => {
      const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-owned-query-exit-"));
      const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
      const temporaryDirectory = await mkdtemp(join(fixtureRoot, "temporary-"));
      let owned: OwnedProcess | undefined;
      let witnessCount = 0;
      try {
        owned = await startOwnedProcess({
          command: process.execPath,
          args: ["--eval", "setInterval(()=>{},1000)"],
          cwd: process.cwd(),
          environment: { ...process.env, [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory },
          shutdownTimeoutMs: 100,
          temporaryPaths: [temporaryDirectory],
        }, {
          processGroupHasOwnerToken(processGroupId) {
            witnessCount += 1;
            execFileSync(process.execPath, [
              resolve(import.meta.dirname,
                "../../../tests/fixtures/verification-exit-during-owner-query.cjs"),
              String(processGroupId),
            ]);
            return false;
          },
        });
        await expect(owned.close()).resolves.toBeUndefined();
        expect(witnessCount).toBe(1);
        expect(await processGroupIsAlive(owned.processGroupId)).toBe(false);
        expect(await pathExists(temporaryDirectory)).toBe(false);
      } finally {
        if (owned !== undefined && await processGroupIsAlive(owned.processGroupId)) {
          process.kill(-owned.processGroupId, "SIGKILL");
        }
        await owned?.close().catch(() => undefined);
        await rm(fixtureRoot, { recursive: true, force: true });
      }
    },
  );

  test("closes an absent process group without waiting for a slow process table", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-owned-absent-"));
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "temporary-"));
    const binDirectory = join(fixtureRoot, "bin");
    const previousPath = process.env.PATH;
    let owned: OwnedProcess | undefined;
    try {
      await mkdir(binDirectory);
      await writeFile(join(binDirectory, "ps"),
        `#!/bin/sh\n${await readFile(resolve(import.meta.dirname,
          "../../../tests/fixtures/verification-slow-process-table.sh"), "utf8")}`,
        { mode: 0o755 });
      execFileSync(join(binDirectory, "ps"), ["-p", String(process.pid), "-o", "pid="]);
      owned = await startOwnedProcess({
        command: process.execPath,
        args: ["--eval", "setTimeout(() => process.exit(0), 50)"],
        cwd: process.cwd(),
        environment: { ...process.env, [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory },
        shutdownTimeoutMs: 50,
        temporaryPaths: [temporaryDirectory],
      });
      await expect(owned.waitForExit()).resolves.toMatchObject({ code: 0 });
      process.env.PATH = `${binDirectory}:${previousPath ?? ""}`;
      await expect(owned.close()).resolves.toBeUndefined();
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await owned?.close().catch(() => undefined);
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  }, 15_000);

  test.skipIf(process.platform !== "darwin")(
    "closes a live Darwin group without enumerating unrelated processes",
    async () => {
      const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-owned-live-group-"));
      const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
      const temporaryDirectory = await mkdtemp(join(fixtureRoot, "temporary-"));
      const binDirectory = join(fixtureRoot, "bin");
      const previousPath = process.env.PATH;
      const previousDelay = process.env.RESERBASE_TEST_PS_DELAY;
      let owned: OwnedProcess | undefined;
      try {
        await mkdir(binDirectory);
        await writeFile(join(binDirectory, "ps"),
          `#!/bin/sh\n${await readFile(resolve(import.meta.dirname,
            "../../../tests/fixtures/verification-slow-process-table.sh"), "utf8")}`,
          { mode: 0o755 });
        execFileSync(join(binDirectory, "ps"), ["-p", String(process.pid), "-o", "pid="]);
        owned = await startOwnedProcess({
          command: process.execPath,
          args: ["--eval", "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"],
          cwd: process.cwd(),
          environment: { ...process.env, [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory },
          shutdownTimeoutMs: 50,
          temporaryPaths: [temporaryDirectory],
        });
        await owned.waitUntilReady(() => owned!.stdout.includes("ready"), {
          description: "SIGTERM handler installed",
          timeoutMs: 2_000,
        });
        process.env.PATH = `${binDirectory}:${previousPath ?? ""}`;
        process.env.RESERBASE_TEST_PS_DELAY = "scoped-witness";
        await expect(owned.close()).resolves.toBeUndefined();
        await expect(owned.waitForExit()).resolves.toMatchObject({ signal: expect.any(String) });
        expect(await pathExists(temporaryDirectory)).toBe(false);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        if (previousDelay === undefined) delete process.env.RESERBASE_TEST_PS_DELAY;
        else process.env.RESERBASE_TEST_PS_DELAY = previousDelay;
        if (owned !== undefined && await processGroupIsAlive(owned.processGroupId)) {
          process.kill(-owned.processGroupId, "SIGKILL");
          await owned.waitForExit();
        }
        await owned?.close().catch(() => undefined);
        await rm(fixtureRoot, { recursive: true, force: true });
      }
    },
    15_000,
  );

  test("retains an owned registry with an unproved raw starting artifact", async () => {
    let registryDirectory: string | undefined;
    let rawStartingPath: string | undefined;
    const owned = await startOwnedProcess({
      args: ["--eval", "setInterval(()=>{},1000)"],
      command: process.execPath,
      cwd: process.cwd(),
      shutdownTimeoutMs: 50,
    }, {
      async writeRegistryEntry(directory, entry) {
        registryDirectory = directory;
        await writeFile(
          join(directory, `${entry.id}.json`),
          JSON.stringify(entry),
        );
      },
    });
    try {
      rawStartingPath = join(registryDirectory!, ".starting-unrelated.tmp");
      await writeFile(rawStartingPath, JSON.stringify({
        ownerPath: ["unrelated-owner"],
      }));

      const failure = await owned.close().catch((error: unknown) => error) as Error & {
        readonly diagnostics?: readonly string[];
      };

      expect(failure).toBeInstanceOf(Error);
      expect(failure.diagnostics?.join("\n")).toMatch(/complete cleanup/iu);
      expect(await processGroupIsAlive(owned.processGroupId)).toBe(false);
      expect(await pathExists(registryDirectory!)).toBe(true);
      expect(await pathExists(rawStartingPath)).toBe(true);
    } finally {
      if (rawStartingPath !== undefined) {
        await rm(rawStartingPath, { force: true });
      }
      if (await processGroupIsAlive(owned.processGroupId)) {
        process.kill(-owned.processGroupId, "SIGKILL");
      }
      await owned.waitForExit();
      await owned.close();
      if (registryDirectory !== undefined) {
        await rm(registryDirectory, { force: true, recursive: true });
      }
    }
  });

  test("forces a signal-ignoring child group to exit", async () => {
    let owned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    try {
      owned = await startOwnedProcess({
        command: process.execPath,
        args: [
          "--eval",
          "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
        ],
        cwd: process.cwd(),
        shutdownTimeoutMs: 100,
      });

      await owned.close();
      expect(await processIsAlive(owned.pid)).toBe(false);
      expect(await processGroupIsAlive(owned.processGroupId)).toBe(false);
    } finally {
      if (owned !== undefined && await processGroupIsAlive(owned.processGroupId)) {
        process.kill(
          process.platform === "win32"
            ? owned.processGroupId
            : -owned.processGroupId,
          "SIGKILL",
        );
        const exitDeadline = Date.now() + 1_000;
        while (
          await processGroupIsAlive(owned.processGroupId)
          && Date.now() < exitDeadline
        ) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        }
      }
    }
  });

  test("rejects a caller-sigint host until its managed build owner closes", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-owned-signal-policy-"));
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const spawnedMarkerPath = join(fixtureRoot, "mixed-owner-spawned.txt");
    let callerOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    let managedOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    try {
      managedOwned = await startOwnedProcess({
        args: ["--eval", "setInterval(()=>{},1000)"],
        command: process.execPath,
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
      });

      const mixedAttempt = await startOwnedProcess({
        args: [
          "--eval",
          "require('node:fs').writeFileSync(process.argv[1],'spawned')",
          spawnedMarkerPath,
        ],
        command: process.execPath,
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        processSignalHandling: "caller-sigint",
        shutdownTimeoutMs: 50,
      }).catch((error: unknown) => error);
      if (!(mixedAttempt instanceof Error)) callerOwned = mixedAttempt;
      expect(mixedAttempt).toBeInstanceOf(Error);
      expect((mixedAttempt as Error).message).toMatch(
        /signal handling.+managed.+caller-sigint/iu,
      );
      expect(await pathExists(spawnedMarkerPath)).toBe(false);
      expect((await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json"),
      )).toHaveLength(1);

      await managedOwned.close();
      managedOwned = undefined;
      expect((await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json"),
      )).toEqual([]);
      callerOwned = await startOwnedProcess({
        args: ["--eval", "process.exit(0)"],
        command: process.execPath,
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        processSignalHandling: "caller-sigint",
        shutdownTimeoutMs: 50,
      });
      await callerOwned.waitForExit();
      await callerOwned.close();
      callerOwned = undefined;
      expect((await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json"),
      )).toEqual([]);
    } finally {
      for (const owned of [callerOwned, managedOwned]) {
        if (owned === undefined) continue;
        await owned.close().catch(() => undefined);
        if (await processGroupIsAlive(owned.processGroupId)) {
          process.kill(
            process.platform === "win32"
              ? owned.processGroupId
              : -owned.processGroupId,
            "SIGKILL",
          );
        }
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("retains managed signal policy after a returned owner cleanup fails", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-returned-policy-"),
    );
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const incompatibleSpawnPath = join(fixtureRoot, "incompatible-spawned.txt");
    const interruptListenersBefore = process.listeners("SIGINT");
    let incompatibleOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    let releasedOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    const managedOwned = await startOwnedProcess({
      args: [
        "--eval",
        "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
      ],
      command: process.execPath,
      cwd: process.cwd(),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      processSignalHandling: "managed",
      shutdownTimeoutMs: 50,
    }, {
      processGroupHasOwnerToken() {
        return false;
      },
    });

    try {
      await expect(managedOwned.close()).rejects.toThrow(
        /Refused SIGTERM.+owner token/isu,
      );
      expect(await processGroupIsAlive(managedOwned.processGroupId)).toBe(true);
      expectManagedInterruptHandlerActive(interruptListenersBefore);

      const incompatibleAttempt = await startOwnedProcess({
        args: [
          "--eval",
          "require('node:fs').writeFileSync(process.argv[1],'spawned');setInterval(()=>{},1000)",
          incompatibleSpawnPath,
        ],
        command: process.execPath,
        cwd: process.cwd(),
        processSignalHandling: "caller-sigint",
        shutdownTimeoutMs: 50,
      }).catch((error: unknown) => error);
      if (!(incompatibleAttempt instanceof Error)) {
        incompatibleOwned = incompatibleAttempt;
      }
      expect(incompatibleAttempt).toBeInstanceOf(Error);
      expect((incompatibleAttempt as Error).message).toMatch(
        /signal handling.+managed.+caller-sigint/iu,
      );
      expect(await pathExists(incompatibleSpawnPath)).toBe(false);

      process.kill(
        process.platform === "win32"
          ? managedOwned.processGroupId
          : -managedOwned.processGroupId,
        "SIGKILL",
      );
      const absenceDeadline = Date.now() + 2_000;
      while (
        await processGroupIsAlive(managedOwned.processGroupId)
        && Date.now() < absenceDeadline
      ) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(await processGroupIsAlive(managedOwned.processGroupId)).toBe(false);

      let latestPolicyError: Error | undefined;
      const releaseDeadline = Date.now() + 2_000;
      while (releasedOwned === undefined && Date.now() < releaseDeadline) {
        const attempt = await startOwnedProcess({
          args: ["--eval", "setInterval(()=>{},1000)"],
          command: process.execPath,
          cwd: process.cwd(),
          processSignalHandling: "caller-sigint",
          shutdownTimeoutMs: 50,
        }).catch((error: unknown) => error);
        if (attempt instanceof Error) {
          latestPolicyError = attempt;
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        } else {
          releasedOwned = attempt;
        }
      }
      if (releasedOwned === undefined) throw latestPolicyError;
      await waitForInterruptHandlerSettlement(interruptListenersBefore);
      await releasedOwned.close();
      releasedOwned = undefined;
      expect((await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json"),
      )).toEqual([]);
    } finally {
      for (const owned of [incompatibleOwned, releasedOwned]) {
        if (owned === undefined) continue;
        await owned.close().catch(() => undefined);
        if (await processGroupIsAlive(owned.processGroupId)) {
          process.kill(
            process.platform === "win32"
              ? owned.processGroupId
              : -owned.processGroupId,
            "SIGKILL",
          );
        }
      }
      if (await processGroupIsAlive(managedOwned.processGroupId)) {
        process.kill(
          process.platform === "win32"
            ? managedOwned.processGroupId
            : -managedOwned.processGroupId,
          "SIGKILL",
        );
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }, 10_000);

  test("retains managed signal policy while a distinct-token descendant remains", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-descendant-policy-"),
    );
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    const childStatePath = join(fixtureRoot, "child-state.json");
    const incompatibleSpawnPath = join(fixtureRoot, "incompatible-spawned.txt");
    let incompatibleOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    let releasedOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    let state: OwnedProcessRegistrarState | undefined;
    const parent = await startOwnedProcess({
      args: [
        ownedProcessRegistrarFixturePath,
        statePath,
        childStatePath,
        temporaryDirectory,
        "registered",
        "caller",
      ],
      command: process.execPath,
      cwd: resolve(import.meta.dirname, "../../.."),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      processSignalHandling: "managed",
      shutdownTimeoutMs: 50,
    }, {
      processGroupHasOwnerToken(processGroupId) {
        return processGroupId !== state?.childProcessGroupId;
      },
    });

    try {
      state = await waitForRegistrarState(statePath);
      await expect(parent.close()).rejects.toThrow(
        /Refused SIGTERM.+owner token/isu,
      );
      expect(await processGroupIsAlive(parent.processGroupId)).toBe(false);
      expect(await processGroupIsAlive(state.childProcessGroupId)).toBe(true);
      await new Promise((resolveWait) => setTimeout(resolveWait, 1_300));

      const incompatibleAttempt = await startOwnedProcess({
        args: [
          "--eval",
          "require('node:fs').writeFileSync(process.argv[1],'spawned');setInterval(()=>{},1000)",
          incompatibleSpawnPath,
        ],
        command: process.execPath,
        cwd: process.cwd(),
        processSignalHandling: "caller-sigint",
        shutdownTimeoutMs: 50,
      }).catch((error: unknown) => error);
      if (!(incompatibleAttempt instanceof Error)) {
        incompatibleOwned = incompatibleAttempt;
      }
      expect(incompatibleAttempt).toBeInstanceOf(Error);
      expect((incompatibleAttempt as Error).message).toMatch(
        /signal handling.+managed.+caller-sigint/iu,
      );
      expect(await pathExists(incompatibleSpawnPath)).toBe(false);

      process.kill(-state.childProcessGroupId, "SIGKILL");
      const absenceDeadline = Date.now() + 2_000;
      while (
        await processGroupIsAlive(state.childProcessGroupId)
        && Date.now() < absenceDeadline
      ) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(await processGroupIsAlive(state.childProcessGroupId)).toBe(false);

      let latestPolicyError: Error | undefined;
      const releaseDeadline = Date.now() + 2_000;
      while (releasedOwned === undefined && Date.now() < releaseDeadline) {
        const attempt = await startOwnedProcess({
          args: ["--eval", "setInterval(()=>{},1000)"],
          command: process.execPath,
          cwd: process.cwd(),
          processSignalHandling: "caller-sigint",
          shutdownTimeoutMs: 50,
        }).catch((error: unknown) => error);
        if (attempt instanceof Error) {
          latestPolicyError = attempt;
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        } else {
          releasedOwned = attempt;
        }
      }
      if (releasedOwned === undefined) throw latestPolicyError;
      await releasedOwned.close();
      releasedOwned = undefined;
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      for (const owned of [incompatibleOwned, releasedOwned]) {
        if (owned === undefined) continue;
        await owned.close().catch(() => undefined);
        if (await processGroupIsAlive(owned.processGroupId)) {
          process.kill(
            process.platform === "win32"
              ? owned.processGroupId
              : -owned.processGroupId,
            "SIGKILL",
          );
        }
      }
      if (state !== undefined) {
        for (const processGroupId of new Set([
          parent.processGroupId,
          state.childProcessGroupId,
          state.extraProcessGroupId,
        ].filter((processGroupId): processGroupId is number => (
          processGroupId !== undefined
        )))) {
          if (await processGroupIsAlive(processGroupId)) {
            process.kill(-processGroupId, "SIGKILL");
          }
        }
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }, 10_000);

  test.each([
    "before provisional registration",
    "before provisional registration with uncertain cleanup scan",
    "after provisional registration",
  ] as const)("retains managed signal policy when initialization fails %s", async (
    failurePoint,
  ) => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-owned-retained-signal-policy-"),
    );
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const incompatibleSpawnPath = join(fixtureRoot, "incompatible-spawned.txt");
    const releasedSpawnPath = join(fixtureRoot, "released-spawned.txt");
    const initializationError = new Error("injected managed initialization failure");
    let retainedProcessGroupId = 0;
    let incompatibleOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    let releasedOwned: Awaited<ReturnType<typeof startOwnedProcess>> | undefined;
    const interruptListenersBefore = process.listeners("SIGINT");

    try {
      const failure = await startOwnedProcess({
        args: [
          "--eval",
          "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
        ],
        command: process.execPath,
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        processSignalHandling: "managed",
        shutdownTimeoutMs: 50,
      }, failurePoint === "before provisional registration" ? {
        inspectProcess(pid) {
          retainedProcessGroupId = pid;
          return undefined;
        },
        processGroupHasOwnerToken() {
          return false;
        },
      } : failurePoint === "before provisional registration with uncertain cleanup scan"
        ? {
            inspectProcess(pid) {
              retainedProcessGroupId = pid;
              return undefined;
            },
            processGroupHasOwnerToken() {
              return false;
            },
            processIdentitiesWithOwnerToken() {
              return {
                diagnostics: ["injected initialization owner-token uncertainty"],
                identities: [],
              };
            },
          }
        : {
            processGroupHasOwnerToken() {
              return false;
            },
            async writeRegistryEntry(_directory, entry) {
              retainedProcessGroupId = entry.processGroupId;
              throw initializationError;
            },
          }).catch((error: unknown) => error) as Error & {
        readonly cleanupDiagnostics?: readonly string[];
      };

      if (failurePoint !== "after provisional registration") {
        expect(failure.message).toMatch(/identity could not be registered/iu);
      } else {
        expect(failure).toBe(initializationError);
      }
      expect(failure.cleanupDiagnostics?.join("\n")).toMatch(
        failurePoint === "before provisional registration with uncertain cleanup scan"
          ? /injected initialization owner-token uncertainty/iu
          : /Refused SIGTERM.+owner token/isu,
      );
      expect(await processGroupIsAlive(retainedProcessGroupId)).toBe(true);
      expect((await readdir(registryDirectory)).some(
        (name) => name.startsWith(".starting-"),
      )).toBe(true);
      expectManagedInterruptHandlerActive(interruptListenersBefore);

      const incompatibleAttempt = await startOwnedProcess({
        args: [
          "--eval",
          "require('node:fs').writeFileSync(process.argv[1],'spawned');setInterval(()=>{},1000)",
          incompatibleSpawnPath,
        ],
        command: process.execPath,
        cwd: process.cwd(),
        processSignalHandling: "caller-sigint",
        shutdownTimeoutMs: 50,
      }).catch((error: unknown) => error);
      if (!(incompatibleAttempt instanceof Error)) {
        incompatibleOwned = incompatibleAttempt;
      }
      expect(incompatibleAttempt).toBeInstanceOf(Error);
      expect((incompatibleAttempt as Error).message).toMatch(
        /signal handling.+managed.+caller-sigint/iu,
      );
      expect(await pathExists(incompatibleSpawnPath)).toBe(false);

      process.kill(
        process.platform === "win32"
          ? retainedProcessGroupId
          : -retainedProcessGroupId,
        "SIGKILL",
      );
      const absenceDeadline = Date.now() + 2_000;
      while (
        await processGroupIsAlive(retainedProcessGroupId)
        && Date.now() < absenceDeadline
      ) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(await processGroupIsAlive(retainedProcessGroupId)).toBe(false);

      let latestPolicyError: Error | undefined;
      const releaseDeadline = Date.now() + 2_000;
      while (releasedOwned === undefined && Date.now() < releaseDeadline) {
        const attempt = await startOwnedProcess({
          args: [
            "--eval",
            "require('node:fs').writeFileSync(process.argv[1],'spawned');setInterval(()=>{},1000)",
            releasedSpawnPath,
          ],
          command: process.execPath,
          cwd: process.cwd(),
          processSignalHandling: "caller-sigint",
          shutdownTimeoutMs: 50,
        }).catch((error: unknown) => error);
        if (attempt instanceof Error) {
          latestPolicyError = attempt;
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        } else {
          releasedOwned = attempt;
        }
      }
      if (releasedOwned === undefined) throw latestPolicyError;
      await waitForInterruptHandlerSettlement(interruptListenersBefore);
      await releasedOwned.waitUntilReady(
        () => pathExists(releasedSpawnPath),
        { description: "released signal-policy spawn", timeoutMs: 2_000 },
      );
      await releasedOwned.close();
      releasedOwned = undefined;
      expect(await pathExists(releasedSpawnPath)).toBe(true);
      expect((await readdir(registryDirectory)).some(
        (name) => name.startsWith(".starting-"),
      )).toBe(
        failurePoint === "before provisional registration with uncertain cleanup scan",
      );
    } finally {
      for (const owned of [incompatibleOwned, releasedOwned]) {
        if (owned === undefined) continue;
        await owned.close().catch(() => undefined);
        if (await processGroupIsAlive(owned.processGroupId)) {
          process.kill(
            process.platform === "win32"
              ? owned.processGroupId
              : -owned.processGroupId,
            "SIGKILL",
          );
        }
      }
      if (
        retainedProcessGroupId > 0
        && await processGroupIsAlive(retainedProcessGroupId)
      ) {
        process.kill(
          process.platform === "win32"
            ? retainedProcessGroupId
            : -retainedProcessGroupId,
          "SIGKILL",
        );
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }, 10_000);

  test.each([
    ["exit", "parent exits before its detached descendant"],
    ["wait", "child creates a second process group"],
  ] as const)("closes a registered process tree when %s: %s", async (behavior) => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-owned-tree-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: [nestedFixturePath, statePath, temporaryDirectory, behavior, "0"],
      cwd: resolve(import.meta.dirname, "../../.."),
      shutdownTimeoutMs: 100,
      temporaryPaths: [temporaryDirectory],
    });

    try {
      const state = await waitForState(statePath);
      if (behavior === "exit") {
        await expect(owned.waitForExit()).resolves.toMatchObject({ code: 0 });
      }

      await owned.close();
      await owned.close();

      expect(await processIsAlive(state.outerPid)).toBe(false);
      expect(await processIsAlive(state.listenerPid)).toBe(false);
      expect(await processGroupIsAlive(state.outerProcessGroupId)).toBe(false);
      expect(await processGroupIsAlive(state.listenerProcessGroupId)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      await owned.close().catch(() => undefined);
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("closes a same-group descendant after its registered leader exits", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-owned-same-group-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: [sameGroupFixturePath, statePath, temporaryDirectory],
      cwd: resolve(import.meta.dirname, "../../.."),
      shutdownTimeoutMs: 100,
      temporaryPaths: [temporaryDirectory],
    });
    let state: FixtureState | undefined;

    try {
      state = await waitForState(statePath);
      await expect(owned.waitForExit()).resolves.toMatchObject({ code: 0 });
      await owned.close();
      expect(await processIsAlive(state.listenerPid)).toBe(false);
      expect(await processGroupIsAlive(state.listenerProcessGroupId)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      if (state !== undefined && await processGroupIsAlive(
        state.listenerProcessGroupId,
      )) {
        process.kill(-state.listenerProcessGroupId, "SIGKILL");
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("rejects an orphaned live process group without an owner-token witness", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-owned-stale-group-"));
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const temporaryDirectory = await mkdtemp(join(fixtureRoot, "owned-"));
    const statePath = join(fixtureRoot, "state.json");
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: [sameGroupFixturePath, statePath, temporaryDirectory],
      cwd: resolve(import.meta.dirname, "../../.."),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      shutdownTimeoutMs: 50,
      temporaryPaths: [temporaryDirectory],
    }, {
      processGroupHasOwnerToken() {
        return false;
      },
    });
    let state: FixtureState | undefined;

    try {
      state = await waitForState(statePath);
      await expect(owned.waitForExit()).resolves.toMatchObject({ code: 0 });
      await expect(owned.close()).rejects.toThrow(/owner token/iu);
      expect((await readdir(registryDirectory)).some(
        (name) => name.endsWith(".json"),
      )).toBe(true);
      expect(await processIsAlive(state.listenerPid)).toBe(true);
      expect(await processGroupIsAlive(state.listenerProcessGroupId)).toBe(true);
    } finally {
      if (state !== undefined && await processGroupIsAlive(
        state.listenerProcessGroupId,
      )) {
        process.kill(-state.listenerProcessGroupId, "SIGKILL");
      }
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("does not signal a live leader whose registered owner token is tampered", async () => {
    const registryDirectory = await mkdtemp(
      join(tmpdir(), "reserbase-owned-live-token-"),
    );
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: [
        "--eval",
        "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)",
      ],
      cwd: process.cwd(),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      shutdownTimeoutMs: 50,
    });
    let entryPath: string | undefined;
    let originalEntry: object | undefined;

    try {
      const [entryName] = (await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json"),
      );
      if (entryName === undefined) throw new Error("Registry entry is missing");
      entryPath = join(registryDirectory, entryName);
      originalEntry = JSON.parse(await readFile(entryPath, "utf8")) as object;
      await writeFile(entryPath, JSON.stringify({
        ...originalEntry,
        ownerToken: "tampered-owner-token",
      }));

      await expect(owned.close()).rejects.toThrow(/owner token/iu);
      expect(await processIsAlive(owned.pid)).toBe(true);
      expect(await processGroupIsAlive(owned.processGroupId)).toBe(true);
    } finally {
      if (entryPath !== undefined && originalEntry !== undefined) {
        await writeFile(entryPath, JSON.stringify(originalEntry));
      }
      if (await processGroupIsAlive(owned.processGroupId)) {
        process.kill(
          process.platform === "win32"
            ? owned.processGroupId
            : -owned.processGroupId,
          "SIGKILL",
        );
      }
      await owned.waitForExit();
      await owned.close();
      await rm(registryDirectory, { force: true, recursive: true });
    }
  });

  test("fails immediately when readiness is already aborted", async () => {
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: ["--eval", "setInterval(()=>{},1000)"],
      cwd: process.cwd(),
      shutdownTimeoutMs: 100,
    });
    const controller = new AbortController();
    const expectedError = new Error("readiness already aborted");
    controller.abort(expectedError);
    const startedAt = Date.now();
    let conditionCalled = false;

    try {
      await expect(owned.waitUntilReady(() => {
        conditionCalled = true;
        return false;
      }, {
        description: "must not wait",
        signal: controller.signal,
        timeoutMs: 1_000,
      })).rejects.toBe(expectedError);
      expect(Date.now() - startedAt).toBeLessThan(250);
      expect(conditionCalled).toBe(false);
    } finally {
      await owned.close();
    }
  });

  test("retains ownership when a registered listener is still occupied", async () => {
    const registryDirectory = await mkdtemp(join(tmpdir(), "reserbase-owned-listener-"));
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "reserbase-owned-resource-"));
    const server = createServer((_socket) => undefined);
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", resolveListen);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new TypeError("Listener reservation failed");
    }
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: ["--eval", "process.exit(0)"],
      cwd: process.cwd(),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      listenerPaths: [`http://127.0.0.1:${address.port}`],
      shutdownTimeoutMs: 50,
      temporaryPaths: [temporaryDirectory],
    });

    try {
      await owned.waitForExit();
      await expect(owned.close()).rejects.toThrow(/listener|occupied|refus/iu);
      expect((await readdir(registryDirectory)).some(
        (name) => name.endsWith(".json"),
      )).toBe(true);
      expect(await pathExists(temporaryDirectory)).toBe(true);
    } finally {
      await new Promise<void>((resolveClose, rejectClose) => server.close(
        (error) => error === undefined ? resolveClose() : rejectClose(error),
      ));
      await rm(registryDirectory, { force: true, recursive: true });
      await rm(temporaryDirectory, { force: true, recursive: true });
    }
  });

  test("shares one cleanup deadline across occupied descendant listeners", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-owned-deadline-"));
    const registryDirectory = await mkdtemp(join(fixtureRoot, "registry-"));
    const servers = Array.from({ length: 6 }, () => createServer(() => undefined));
    const listenerPaths: string[] = [];
    const listenerBudgetObservations: Readonly<{
      deadline: number;
      durationMs: number;
      signal: AbortSignal;
    }>[] = [];
    let completedListenerBatch = false;
    let fixtureReleased = false;
    let owned: OwnedProcess | undefined;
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
      owned = await startOwnedProcess({
        args: ["--eval", "process.exit(0)"],
        command: process.execPath,
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        shutdownTimeoutMs: 50,
      }, {
        waitForListenersToRefuse(entry, budget) {
          if (fixtureReleased || entry.listeners.length === 0) return Promise.resolve([]);
          if (completedListenerBatch) {
            throw new Error("listener deadline proof completed");
          }
          listenerBudgetObservations.push(budget as unknown as Readonly<{
            deadline: number;
            durationMs: number;
            signal: AbortSignal;
          }>);
          completedListenerBatch = listenerBudgetObservations.length
            === listenerPaths.length;
          return Promise.resolve(entry.listeners.map((listener) => (
            `Registered listener remained occupied instead of refusing connections: ${listener}`
          )));
        },
      });
      await owned.waitForExit();
      const [rootEntryName] = (await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json"),
      );
      if (rootEntryName === undefined) throw new Error("Registry entry is missing");
      const rootEntry = JSON.parse(await readFile(
        join(registryDirectory, rootEntryName),
        "utf8",
      )) as Readonly<Record<string, unknown>> & Readonly<{
        id: string;
        ownerPath: readonly string[];
        registeredAt: number;
      }>;
      await Promise.all(listenerPaths.map(async (listener, index) => {
        const id = `occupied-listener-${index}`;
        await writeFile(join(registryDirectory, `${id}.json`), JSON.stringify({
          ...rootEntry,
          id,
          listeners: [listener],
          ownerPath: [...rootEntry.ownerPath, id],
          parentId: rootEntry.id,
          registeredAt: rootEntry.registeredAt + index + 1,
        }));
      }));

      await expect(owned.close()).rejects.toThrow(/listener/iu);
      const before = await registrySnapshot(registryDirectory);
      await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));

      expect(listenerBudgetObservations).toHaveLength(listenerPaths.length);
      expect(new Set(listenerBudgetObservations).size).toBe(1);
      expect(listenerBudgetObservations[0]!.durationMs).toBe(1_000);
      expect(listenerBudgetObservations[0]!.deadline).toBeGreaterThan(0);
      expect(listenerBudgetObservations.every(({ signal }) => !signal.aborted)).toBe(true);
      expect(await registrySnapshot(registryDirectory)).toEqual(before);
    } finally {
      await Promise.all(servers.map((server) => new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      })));
      fixtureReleased = true;
      await owned?.close();
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }, 5_000);

  test("rejects non-loopback listener descriptors before spawning", async () => {
    await expect(startOwnedProcess({
      command: process.execPath,
      args: ["--eval", "setInterval(()=>{},1000)"],
      cwd: process.cwd(),
      listenerPaths: ["http://0.0.0.0:43118"],
    })).rejects.toThrow(/explicit loopback/iu);
  });

  test("retains and diagnoses malformed registry entries", async () => {
    const registryDirectory = await mkdtemp(join(tmpdir(), "reserbase-owned-malformed-"));
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: ["--eval", "setInterval(()=>{},1000)"],
      cwd: process.cwd(),
      environment: {
        ...process.env,
        [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
      },
      shutdownTimeoutMs: 100,
    });
    const malformedPath = join(registryDirectory, "malformed.json");
    await writeFile(malformedPath, "not-json");

    try {
      await expect(owned.close()).rejects.toThrow(/malformed\.json|registry/iu);
      expect(await pathExists(malformedPath)).toBe(true);
      expect(await processIsAlive(owned.pid)).toBe(false);
    } finally {
      await rm(registryDirectory, { force: true, recursive: true });
    }
  });

  test("cancels bounded readiness and preserves its primary timeout", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-owned-ready-"));
    const owned = await startOwnedProcess({
      command: process.execPath,
      args: ["--eval", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
      cwd: process.cwd(),
      shutdownTimeoutMs: 100,
      temporaryPaths: [fixtureRoot],
    });

    let primaryError: unknown;
    try {
      await owned.waitUntilReady(async (signal) => {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
        return false;
      }, {
        description: "expected readiness condition",
        pollIntervalMs: 10,
        timeoutMs: 100,
      });
    } catch (error) {
      primaryError = error;
    }

    await owned.close();
    expect(primaryError).toMatchObject({
      message: expect.stringContaining("expected readiness condition"),
    });
    expect(await processIsAlive(owned.pid)).toBe(false);
    expect(await processGroupIsAlive(owned.processGroupId)).toBe(false);
    expect(await pathExists(fixtureRoot)).toBe(false);
  });

  test("preserves a primary failure and attaches retained cleanup diagnostics", async () => {
    const registryDirectory = await mkdtemp(join(tmpdir(), "reserbase-owned-diagnostic-"));
    const primaryError = new Error("expected primary failure") as Error & {
      cleanupDiagnostics?: readonly string[];
    };
    let pid = 0;
    let processGroupId = 0;
    let retainedOwner: OwnedProcess | undefined;
    let entryPath: string | undefined;
    let originalEntry: { processStartIdentity: string } | undefined;

    try {
      const failure = await withOwnedProcess({
        command: process.execPath,
        args: ["--eval", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
        cwd: process.cwd(),
        environment: {
          ...process.env,
          [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
        },
        shutdownTimeoutMs: 50,
      }, async (owned) => {
        retainedOwner = owned;
        pid = owned.pid;
        processGroupId = owned.processGroupId;
        const [entryName] = (await readdir(registryDirectory))
          .filter((name) => name.endsWith(".json"));
        if (entryName === undefined) throw new Error("Registry entry is missing");
        entryPath = join(registryDirectory, entryName);
        originalEntry = JSON.parse(await readFile(entryPath, "utf8")) as {
          processStartIdentity: string;
        };
        await writeFile(entryPath, JSON.stringify({
          ...originalEntry,
          processStartIdentity: `${originalEntry.processStartIdentity}-changed`,
        }));
        throw primaryError;
      }).catch((error: unknown) => error);

      expect(failure).toBe(primaryError);
      expect(primaryError.cleanupDiagnostics).toEqual(expect.arrayContaining([
        expect.stringContaining("no longer matches registered start identity"),
        expect.stringContaining("remained alive after forced shutdown"),
      ]));
      expect(await processIsAlive(pid)).toBe(true);
    } finally {
      if (entryPath !== undefined && originalEntry !== undefined) {
        await writeFile(entryPath, JSON.stringify(originalEntry));
      }
      if (pid !== 0 && await processIsAlive(pid)) {
        process.kill(
          process.platform === "win32" ? processGroupId : -processGroupId,
          "SIGKILL",
        );
      }
      if (retainedOwner !== undefined) {
        await retainedOwner.waitForExit();
        await retainedOwner.close();
      }
      await rm(registryDirectory, { force: true, recursive: true });
    }
  });

  test("appends cleanup diagnostics from nested already-started owners", async () => {
    const module = await import("../src/index.js") as unknown as {
      readonly usingOwnedProcess: <T>(
        owned: { close(): Promise<void> },
        run: () => Promise<T>,
      ) => Promise<T>;
    };
    const primaryError = new Error("direct owner primary failure") as Error & {
      cleanupDiagnostics?: readonly string[];
    };

    const failure = await module.usingOwnedProcess({
      async close() {
        throw new Error("outer owner cleanup failure");
      },
    }, async () => {
      return module.usingOwnedProcess({
        async close() {
          throw new Error("inner owner cleanup failure");
        },
      }, async () => {
        throw primaryError;
      });
    }).catch((error: unknown) => error);

    expect(failure).toBe(primaryError);
    expect(primaryError.cleanupDiagnostics).toEqual([
      "inner owner cleanup failure",
      "outer owner cleanup failure",
    ]);
  });

  test("preserves a primary failure across ordered cleanup operations", async () => {
    const module = await import("../src/index.js") as unknown as {
      readonly usingCleanup: <T>(
        run: () => Promise<T>,
        cleanups: readonly (() => Promise<void>)[],
      ) => Promise<T>;
    };
    const primaryError = new Error("operation failed") as Error & {
      cleanupDiagnostics?: readonly string[];
    };
    const cleanupOrder: string[] = [];

    const failure = await module.usingCleanup(async () => {
      throw primaryError;
    }, [
      async () => {
        cleanupOrder.push("proxy");
        throw new Error("proxy cleanup failed");
      },
      async () => {
        cleanupOrder.push("reverse");
        throw new Error("reverse cleanup failed");
      },
      async () => {
        cleanupOrder.push("temporary");
        throw new Error("temporary cleanup failed");
      },
    ]).catch((error: unknown) => error);

    expect(failure).toBe(primaryError);
    expect(cleanupOrder).toEqual(["proxy", "reverse", "temporary"]);
    expect(primaryError.cleanupDiagnostics).toEqual([
      "proxy cleanup failed",
      "reverse cleanup failed",
      "temporary cleanup failed",
    ]);
  });

  test("registers concurrent owners as separate atomic entries", async () => {
    const registryDirectory = await mkdtemp(join(tmpdir(), "reserbase-owned-concurrent-"));
    const environment = {
      ...process.env,
      [OWNED_PROCESS_REGISTRY_ENV]: registryDirectory,
    };
    const owners = await Promise.all([0, 1].map(() => startOwnedProcess({
      command: process.execPath,
      args: ["--eval", "setInterval(()=>{},1000)"],
      cwd: process.cwd(),
      environment,
      shutdownTimeoutMs: 100,
    })));

    try {
      expect((await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json"),
      )).toHaveLength(2);
      await Promise.all(owners.map((owned) => owned.close()));
      expect((await readdir(registryDirectory)).filter(
        (name) => name.endsWith(".json") || name.startsWith(".starting-"),
      )).toEqual([]);
      for (const owned of owners) {
        expect(await processIsAlive(owned.pid)).toBe(false);
        expect(await processGroupIsAlive(owned.processGroupId)).toBe(false);
      }
    } finally {
      await Promise.all(owners.map((owned) => owned.close().catch(() => undefined)));
      await rm(registryDirectory, { force: true, recursive: true });
    }
  });
});
