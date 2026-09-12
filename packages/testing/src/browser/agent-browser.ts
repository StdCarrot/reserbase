import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

export interface AgentBrowserSmokeOptions {
  readonly origin: string;
  readonly expectedSnapshotText: string;
  readonly interactionCommands?: readonly (readonly string[])[];
  readonly executable?: string;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly sessionPrefix?: string;
}

export interface AgentBrowserCommandEvidence {
  readonly args: readonly string[];
  readonly stderr: string;
  readonly stdout: string;
  readonly value: unknown;
}

export interface AgentBrowserSmokeEvidence {
  readonly session: string;
  readonly origin: string;
  readonly snapshot: unknown;
  readonly console: unknown;
  readonly pageErrors: unknown;
  readonly batch: AgentBrowserCommandEvidence;
  readonly close: AgentBrowserCommandEvidence;
}

type CommandResult = Readonly<{
  args: readonly string[];
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  stdout: string;
}>;

function executableFailure(
  executable: string,
  args: readonly string[],
  error: unknown,
) {
  return new Error(
    `agent-browser executable could not start: ${executable} ${args.join(" ")}\n${String(error)}`,
  );
}

async function runCommand(
  executable: string,
  args: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv> | undefined,
  input?: string,
): Promise<CommandResult> {
  const child = spawn(executable, [...args], {
    env: { ...process.env, ...environment },
    stdio: "pipe",
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  if (input === undefined) {
    child.stdin.end();
  } else {
    child.stdin.end(input);
  }

  return new Promise((resolve, reject) => {
    child.once("error", (error) => reject(executableFailure(
      executable,
      args,
      error,
    )));
    child.once("exit", (code, signal) => resolve({
      args: Object.freeze([...args]),
      code,
      signal,
      stderr,
      stdout,
    }));
  });
}

function parseJson(command: CommandResult) {
  try {
    return JSON.parse(command.stdout) as unknown;
  } catch (error) {
    throw new Error(
      `agent-browser returned invalid JSON (${String(error)})\nstdout:\n${command.stdout}\nstderr:\n${command.stderr}`,
    );
  }
}

function evidence(command: CommandResult): AgentBrowserCommandEvidence {
  if (command.code !== 0) {
    throw new Error(
      `agent-browser failed with code ${String(command.code)} and signal ${String(command.signal)}\nargs: ${command.args.join(" ")}\nstdout:\n${command.stdout}\nstderr:\n${command.stderr}`,
    );
  }
  return Object.freeze({
    args: command.args,
    stderr: command.stderr,
    stdout: command.stdout,
    value: parseJson(command),
  });
}

function batchEntries(value: unknown, expectedLength: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length !== expectedLength) {
    throw new Error(
      `agent-browser batch did not return ${expectedLength} JSON command results`,
    );
  }
  return value;
}

function hasDiagnosticEntries(value: unknown, keys: readonly string[]): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => hasDiagnosticEntries(entry, keys));
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  for (const [key, child] of Object.entries(value)) {
    if (keys.includes(key) && Array.isArray(child)) {
      return child.length > 0;
    }
    if (hasDiagnosticEntries(child, keys)) {
      return true;
    }
  }
  return false;
}

export async function runAgentBrowserSmoke(
  options: AgentBrowserSmokeOptions,
): Promise<AgentBrowserSmokeEvidence> {
  const parsedOrigin = new URL(options.origin);
  if (
    parsedOrigin.protocol !== "http:"
    || parsedOrigin.hostname !== "127.0.0.1"
    || parsedOrigin.pathname !== "/"
    || parsedOrigin.search !== ""
    || parsedOrigin.hash !== ""
  ) {
    throw new TypeError("agent-browser smoke origin must be a temporary 127.0.0.1 HTTP origin");
  }
  const executable = options.executable ?? "agent-browser";
  const session = `${options.sessionPrefix ?? "reserbase-smoke"}-${randomUUID()}`;
  const sharedArgs = [
    "--session",
    session,
    "--json",
    "--allowed-domains",
    parsedOrigin.hostname,
  ] as const;
  const commands = [
    ["open", options.origin],
    ...(options.interactionCommands ?? []),
    ["snapshot"],
    ["console"],
    ["errors"],
  ] as const;
  let batchResult: CommandResult | undefined;
  let closeResult: CommandResult | undefined;

  try {
    batchResult = await runCommand(
      executable,
      [...sharedArgs, "batch", "--bail"],
      options.environment,
      JSON.stringify(commands),
    );
    const batch = evidence(batchResult);
    const entries = batchEntries(batch.value, commands.length);
    const snapshot = entries.at(-3);
    const consoleOutput = entries.at(-2);
    const pageErrors = entries.at(-1);
    if (!JSON.stringify(snapshot).includes(options.expectedSnapshotText)) {
      throw new Error(
        `Accessibility snapshot did not contain ${JSON.stringify(options.expectedSnapshotText)}\n${batch.stdout}`,
      );
    }
    if (hasDiagnosticEntries(consoleOutput, ["messages", "logs", "entries"])) {
      throw new Error(`Browser console was not empty\n${JSON.stringify(consoleOutput)}`);
    }
    if (hasDiagnosticEntries(pageErrors, ["errors", "pageErrors", "entries"])) {
      throw new Error(`Browser page errors were not empty\n${JSON.stringify(pageErrors)}`);
    }

    return Object.freeze({
      session,
      origin: options.origin,
      snapshot,
      console: consoleOutput,
      pageErrors,
      batch,
      get close() {
        if (closeResult === undefined) {
          throw new Error("agent-browser close evidence is not available");
        }
        return evidence(closeResult);
      },
    });
  } finally {
    closeResult = await runCommand(
      executable,
      [...sharedArgs, "close"],
      options.environment,
    );
    if (batchResult === undefined || batchResult.code === 0) {
      evidence(closeResult);
    }
  }
}
