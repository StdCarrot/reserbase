import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import {
  startProductionHost,
  withProductionHost,
} from "../src/browser/production-host.js";
import { runAgentBrowserSmoke } from "../src/browser/agent-browser.js";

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
        "if(request.url==='/api/reserbase/health'){response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({components:[{name:process.env.RESERBASE_HOST_SCENARIO+'-database',status:'available'}]}));return}",
        "response.writeHead(404);response.end()})",
        "server.listen(port,'127.0.0.1',()=>{console.log('start-stdout');console.error('start-stderr')})",
        "process.on('SIGTERM',()=>server.close(()=>process.exit(0)))",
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
      await expect(fetch(`${host.origin}/api/reserbase/health`).then(
        (response) => response.json(),
      )).resolves.toEqual({
        components: [{ name: "unit-host-database", status: "available" }],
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

    try {
      await expect(withProductionHost({
        packageDirectory,
        scenario: "failure-host",
        buildCommand,
        startCommand: ({ port }) => startCommand(port),
      }, async (host) => {
        temporaryDirectory = host.temporaryDirectory;
        throw new Error("expected caller failure");
      })).rejects.toThrow("expected caller failure");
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
});

async function createFakeAgentBrowser(directory: string) {
  const executable = join(directory, "agent-browser-fake.mjs");
  await writeFile(executable, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_AGENT_BROWSER_LOG, JSON.stringify({ args, input }) + "\\n");
if (args.includes("batch") && process.env.FAKE_AGENT_BROWSER_FAIL === "1") {
  console.error("expected browser failure");
  process.exit(7);
}
if (args.includes("batch")) {
  const commands = JSON.parse(input);
  console.log(JSON.stringify(commands.map((command) => {
    if (command[0] === "snapshot") {
      return { success: true, data: { snapshot: "heading \\\"Expected host\\\"" } };
    }
    if (command[0] === "console") {
      return { command, success: true, data: { messages: [] } };
    }
    if (command[0] === "errors") {
      return { command, success: true, data: { errors: [] } };
    }
    return { command, success: true, data: { completed: true } };
  })));
} else {
  console.log(JSON.stringify({ success: true, data: { closed: true } }));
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

    try {
      const executable = await createFakeAgentBrowser(directory);
      await expect(runAgentBrowserSmoke({
        executable,
        origin: "http://127.0.0.1:43124",
        expectedSnapshotText: "Expected host",
        environment: {
          FAKE_AGENT_BROWSER_FAIL: "1",
          FAKE_AGENT_BROWSER_LOG: logPath,
        },
      })).rejects.toThrow(/code 7[\s\S]*expected browser failure/);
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

  test("rejects a missing executable without attempting navigation", async () => {
    await expect(runAgentBrowserSmoke({
      executable: "/definitely-missing/agent-browser",
      origin: "http://127.0.0.1:43125",
      expectedSnapshotText: "Expected host",
    })).rejects.toThrow("agent-browser executable could not start");
  });
});
