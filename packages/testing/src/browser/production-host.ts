import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  attachOwnedProcessCleanupDiagnostics,
  startOwnedProcess,
  type OwnedProcess,
} from "../process/owned-process.js";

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
  readonly prepare?: (context: ProductionHostContext) => Promise<void>;
  readonly startCommand?: (
    context: ProductionHostContext,
  ) => ProductionHostCommand;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly readinessPath?: string;
  readonly shutdownTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly temporaryDirectoryRoot?: string;
}

export interface ProductionHost {
  readonly databasePath: string;
  readonly namespace: string;
  readonly origin: string;
  readonly pid: number;
  readonly port: number;
  readonly processGroupId: number;
  readonly temporaryDirectory: string;
  readonly stdout: string;
  readonly stderr: string;
  close(): Promise<void>;
}

type CommandOutput = {
  stderr: string;
  stdout: string;
};

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const READINESS_POLL_INTERVAL_MS = 50;
const OUTPUT_LIMIT = 64 * 1_024;

function commandText(command: ProductionHostCommand) {
  return [command.command, ...(command.args ?? [])].join(" ");
}

function appendBounded(current: string, value: string) {
  const combined = current + value;
  if (combined.length <= OUTPUT_LIMIT) return combined;
  const omitted = combined.length - OUTPUT_LIMIT;
  return `[diagnostic output truncated: ${omitted} characters omitted]\n${combined.slice(-OUTPUT_LIMIT)}`;
}

function appendProcessOutput(output: CommandOutput, owned: OwnedProcess) {
  output.stdout = appendBounded(output.stdout, owned.stdout);
  output.stderr = appendBounded(output.stderr, owned.stderr);
}

function currentOutput(output: CommandOutput, owned?: OwnedProcess) {
  return owned === undefined
    ? output
    : {
        stderr: appendBounded(output.stderr, owned.stderr),
        stdout: appendBounded(output.stdout, owned.stdout),
      };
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
  shutdownTimeoutMs?: number,
) {
  const owned = await startOwnedProcess({
    args: command.args,
    command: command.command,
    cwd,
    environment: env,
    shutdownTimeoutMs,
  });
  const exit = await owned.waitForExit();
  appendProcessOutput(output, owned);
  let primaryError: Error | undefined;
  if (exit.code !== 0) {
    primaryError = new Error(diagnosticMessage(
      exit.error === undefined
        ? `Production build failed with code ${String(exit.code)} and signal ${String(exit.signal)}`
        : `Production build could not start (${exit.error.message})`,
      command,
      output,
    ));
  }
  try {
    await owned.close();
  } catch (cleanupError) {
    if (primaryError === undefined) throw cleanupError;
    attachOwnedProcessCleanupDiagnostics(primaryError, cleanupError);
  }
  if (primaryError !== undefined) throw primaryError;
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
  owned: OwnedProcess,
  context: ProductionHostContext,
  readinessPath: string,
  startupTimeoutMs: number,
  command: ProductionHostCommand,
  output: CommandOutput,
) {
  let lastFailure = "No readiness response was received";
  try {
    await owned.waitUntilReady(async (signal) => {
      try {
        const response = await fetch(`${context.origin}${readinessPath}`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
        });
        await response.body?.cancel();
        if (response.ok) return true;
        lastFailure = `Readiness returned HTTP ${response.status}`;
      } catch (error) {
        if (signal.aborted) throw error;
        lastFailure = error instanceof Error ? error.message : String(error);
      }
      return false;
    }, {
      description: lastFailure,
      pollIntervalMs: READINESS_POLL_INTERVAL_MS,
      timeoutMs: startupTimeoutMs,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/exited before readiness/iu.test(message)) {
      const exit = await owned.waitForExit();
      throw new Error(diagnosticMessage(
        exit.error === undefined
          ? `Production host exited before readiness with code ${String(exit.code)} and signal ${String(exit.signal)}`
          : `Production host could not start (${exit.error.message})`,
        command,
        currentOutput(output, owned),
      ));
    }
    if (/readiness timed out/iu.test(message)) {
      throw new Error(diagnosticMessage(
        `Production host readiness timed out after ${startupTimeoutMs}ms (${lastFailure})`,
        command,
        currentOutput(output, owned),
      ));
    }
    throw error;
  }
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
    RESERBASE_CREDENTIAL_PROTECTION_KEY: options.environment?.RESERBASE_CREDENTIAL_PROTECTION_KEY
      ?? process.env.RESERBASE_CREDENTIAL_PROTECTION_KEY
      ?? randomBytes(32).toString("base64url"),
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
  let owned: OwnedProcess | undefined;
  let closePromise: Promise<void> | undefined;

  const close = () => {
    closePromise ??= (async () => {
      if (owned === undefined) {
        await rm(temporaryDirectory, { force: true, recursive: true });
        return;
      }
      try {
        await owned.close();
      } finally {
        appendProcessOutput(output, owned);
        owned = undefined;
      }
    })();
    return closePromise;
  };

  try {
    await runBuild(
      buildCommand,
      packageDirectory,
      environment,
      output,
      options.shutdownTimeoutMs,
    );
    await options.prepare?.(context);
    owned = await startOwnedProcess({
      args: startCommand.args,
      command: startCommand.command,
      cwd: packageDirectory,
      environment,
      listenerPaths: [origin],
      shutdownTimeoutMs: options.shutdownTimeoutMs,
      temporaryPaths: [temporaryDirectory],
    });
    await waitUntilReady(
      owned,
      context,
      options.readinessPath ?? "/api/reserbase/health/live",
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      startCommand,
      output,
    );

    const hostPid = owned.pid;
    const hostProcessGroupId = owned.processGroupId;
    return Object.freeze({
      ...context,
      pid: hostPid,
      processGroupId: hostProcessGroupId,
      get stdout() {
        return currentOutput(output, owned).stdout;
      },
      get stderr() {
        return currentOutput(output, owned).stderr;
      },
      close,
    });
  } catch (error) {
    const primaryError = error instanceof Error ? error : new Error(String(error));
    try {
      await close();
    } catch (cleanupError) {
      attachOwnedProcessCleanupDiagnostics(primaryError, cleanupError);
    }
    throw primaryError;
  }
}

export async function withProductionHost<T>(
  options: ProductionHostOptions,
  run: (host: ProductionHost) => Promise<T>,
): Promise<T> {
  const host = await startProductionHost(options);
  let result: T | undefined;
  let primaryError: Error | undefined;
  try {
    result = await run(host);
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  }
  try {
    await host.close();
  } catch (cleanupError) {
    if (primaryError === undefined) throw cleanupError;
    attachOwnedProcessCleanupDiagnostics(primaryError, cleanupError);
  }
  if (primaryError !== undefined) throw primaryError;
  return result as T;
}
