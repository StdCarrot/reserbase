import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

export interface AgentBrowserSmokeOptions {
  readonly origin: string;
  readonly expectedSnapshotText: string;
  readonly interactionCommands?: readonly (readonly string[])[];
  readonly executable?: string;
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly sessionPrefix?: string;
  readonly sensitiveValues?: readonly string[];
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
    child.once("exit", (code, signal) => {
      resolve({
        args: Object.freeze([...args]),
        code,
        signal,
        stderr,
        stdout,
      });
    });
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

function redactText(value: string, sensitiveValues: readonly string[]) {
  let redacted = value;
  for (const sensitiveValue of sensitiveValues) {
    if (sensitiveValue.length > 0) {
      redacted = redacted.replaceAll(sensitiveValue, "[REDACTED]");
    }
  }
  return redacted.replace(
    /([?&](?:code|interaction)=)[^&#"\s]+/giu,
    "$1[REDACTED]",
  );
}

function redactValue(value: unknown, sensitiveValues: readonly string[]): unknown {
  if (typeof value === "string") return redactText(value, sensitiveValues);
  if (Array.isArray(value)) {
    return Object.freeze(value.map((entry) => redactValue(entry, sensitiveValues)));
  }
  if (typeof value !== "object" || value === null) return value;
  return Object.freeze(Object.fromEntries(Object.entries(value).map(
    ([key, child]) => [key, redactValue(child, sensitiveValues)],
  )));
}

function safeEvalEvidence(value: unknown) {
  if (
    typeof value !== "object"
    || value === null
    || Array.isArray(value)
  ) return undefined;
  const evidence = (value as { evidence?: unknown }).evidence;
  if (
    typeof evidence !== "object"
    || evidence === null
    || Array.isArray(evidence)
  ) return undefined;
  const candidate = evidence as Record<string, unknown>;
  if (
    typeof candidate.caseId !== "string"
    || !/^[A-Z0-9][A-Z0-9.-]{2,63}$/u.test(candidate.caseId)
    || typeof candidate.status !== "number"
    || !Number.isSafeInteger(candidate.status)
    || candidate.status < 100
    || candidate.status > 599
    || (
      candidate.credentialDigest !== undefined
      && (
        typeof candidate.credentialDigest !== "string"
        || !/^[a-f0-9]{64}$/u.test(candidate.credentialDigest)
      )
    )
  ) return undefined;
  return Object.freeze({
    evidence: Object.freeze({
      caseId: candidate.caseId,
      status: candidate.status,
      ...(candidate.credentialDigest === undefined
        ? {}
        : { credentialDigest: candidate.credentialDigest }),
    }),
  });
}

function redactCookieValues(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactCookieValues);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    key === "value" ? "[REDACTED_COOKIE_VALUE]" : redactCookieValues(child),
  ]));
}

function diagnosticSummary(value: unknown, keys: readonly string[]) {
  return hasDiagnosticEntries(value, keys)
    ? Object.freeze([Object.freeze({ redacted: true })])
    : Object.freeze([]);
}

function commandPayload(entry: Record<string, unknown>) {
  return entry.result ?? entry.data;
}

