import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ProductionHostCommand {
  readonly command: string;
  readonly args?: readonly string[];
}

export interface ProductionHostContext {
  readonly databasePath: string;
  readonly namespace: string;
  readonly origin: string;
  readonly port: number;
  readonly temporaryDirectory: string;
}

export interface ProductionHostOptions {
  readonly packageDirectory: string | URL;
  readonly scenario: string;
  readonly buildCommand?: ProductionHostCommand;
  readonly startCommand?: (
    context: ProductionHostContext,
  ) => ProductionHostCommand;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly readinessPath?: string;
  readonly startupTimeoutMs?: number;
  readonly temporaryDirectoryRoot?: string;
}

export interface ProductionHost {
  readonly databasePath: string;
  readonly namespace: string;
  readonly origin: string;
  readonly port: number;
  readonly temporaryDirectory: string;
  readonly stdout: string;
  readonly stderr: string;
  close(): Promise<void>;
}

type ChildExit = Readonly<{
  code: number | null;
  error?: Error;
  signal: NodeJS.Signals | null;
}>;

type CommandOutput = {
  stderr: string;
  stdout: string;
};

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const READINESS_POLL_INTERVAL_MS = 50;
const SHUTDOWN_TIMEOUT_MS = 5_000;

function commandText(command: ProductionHostCommand) {
  return [command.command, ...(command.args ?? [])].join(" ");
}

function spawnCommand(
  command: ProductionHostCommand,
  options: SpawnOptionsWithoutStdio,
) {
  return spawn(command.command, [...(command.args ?? [])], {
    ...options,
    detached: process.platform !== "win32",
    stdio: "pipe",
  });
}

