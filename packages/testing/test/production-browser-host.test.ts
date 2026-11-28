import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test, vi } from "vitest";

import {
  startProductionHost,
  withProductionHost,
} from "../src/browser/production-host.js";
import { runAgentBrowserSmoke } from "../src/browser/agent-browser.js";
import * as ownedProcess from "../src/process/owned-process.js";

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

type NestedFixtureState = Readonly<{
  listenerPid: number;
  listenerProcessGroupId: number;
  outerPid: number;
  port: number;
}>;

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

function signalGroup(processGroupId: number, signal: NodeJS.Signals) {
  try {
    process.kill(
      process.platform === "win32" ? processGroupId : -processGroupId,
      signal,
    );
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

const buildCommand = Object.freeze({
  command: process.execPath,
  args: [
    "-e",
    "const fs=require('node:fs');fs.writeFileSync(process.env.RESERBASE_DATABASE_PATH,'');console.log('build-stdout');console.error('build-stderr')",
  ],
});

function startCommand(port: number) {
  return Object.freeze({
    command: process.execPath,
    args: [
      "-e",
      [
        "const http=require('node:http')",
        "const port=Number(process.env.PORT)",
        "const server=http.createServer((request,response)=>{",
        "if(request.url==='/api/reserbase/health/live'){response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({components:[{name:process.env.RESERBASE_HOST_SCENARIO+'-database',status:'available'}],publicOrigin:process.env.RESERBASE_PUBLIC_ORIGIN,keyConfigured:/^[a-z0-9_-]{43}$/i.test(process.env.RESERBASE_CREDENTIAL_PROTECTION_KEY??'')}));return}",
        "response.writeHead(404);response.end()})",
        "server.listen(port,'127.0.0.1',()=>{console.log('start-stdout');console.error('start-stderr')})",
        "process.on('SIGTERM',()=>server.close(()=>process.exit(0)))",
      ].join(";"),
    ],
  });
}

function signalIgnoringStartCommand() {
  return Object.freeze({
    command: process.execPath,
    args: [
      "-e",
      [
        "const http=require('node:http')",
        "const server=http.createServer((request,response)=>{",
        "if(request.url==='/api/reserbase/health/live'){response.writeHead(200);response.end('ok');return}",
        "response.writeHead(404);response.end()})",
        "server.listen(Number(process.env.PORT),'127.0.0.1')",
        "process.on('SIGTERM',()=>{})",
      ].join(";"),
    ],
  });
}

describe("production host harness", () => {
  test("builds and starts with an isolated SQLite path, namespace, and temporary port", async () => {
    const packageDirectory = await mkdtemp(join(tmpdir(), "reserbase-package-"));
    const temporaryDirectoryRoot = await mkdtemp(join(tmpdir(), "reserbase-host-root-"));

    try {
      const host = await startProductionHost({
        packageDirectory,
        scenario: "unit-host",
        buildCommand,
        startCommand: ({ port }) => startCommand(port),
        temporaryDirectoryRoot,
      });

      expect(host.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(host.port).toBeGreaterThan(0);
      expect(host.databasePath).toBe(join(
        host.temporaryDirectory,
        "unit-host.sqlite",
      ));
      expect(host.namespace).toBe("unit_host_");
      expect(await pathExists(host.databasePath)).toBe(true);
      expect(host.stdout).toContain("build-stdout");
      expect(host.stdout).toContain("start-stdout");
      expect(host.stderr).toContain("build-stderr");
      expect(host.stderr).toContain("start-stderr");
      await expect(fetch(`${host.origin}/api/reserbase/health/live`).then(
        (response) => response.json(),
      )).resolves.toEqual({
        components: [{ name: "unit-host-database", status: "available" }],
        publicOrigin: host.origin,
        keyConfigured: true,
      });

      const temporaryDirectory = host.temporaryDirectory;
      await host.close();
      await host.close();
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      await rm(packageDirectory, { force: true, recursive: true });
      await rm(temporaryDirectoryRoot, { force: true, recursive: true });
    }
  });

  test("tears down the server and temporary directory when the caller fails", async () => {
    const packageDirectory = await mkdtemp(join(tmpdir(), "reserbase-package-"));
    let temporaryDirectory = "";
    let pid = 0;
    let origin = "";
    const expectedFailure = new Error("expected caller failure");

    try {
      const failure = await withProductionHost({
        packageDirectory,
        scenario: "failure-host",
        buildCommand,
        shutdownTimeoutMs: 100,
        startCommand: () => signalIgnoringStartCommand(),
      }, async (host) => {
        temporaryDirectory = host.temporaryDirectory;
        pid = host.pid;
        origin = host.origin;
        throw expectedFailure;
      }).catch((error: unknown) => error);
      expect(failure).toBe(expectedFailure);
      expect(await processIsAlive(pid)).toBe(false);
      await expect(fetch(origin)).rejects.toThrow();
      expect(await pathExists(temporaryDirectory)).toBe(false);
    } finally {
      await rm(packageDirectory, { force: true, recursive: true });
    }
  });

  test("bounds readiness and reports captured process diagnostics", async () => {
    const packageDirectory = await mkdtemp(join(tmpdir(), "reserbase-package-"));
    const startedAt = Date.now();

    try {
      await expect(startProductionHost({
        packageDirectory,
        scenario: "timeout-host",
        buildCommand,
        startCommand: () => ({
          command: process.execPath,
          args: ["-e", "console.log('not-ready');console.error('start-failure')"],
        }),
        startupTimeoutMs: 500,
      })).rejects.toThrow(/exited before readiness[\s\S]*not-ready[\s\S]*start-failure/);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      await rm(packageDirectory, { force: true, recursive: true });
    }
  });

  test("closes a nested detached listener when readiness times out", async () => {
    const packageDirectory = await mkdtemp(join(tmpdir(), "reserbase-package-"));
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-host-timeout-"));
    const statePath = join(fixtureRoot, "state.json");
    const nestedFixture = resolve(
      import.meta.dirname,
      "../../../tests/fixtures/verification-process-child.mjs",
    );
    const delayedFixture = join(packageDirectory, "delayed-start.mjs");
    const releaseFixturePath = join(packageDirectory, "release-fixture");
    await writeFile(delayedFixture, `
      import { existsSync } from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      while (!existsSync(${JSON.stringify(releaseFixturePath)})) await delay(10);
      await delay(300);
      await import(${JSON.stringify(pathToFileURL(nestedFixture).href)});
    `);
    const startOwnedProcess = ownedProcess.startOwnedProcess;
    let state: NestedFixtureState | undefined;
    const startSpy = vi.spyOn(ownedProcess, "startOwnedProcess").mockImplementation(
      async (...args) => {
        const started = await startOwnedProcess(...args);
        if (args[0].args?.[0] !== delayedFixture) return started;
        const waitUntilReady: typeof started.waitUntilReady = async (...readiness) => {
          await writeFile(releaseFixturePath, "");
          // Start the HTTP deadline only after the test's descendant is registered.
          await started.waitUntilReady(() => started.stdout.includes("fixture-ready"), {
            description: "nested listener registration",
            timeoutMs: 5_000,
          });
          state = JSON.parse(await readFile(statePath, "utf8")) as NestedFixtureState;
          return started.waitUntilReady(...readiness);
        };
        return Object.create(started, {
          waitUntilReady: { value: waitUntilReady },
        }) as typeof started;
      },
    );
    try {
      const failure = await startProductionHost({
        packageDirectory,
        scenario: "nested-timeout-host",
        buildCommand,
        startCommand: ({ temporaryDirectory }) => ({
          command: process.execPath,
          args: [delayedFixture, statePath, temporaryDirectory, "wait", "0"],
        }),
        shutdownTimeoutMs: 100,
        startupTimeoutMs: 200,
        temporaryDirectoryRoot: fixtureRoot,
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toMatchObject({ message: expect.stringMatching(/readiness timed out/iu) });
      expect(failure).not.toHaveProperty("cleanupDiagnostics");
      if (state === undefined) throw new Error("Missing registered nested fixture");
      expect(await processIsAlive(state.outerPid)).toBe(false);
      expect(await processIsAlive(state.listenerPid)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${state.port}`)).rejects.toThrow();
      expect(await readdir(fixtureRoot)).toEqual(["state.json"]);
    } finally {
      startSpy.mockRestore();
      if (state !== undefined && await processIsAlive(state.listenerPid)) {
        signalGroup(state.listenerProcessGroupId, "SIGKILL");
      }
      await rm(packageDirectory, { force: true, recursive: true });
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }, 10_000);
});

async function createFakeAgentBrowser(directory: string) {
  const executable = join(directory, "agent-browser-fake.mjs");
  await writeFile(executable, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_AGENT_BROWSER_LOG, JSON.stringify({ args, input }) + "\\n");
if (args.includes("batch") && process.env.FAKE_AGENT_BROWSER_OBJECT_FAILURE_SECRET) {
  console.log(JSON.stringify({ success: false, error: process.env.FAKE_AGENT_BROWSER_OBJECT_FAILURE_SECRET }));
  process.exit(7);
}
if (args.includes("batch") && process.env.FAKE_AGENT_BROWSER_FAIL === "1") {
  console.error(process.env.FAKE_AGENT_BROWSER_FAIL_SECRET ?? "expected browser failure");
  process.exit(7);
}
if (args.includes("batch")) {
  const commands = JSON.parse(input);
  console.log(JSON.stringify(commands.map((command) => {
    if (command[0] === "snapshot") {
      return { command, success: true, data: { snapshot: "heading \\\"Expected host\\\" " + (process.env.FAKE_AGENT_BROWSER_SNAPSHOT_SECRET ?? "") } };
    }
    if (command[0] === "console") {
      return { command, success: true, data: { messages: process.env.FAKE_AGENT_BROWSER_CONSOLE_SECRET ? [{ text: process.env.FAKE_AGENT_BROWSER_CONSOLE_SECRET }] : [] } };
    }
    if (command[0] === "errors") {
      return { command, success: true, data: { errors: [] } };
    }
    if (command[0] === "eval" && process.env.FAKE_AGENT_BROWSER_DYNAMIC_SECRET) {
      return { command, success: true, result: { origin: "http://127.0.0.1", result: process.env.FAKE_AGENT_BROWSER_DYNAMIC_SECRET } };
    }
    if (command[0] === "cookies" && process.env.FAKE_AGENT_BROWSER_COOKIE_SECRET) {
      return { command, success: true, result: { cookies: [{ name: "__Host-reserbase_session", value: process.env.FAKE_AGENT_BROWSER_COOKIE_SECRET, secure: true, httpOnly: true, sameSite: "Lax", path: "/", expires: 1999999999 }] } };
    }
    return { command, success: true, data: { completed: true, privateValue: process.env.FAKE_AGENT_BROWSER_COMMAND_SECRET } };
  })));
} else {
  console.log(JSON.stringify({ success: true, data: { closed: true, privateValue: process.env.FAKE_AGENT_BROWSER_CLOSE_SECRET } }));
}
`);
  await chmod(executable, 0o755);
  return executable;
}

describe("agent-browser smoke wrapper", () => {
  test("uses an isolated JSON batch, localhost allowlist, diagnostics, and final close", async () => {
    const directory = await mkdtemp(join(tmpdir(), "reserbase-agent-browser-"));
    const logPath = join(directory, "commands.jsonl");

    try {
      const executable = await createFakeAgentBrowser(directory);
      const result = await runAgentBrowserSmoke({
        executable,
        origin: "http://127.0.0.1:43123",
        expectedSnapshotText: "Expected host",
        sessionPrefix: "unit",
        environment: { FAKE_AGENT_BROWSER_LOG: logPath },
      });
      const commands = (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as {
          args: string[];
          input: string;
        });

      expect(result.session).toMatch(/^unit-[0-9a-f-]{36}$/);
      expect(result.origin).toBe("http://127.0.0.1:43123");
      expect(result.close.value).toEqual({ success: true, data: { closed: true } });
      expect(commands).toHaveLength(2);
      expect(commands[0]?.args).toEqual([
        "--session",
        result.session,
        "--json",
        "--allowed-domains",
        "127.0.0.1",
        "batch",
        "--bail",
      ]);
      expect(JSON.parse(commands[0]?.input ?? "null")).toEqual([
        ["open", result.origin],
        ["snapshot"],
        ["console"],
        ["errors"],
      ]);
      expect(commands[1]?.args).toEqual([
        "--session",
        result.session,
        "--json",
        "--allowed-domains",
        "127.0.0.1",
        "close",
      ]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  test("closes after a nonzero batch and includes captured diagnostics", async () => {
    const directory = await mkdtemp(join(tmpdir(), "reserbase-agent-browser-"));
    const logPath = join(directory, "commands.jsonl");
    const failureSecret = "dynamic-recovery-code-in-failure";

    try {
      const executable = await createFakeAgentBrowser(directory);
      const failure = await runAgentBrowserSmoke({
        executable,
        origin: "http://127.0.0.1:43124",
        expectedSnapshotText: "Expected host",
        environment: {
          FAKE_AGENT_BROWSER_FAIL: "1",
          FAKE_AGENT_BROWSER_FAIL_SECRET: failureSecret,
          FAKE_AGENT_BROWSER_LOG: logPath,
        },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(
        /code 7[\s\S]*UNPARSEABLE_AGENT_BROWSER_OUTPUT_REDACTED[\s\S]*REDACTED_AGENT_BROWSER_STDERR/,
      );
      expect((failure as Error).message).not.toContain(failureSecret);
      const commands = (await readFile(logPath, "utf8")).trim().split("\n");
      expect(commands).toHaveLength(2);
      expect(commands[1]).toContain("close");
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  test("runs interaction commands before the final diagnostics", async () => {
    const directory = await mkdtemp(join(tmpdir(), "reserbase-agent-browser-"));
    const logPath = join(directory, "commands.jsonl");

    try {
      const executable = await createFakeAgentBrowser(directory);
      await runAgentBrowserSmoke({
        executable,
        origin: "http://127.0.0.1:43126",
        expectedSnapshotText: "Expected host",
        interactionCommands: [
          ["click", "[data-action=book]"],
          ["wait", "500"],
        ],
        environment: { FAKE_AGENT_BROWSER_LOG: logPath },
      });
      const first = JSON.parse(
        (await readFile(logPath, "utf8")).trim().split("\n")[0]!,
      ) as { input: string };
      expect(JSON.parse(first.input)).toEqual([
        ["open", "http://127.0.0.1:43126"],
        ["click", "[data-action=book]"],
        ["wait", "500"],
        ["snapshot"],
        ["console"],
        ["errors"],
      ]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  test("redacts secret markers and interaction credentials from evidence", async () => {
    const directory = await mkdtemp(join(tmpdir(), "reserbase-agent-browser-"));
    const logPath = join(directory, "commands.jsonl");
    const secret = "unique-browser-password-marker";
    const dynamicSecret = "dynamic-totp-or-recovery-marker";
    const cookieSecret = "dynamic-session-cookie-marker";
    const snapshotSecret = "dynamic-totp-seed-in-snapshot";
    const commandSecret = "dynamic-recovery-code-in-command-result";

    try {
      const executable = await createFakeAgentBrowser(directory);
      const result = await runAgentBrowserSmoke({
        executable,
        origin: "http://127.0.0.1:43127",
        expectedSnapshotText: "Expected host",
        interactionCommands: [
          ["fill", "input[name=password]", secret],
          ["open", "http://127.0.0.1:43127/consent?interaction=opaque-value"],
          ["eval", "readDynamicCredential()"],
          ["cookies", "get"],
        ],
        sensitiveValues: [secret],
        environment: {
          FAKE_AGENT_BROWSER_COOKIE_SECRET: cookieSecret,
          FAKE_AGENT_BROWSER_COMMAND_SECRET: commandSecret,
          FAKE_AGENT_BROWSER_DYNAMIC_SECRET: dynamicSecret,
          FAKE_AGENT_BROWSER_LOG: logPath,
          FAKE_AGENT_BROWSER_SNAPSHOT_SECRET: snapshotSecret,
        },
      });
      const serialized = JSON.stringify(result);

      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("opaque-value");
      expect(serialized).not.toContain(dynamicSecret);
      expect(serialized).not.toContain(cookieSecret);
      expect(serialized).not.toContain(snapshotSecret);
      expect(serialized).not.toContain(commandSecret);
      expect(serialized).toContain("[REDACTED]");
      expect(serialized).toContain("[REDACTED_EVAL_OUTPUT]");
      expect(serialized).toContain("[REDACTED_COOKIE_VALUE]");
      expect(serialized).toContain('"secure":true');
      expect(serialized).toContain('"httpOnly":true');
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  test("reports console failures without preserving dynamic console values", async () => {
    const directory = await mkdtemp(join(tmpdir(), "reserbase-agent-browser-"));
    const logPath = join(directory, "commands.jsonl");
    const consoleSecret = "dynamic-session-token-in-console";

    try {
      const executable = await createFakeAgentBrowser(directory);
      const failure = await runAgentBrowserSmoke({
        executable,
        origin: "http://127.0.0.1:43128",
        expectedSnapshotText: "Expected host",
        environment: {
          FAKE_AGENT_BROWSER_CONSOLE_SECRET: consoleSecret,
          FAKE_AGENT_BROWSER_LOG: logPath,
        },
      }).then(() => undefined, (error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("Browser console was not empty");
      expect((failure as Error).message).not.toContain(consoleSecret);
      expect((failure as Error).message).toContain('"redacted":true');
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  test("redacts valid non-array failure and close output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "reserbase-agent-browser-"));
    const logPath = join(directory, "commands.jsonl");
    const failureSecret = "dynamic-valid-json-failure-token";
    const closeSecret = "dynamic-close-session-token";

    try {
      const executable = await createFakeAgentBrowser(directory);
      const failure = await runAgentBrowserSmoke({
        executable,
        origin: "http://127.0.0.1:43129",
        expectedSnapshotText: "Expected host",
        environment: {
          FAKE_AGENT_BROWSER_CLOSE_SECRET: closeSecret,
          FAKE_AGENT_BROWSER_LOG: logPath,
          FAKE_AGENT_BROWSER_OBJECT_FAILURE_SECRET: failureSecret,
        },
      }).then(() => undefined, (error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).not.toContain(failureSecret);
      expect((failure as Error).message).not.toContain(closeSecret);

      const result = await runAgentBrowserSmoke({
        executable,
        origin: "http://127.0.0.1:43130",
        expectedSnapshotText: "Expected host",
        environment: {
          FAKE_AGENT_BROWSER_CLOSE_SECRET: closeSecret,
          FAKE_AGENT_BROWSER_LOG: logPath,
        },
      });
      expect(result.close.value).toEqual({
        data: { closed: true },
        success: true,
      });
      expect(JSON.stringify(result)).not.toContain(closeSecret);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  test("rejects a missing executable without attempting navigation", async () => {
    await expect(runAgentBrowserSmoke({
      executable: "/definitely-missing/agent-browser",
      origin: "http://127.0.0.1:43125",
      expectedSnapshotText: "Expected host",
    })).rejects.toThrow("agent-browser executable could not start");
  });
});