function redactCommandOutput(
  value: unknown,
  sensitiveValues: readonly string[],
  expectedSnapshotText: string | undefined,
) {
  if (!Array.isArray(value)) {
    if (typeof value !== "object" || value === null) {
      return "[REDACTED_COMMAND_OUTPUT]";
    }
    const record = value as Record<string, unknown>;
    const data = typeof record.data === "object"
      && record.data !== null
      && !Array.isArray(record.data)
      ? record.data as Record<string, unknown>
      : undefined;
    return Object.freeze({
      success: record.success === true,
      ...(record.error === null || record.error === undefined
        ? {}
        : { error: "Browser command failed; sensitive details were removed." }),
      ...(typeof data?.closed === "boolean"
        ? { data: Object.freeze({ closed: data.closed }) }
        : {}),
    });
  }
  return Object.freeze(value.map((rawEntry) => {
    if (
      typeof rawEntry !== "object"
      || rawEntry === null
      || Array.isArray(rawEntry)
    ) return "[REDACTED_COMMAND_OUTPUT]";
    const entry = rawEntry as Record<string, unknown>;
    const command = (rawEntry as { command?: unknown }).command;
    if (!Array.isArray(command) || typeof command[0] !== "string") {
      return Object.freeze({
        error: entry.error === null || entry.error === undefined
          ? null
          : "Browser command failed; sensitive details were removed.",
        success: entry.success === true,
      });
    }
    const payload = commandPayload(entry);
    let safeResult: unknown = Object.freeze({ completed: entry.success === true });
    if (command[0] === "cookies") {
      safeResult = redactCookieValues(payload);
    } else if (command[0] === "eval") {
      const evaluated = typeof payload === "object"
        && payload !== null
        && !Array.isArray(payload)
        && "result" in payload
        ? (payload as { result: unknown }).result
        : payload;
      safeResult = safeEvalEvidence(evaluated) ?? "[REDACTED_EVAL_OUTPUT]";
    } else if (command[0] === "snapshot") {
      safeResult = Object.freeze({
        expectedTextPresent: expectedSnapshotText !== undefined
          && JSON.stringify(payload).includes(expectedSnapshotText),
      });
    } else if (command[0] === "console") {
      safeResult = Object.freeze({
        messages: diagnosticSummary(payload, ["messages", "logs", "entries"]),
      });
    } else if (command[0] === "errors") {
      safeResult = Object.freeze({
        errors: diagnosticSummary(payload, ["errors", "pageErrors", "entries"]),
      });
    }
    return Object.freeze({
      command: redactValue(command, sensitiveValues),
      error: entry.error === null || entry.error === undefined
        ? null
        : "Browser command failed; sensitive details were removed.",
      result: safeResult,
      success: entry.success === true,
    });
  }));
}

function sanitizedCommand(
  command: CommandResult,
  sensitiveValues: readonly string[],
  expectedSnapshotText: string | undefined,
) {
  try {
    const value = redactCommandOutput(
      parseJson(command),
      sensitiveValues,
      expectedSnapshotText,
    );
    return Object.freeze({
      stdout: JSON.stringify(value),
      value,
    });
  } catch {
    return Object.freeze({
      stdout: "[UNPARSEABLE_AGENT_BROWSER_OUTPUT_REDACTED]",
      value: undefined,
    });
  }
}

function evidence(
  command: CommandResult,
  sensitiveValues: readonly string[] = [],
  expectedSnapshotText?: string,
): AgentBrowserCommandEvidence {
  const args = command.args.map((arg) => redactText(arg, sensitiveValues));
  const sanitized = sanitizedCommand(
    command,
    sensitiveValues,
    expectedSnapshotText,
  );
  const stderr = command.stderr.length === 0
    ? ""
    : "[REDACTED_AGENT_BROWSER_STDERR]";
  const stdout = sanitized.stdout;
  if (command.code !== 0) {
    throw new Error(
      `agent-browser failed with code ${String(command.code)} and signal ${String(command.signal)}\nargs: ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
  return Object.freeze({
    args: Object.freeze(args),
    stderr,
    stdout,
    value: sanitized.value,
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

function hasExpectedSnapshotText(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasExpectedSnapshotText);
  if (typeof value !== "object" || value === null) return false;
  for (const [key, child] of Object.entries(value)) {
    if (key === "expectedTextPresent" && child === true) return true;
    if (hasExpectedSnapshotText(child)) return true;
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
  const sensitiveValues = Object.freeze([...(options.sensitiveValues ?? [])]);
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
    const batch = evidence(
      batchResult,
      sensitiveValues,
      options.expectedSnapshotText,
    );
    const entries = batchEntries(batch.value, commands.length);
    const snapshot = entries.at(-3);
    const consoleOutput = entries.at(-2);
    const pageErrors = entries.at(-1);
    if (!hasExpectedSnapshotText(snapshot)) {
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
        return evidence(closeResult, sensitiveValues);
      },
    });
  } finally {
    closeResult = await runCommand(
      executable,
      [...sharedArgs, "close"],
      options.environment,
    );
    if (batchResult === undefined || batchResult.code === 0) {
      evidence(closeResult, sensitiveValues);
    }
  }
}
