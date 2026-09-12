import {
  spawn,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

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

function signalChild(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
) {
  try {
    if (process.platform === "win32" || child.pid === undefined) {
      child.kill(signal);
    } else {
      process.kill(-child.pid, signal);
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

async function stopChild(
  child: ChildProcessWithoutNullStreams,
  exited: Promise<ChildExit>,
) {
  if (child.exitCode !== null || child.signalCode !== null) {
    await exited;
    return;
  }

  signalChild(child, "SIGTERM");
  let timeoutId: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolveTimeout) => {
    timeoutId = setTimeout(() => resolveTimeout("timeout"), 5_000);
    timeoutId.unref();
  });

  try {
    if (await Promise.race([
      exited.then(() => "exited" as const),
      timeout,
    ]) === "timeout") {
      signalChild(child, "SIGKILL");
      await exited;
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

async function waitUntilReady(
  origin: string,
  child: ChildProcessWithoutNullStreams,
  exited: Promise<ChildExit>,
  output: CommandOutput,
) {
  const deadline = Date.now() + 30_000;
  let lastFailure = "No readiness response was received";

  while (Date.now() < deadline) {
    const outcome = await Promise.race([
      fetch(`${origin}/api/reserbase/health`, {
        signal: AbortSignal.timeout(1_000),
      }).then(
        (response) => ({ kind: "response" as const, response }),
        (error: unknown) => ({ kind: "failure" as const, error }),
      ),
      exited.then(([code, signal]) => ({ kind: "exit" as const, code, signal })),
    ]);
    if (outcome.kind === "exit") {
      throw new Error(
        `Production host exited before readiness (code ${String(outcome.code)}, signal ${String(outcome.signal)}).\n${output.stdout}\n${output.stderr}`,
      );
    }
    if (outcome.kind === "response" && outcome.response.ok) {
      return;
    }
    lastFailure = outcome.kind === "response"
      ? `HTTP ${outcome.response.status}`
      : String(outcome.error);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }

  throw new Error(
    `Production host readiness timed out (${lastFailure}).\n${output.stdout}\n${output.stderr}`,
  );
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
  const child = spawn(
    "pnpm",
    ["start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: packageDirectory,
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: "1",
        RESERBASE_DATABASE_PATH: join(temporaryDirectory, "reference.sqlite"),
      },
      stdio: "pipe",
    },
  );
  const exited = observeExit(child);
  const output: CommandOutput = { stderr: "", stdout: "" };
  captureOutput(child, output);

  try {
    await waitUntilReady(origin, child, exited, output);
    const health = await fetch(`${origin}/api/reserbase/health`);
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
  } finally {
    await stopChild(child, exited);
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}, 60_000);