function observeExit(child: ChildProcessWithoutNullStreams): Promise<ChildExit> {
  return new Promise((resolveExit) => {
    child.once("error", (error) => resolveExit({
      code: null,
      error,
      signal: null,
    }));
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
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

function diagnosticMessage(
  prefix: string,
  command: ProductionHostCommand,
  output: CommandOutput,
) {
  return `${prefix}: ${commandText(command)}\nstdout:\n${output.stdout}\nstderr:\n${output.stderr}`;
}

async function runBuild(
  command: ProductionHostCommand,
  cwd: string,
  env: NodeJS.ProcessEnv,
  output: CommandOutput,
) {
  const child = spawnCommand(command, { cwd, env });
  captureOutput(child, output);

  let exit: ChildExit;
  try {
    exit = await observeExit(child);
  } catch (error) {
    throw new Error(diagnosticMessage(
      `Production build could not start (${String(error)})`,
      command,
      output,
    ));
  }

  if (exit.code !== 0) {
    throw new Error(diagnosticMessage(
      exit.error === undefined
        ? `Production build failed with code ${String(exit.code)} and signal ${String(exit.signal)}`
        : `Production build could not start (${exit.error.message})`,
      command,
      output,
    ));
  }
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
    timeoutId = setTimeout(() => resolveTimeout("timeout"), SHUTDOWN_TIMEOUT_MS);
    timeoutId.unref();
  });

  try {
    const outcome = await Promise.race([
      exited.then(() => "exited" as const),
      timeout,
    ]);
    if (outcome === "timeout") {
      signalChild(child, "SIGKILL");
      await exited;
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

function delay(milliseconds: number) {
  return new Promise<void>((resolveDelay) => {
    const timeout = setTimeout(resolveDelay, milliseconds);
    timeout.unref();
  });
}

async function waitUntilReady(
  child: ChildProcessWithoutNullStreams,
  exited: Promise<ChildExit>,
  context: ProductionHostContext,
  readinessPath: string,
  startupTimeoutMs: number,
  command: ProductionHostCommand,
  output: CommandOutput,
) {
  const deadline = Date.now() + startupTimeoutMs;
  let lastFailure = "No readiness response was received";

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const exit = await exited;
      throw new Error(diagnosticMessage(
        `Production host exited before readiness with code ${String(exit.code)} and signal ${String(exit.signal)}`,
        command,
        output,
      ));
    }

    const remaining = Math.max(1, deadline - Date.now());
    const outcome = await Promise.race([
      fetch(`${context.origin}${readinessPath}`, {
        signal: AbortSignal.timeout(Math.min(1_000, remaining)),
      }).then(
        (response) => ({ kind: "response" as const, response }),
        (error: unknown) => ({ kind: "failure" as const, error }),
      ),
      exited.then((exit) => ({ kind: "exit" as const, exit })),
    ]);
    if (outcome.kind === "exit") {
      throw new Error(diagnosticMessage(
        outcome.exit.error === undefined
          ? `Production host exited before readiness with code ${String(outcome.exit.code)} and signal ${String(outcome.exit.signal)}`
          : `Production host could not start (${outcome.exit.error.message})`,
        command,
        output,
      ));
    }
    if (outcome.kind === "response" && outcome.response.ok) {
      return;
    }
    if (outcome.kind === "response") {
      lastFailure = `Readiness returned HTTP ${outcome.response.status}`;
    } else {
      lastFailure = outcome.error instanceof Error
        ? outcome.error.message
        : String(outcome.error);
    }

    const pollDelayMs = deadline - Date.now();
    if (pollDelayMs > 0) {
      await delay(Math.min(READINESS_POLL_INTERVAL_MS, pollDelayMs));
    }
  }

  throw new Error(diagnosticMessage(
    `Production host readiness timed out after ${startupTimeoutMs}ms (${lastFailure})`,
    command,
    output,
  ));
}

function validateScenario(value: string) {
  if (!/^[a-z][a-z0-9-]*$/.test(value)) {
    throw new TypeError("Production host scenario must be a lowercase identifier");
  }
  return value;
}

export async function startProductionHost(
  options: ProductionHostOptions,
): Promise<ProductionHost> {
  const scenario = validateScenario(options.scenario);
  const packageDirectory = resolve(
    options.packageDirectory instanceof URL
      ? fileURLToPath(options.packageDirectory)
      : options.packageDirectory,
  );
  const temporaryDirectory = await mkdtemp(join(
    options.temporaryDirectoryRoot ?? tmpdir(),
    `reserbase-${scenario}-`,
  ));
  const databasePath = join(temporaryDirectory, `${scenario}.sqlite`);
  const namespace = `${scenario.replaceAll("-", "_")}_`;
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  const context = Object.freeze({
    databasePath,
    namespace,
    origin,
    port,
    temporaryDirectory,
  });
  const environment = {
    ...process.env,
    ...options.environment,
    NEXT_TELEMETRY_DISABLED: "1",
    PORT: String(port),
    RESERBASE_DATABASE_NAMESPACE: namespace,
    RESERBASE_DATABASE_PATH: databasePath,
    RESERBASE_HOST_SCENARIO: scenario,
    RESERBASE_PUBLIC_ORIGIN:
      options.environment?.RESERBASE_PUBLIC_ORIGIN ?? origin,
  };
  const buildCommand = options.buildCommand ?? {
    command: "pnpm",
    args: ["build"],
  };
  const startCommand = options.startCommand?.(context) ?? {
    command: "pnpm",
    args: ["start", "--hostname", "127.0.0.1", "--port", String(port)],
  };
  const output: CommandOutput = { stderr: "", stdout: "" };
  let child: ChildProcessWithoutNullStreams | undefined;
  let exited: Promise<ChildExit> | undefined;
  let closed = false;

  const close = async () => {
    if (closed) {
      return;
    }
    closed = true;
    if (child !== undefined && exited !== undefined) {
      await stopChild(child, exited);
    }
    await rm(temporaryDirectory, { force: true, recursive: true });
  };

  try {
    await runBuild(buildCommand, packageDirectory, environment, output);
    child = spawnCommand(startCommand, {
      cwd: packageDirectory,
      env: environment,
    });
    captureOutput(child, output);
    exited = observeExit(child);
    await waitUntilReady(
      child,
      exited,
      context,
      options.readinessPath ?? "/api/reserbase/health",
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      startCommand,
      output,
    );

    return Object.freeze({
      ...context,
      get stdout() {
        return output.stdout;
      },
      get stderr() {
        return output.stderr;
      },
      close,
    });
  } catch (error) {
    await close();
    throw error;
  }
}

export async function withProductionHost<T>(
  options: ProductionHostOptions,
  run: (host: ProductionHost) => Promise<T>,
): Promise<T> {
  const host = await startProductionHost(options);
  try {
    return await run(host);
  } finally {
    await host.close();
  }
}
