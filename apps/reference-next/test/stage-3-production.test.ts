import {
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { prepareReferenceDatabase } from "./support/prepare-reference-database.js";

import {
  startOwnedProcess,
  usingOwnedProcess,
  type OwnedProcess,
} from "../../../packages/testing/src/process/owned-process.js";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));

type ChildExit = readonly [
  code: number | null,
  signal: NodeJS.Signals | null,
];

type CommandOutput = {
  stderr: string;
  stdout: string;
};

function observeExit(child: ChildProcessWithoutNullStreams): Promise<ChildExit> {
  return new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit([code, signal]));
  });
}

function captureOutput(child: ChildProcessWithoutNullStreams, output: CommandOutput) {
  child.stdout.on("data", (chunk: Buffer) => {
    output.stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output.stderr += chunk.toString();
  });
}

async function availablePort() {
  const server = createServer();

  return new Promise<number>((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("A temporary localhost port could not be allocated"));
        return;
      }
      server.close((error) => {
        if (error !== undefined) {
          reject(error);
          return;
        }
        resolvePort(address.port);
      });
    });
  });
}

async function waitUntilReady(
  origin: string,
  child: OwnedProcess,
) {
  let lastFailure = "No readiness response was received";
  try {
    await child.waitUntilReady(async (signal) => {
      try {
        const response = await fetch(`${origin}/api/reserbase/health/live`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
        });
        await response.body?.cancel();
        if (response.ok) return true;
        lastFailure = `HTTP ${response.status}`;
      } catch (error) {
        if (signal.aborted) throw error;
        lastFailure = String(error);
      }
      return false;
    }, {
      description: "reference production readiness",
      timeoutMs: 30_000,
    });
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} (${lastFailure}).\n${child.stdout}\n${child.stderr}`,
    );
  }
}

async function runAgentBrowser(
  origin: string,
  commands: readonly (readonly string[])[],
) {
  const session = `reserbase-reference-stage3-${randomUUID()}`;
  const sharedArgs = [
    "--session",
    session,
    "--json",
    "--allowed-domains",
    "127.0.0.1",
  ];

  const run = async (args: readonly string[], input?: string) => {
    const child = spawn("agent-browser", [...sharedArgs, ...args], {
      stdio: "pipe",
    });
    const output: CommandOutput = { stderr: "", stdout: "" };
    captureOutput(child, output);
    child.stdin.end(input);
    const [code, signal] = await observeExit(child);
    if (code !== 0) {
      throw new Error(
        `agent-browser failed (code ${String(code)}, signal ${String(signal)}).\n${output.stdout}\n${output.stderr}`,
      );
    }
    try {
      return JSON.parse(output.stdout) as unknown;
    } catch (error) {
      throw new Error(
        `agent-browser returned invalid JSON (${String(error)}).\n${output.stdout}\n${output.stderr}`,
      );
    }
  };

  try {
    return await run(["batch", "--bail"], JSON.stringify(commands));
  } finally {
    await run(["close"]);
  }
}

function hasDiagnosticEntries(value: unknown, keys: readonly string[]): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => hasDiagnosticEntries(entry, keys));
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  for (const [key, child] of Object.entries(value)) {
    if (keys.includes(key) && Array.isArray(child) && child.length > 0) {
      return true;
    }
    if (hasDiagnosticEntries(child, keys)) {
      return true;
    }
  }
  return false;
}

test("serves the localized Stage 3 administration surface in production", async () => {
  const temporaryDirectory = await mkdtemp(join(
    tmpdir(),
    "reserbase-reference-stage3-",
  ));
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const probeToken = randomBytes(32).toString("base64url");
  const databasePath = join(temporaryDirectory, "reference.sqlite");
  await prepareReferenceDatabase(databasePath);
  const child = await startOwnedProcess({
    args: ["start", "--hostname", "127.0.0.1", "--port", String(port)],
    command: "pnpm",
    cwd: packageDirectory,
    environment: {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: "1",
      RESERBASE_DATABASE_PATH: databasePath,
      RESERBASE_CREDENTIAL_PROTECTION_KEY: randomBytes(32).toString("base64url"),
      RESERBASE_OPERATIONAL_PROBE_TOKEN: probeToken,
    },
    listenerPaths: [origin],
    temporaryPaths: [temporaryDirectory],
  });

  await usingOwnedProcess(child, async () => {
    await waitUntilReady(origin, child);
    const health = await fetch(`${origin}/api/reserbase/health`, {
      headers: { authorization: `Bearer ${probeToken}` },
    });
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({
      components: [{ name: "reference-database", status: "available" }],
    });

    const result = await runAgentBrowser(origin, [
      ["open", origin],
      ["set", "headers", JSON.stringify({ "Accept-Language": "ko-KR" })],
      ["open", `${origin}/admin/reserbase`],
      ["snapshot"],
      ["console"],
      ["errors"],
    ]);
    expect(result).toBeInstanceOf(Array);
    const entries = result as unknown[];
    expect(entries).toHaveLength(6);
    expect(JSON.stringify(entries.at(-3))).toContain("Reserbase 관리");
    expect(hasDiagnosticEntries(
      entries.at(-2),
      ["messages", "logs", "entries"],
    )).toBe(false);
    expect(hasDiagnosticEntries(
      entries.at(-1),
      ["errors", "pageErrors", "entries"],
    )).toBe(false);
  });
}, 60_000);
