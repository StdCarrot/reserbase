#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const diagnosticTailLimit = 64 * 1024;
const databasePreflight = String.raw`
const net = require("node:net");
const targets = [
  ["PostgreSQL", process.env.RESERBASE_POSTGRES_HOST, process.env.RESERBASE_POSTGRES_PORT],
  ["MySQL", process.env.RESERBASE_MYSQL_HOST, process.env.RESERBASE_MYSQL_PORT],
];
Promise.all(targets.map(([name, host, port]) => new Promise((resolve, reject) => {
  if (!host || !port) return reject(new Error(name + " compatibility endpoint is not configured"));
  const socket = net.createConnection({ host, port: Number(port) });
  const timeout = setTimeout(() => socket.destroy(new Error(name + " compatibility endpoint timed out")), 5000);
  socket.once("connect", () => { clearTimeout(timeout); socket.end(); resolve(); });
  socket.once("error", reject);
}))).then(() => console.log("PostgreSQL and MySQL compatibility endpoints are reachable."));
`;

export class Stage21VerificationError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "Stage21VerificationError";
    this.exitCode = exitCode;
  }
}

function diagnosticTail(value) {
  return value.length <= diagnosticTailLimit
    ? value
    : `[diagnostic output truncated: ${value.length - diagnosticTailLimit} characters omitted]\n${value.slice(-diagnosticTailLimit)}`;
}

function normalizedEnvironment(environment) {
  return Object.fromEntries(
    Object.entries(environment).filter(([, value]) => value !== undefined),
  );
}

function signalProcess(child, signal) {
  if (child.pid === undefined) {
    return;
  }
  try {
    if (process.platform === "win32") {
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

export function executeVerificationCommand(request) {
  return new Promise((resolveResult) => {
    const child = spawn(request.command, request.arguments, {
      cwd: request.cwd,
      detached: process.platform !== "win32",
      env: normalizedEnvironment(request.environment),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    let interruptedBy = null;
    const abort = () => {
      interruptedBy = request.abortSignal?.reason === "SIGINT"
        ? "SIGINT"
        : "SIGTERM";
      signalProcess(child, interruptedBy);
    };
    request.abortSignal?.addEventListener("abort", abort, { once: true });
    child.stdout?.on("data", (chunk) => {
      const value = chunk.toString();
      stdout += value;
      request.onStdout?.(value);
    });
    child.stderr?.on("data", (chunk) => {
      const value = chunk.toString();
      stderr += value;
      request.onStderr?.(value);
    });
    child.once("error", (error) => {
      stderr += `${error.message}\n`;
    });
    child.once("close", (exitCode, signal) => {
      request.abortSignal?.removeEventListener("abort", abort);
      resolveResult({
        exitCode: exitCode ?? (interruptedBy === "SIGINT" ? 130 : 143),
        signal: signal ?? interruptedBy,
        stderr: diagnosticTail(stderr),
        stdout: diagnosticTail(stdout),
      });
    });
  });
}

function capture(command, arguments_, cwd, input) {
  return new Promise((resolveOutput, reject) => {
    const child = spawn(command, arguments_, {
      cwd,
      shell: false,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code !== 0) {
        reject(new Stage21VerificationError(
          `${command} ${arguments_.join(" ")} failed with code ${String(code)} and signal ${String(signal)}\n${Buffer.concat(stderr).toString()}`,
          code ?? 1,
        ));
        return;
      }
      resolveOutput(Buffer.concat(stdout));
    });
    if (input !== undefined) {
      child.stdin.end(input);
    }
  });
}

function splitNull(buffer) {
  return buffer.toString("utf8").split("\0").filter((value) => value !== "");
}

async function workingTreeObjectId(repositoryRoot, path, objectFormat) {
  const absolutePath = resolve(repositoryRoot, path);
  let bytes;
  try {
    const metadata = await lstat(absolutePath);
    bytes = metadata.isSymbolicLink()
      ? Buffer.from(await readlink(absolutePath))
      : await readFile(absolutePath);
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ENOENT"
    ) {
      return "DELETED";
    }
    throw error;
  }
  return createHash(objectFormat)
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

export async function captureRepositoryState(repositoryRoot) {
  const [trackedPathsOutput, trackedDiff, untrackedPaths, objectFormatOutput] =
    await Promise.all([
      capture("git", ["ls-files", "-z"], repositoryRoot),
      capture(
        "git",
        ["diff", "--binary", "--no-ext-diff", "HEAD", "--"],
        repositoryRoot,
      ),
      capture(
        "git",
        ["ls-files", "--others", "--exclude-standard", "-z"],
        repositoryRoot,
      ),
      capture("git", ["rev-parse", "--show-object-format"], repositoryRoot),
    ]);
  const objectFormat = objectFormatOutput.toString("utf8").trim();
  const trackedPaths = splitNull(trackedPathsOutput);
  const entries = await Promise.all(trackedPaths.map(async (path) => (
    `${await workingTreeObjectId(repositoryRoot, path, objectFormat)}\0${path}\0`
  )));
  return Object.freeze({
    trackedObjectIds: Buffer.from(entries.join("")),
    trackedDiff,
    untrackedPaths,
  });
}

function equalBytes(left, right) {
  return Buffer.from(left).equals(Buffer.from(right));
}

export function compareRepositoryStates(initial, final) {
  return Object.freeze({
    trackedObjectIds: equalBytes(initial.trackedObjectIds, final.trackedObjectIds),
    trackedDiff: equalBytes(initial.trackedDiff, final.trackedDiff),
    untrackedPaths: equalBytes(initial.untrackedPaths, final.untrackedPaths),
  });
}

function processSignals() {
  return {
    subscribe(listener) {
      const interrupt = () => listener("SIGINT");
      const terminate = () => listener("SIGTERM");
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
      return () => {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
      };
    },
  };
}

function defaultDependencies() {
  return {
    captureState: captureRepositoryState,
    execute: executeVerificationCommand,
    signals: processSignals(),
    writeStderr: (value) => process.stderr.write(value),
    writeStdout: (value) => process.stdout.write(value),
  };
}

export async function runStage21Verification(options) {
  const dependencies = options.dependencies ?? defaultDependencies();
  const repositoryRoot = options.repositoryRoot;
  const environment = { ...(options.environment ?? process.env) };
  const initial = await dependencies.captureState(repositoryRoot);
  let activeController;
  let interruptedBy;
  let primaryError;
  const commandEvidence = [];
  const unsubscribe = dependencies.signals.subscribe((signal) => {
    interruptedBy ??= signal;
    activeController?.abort(signal);
  });

  try {
    for (const command of options.commands) {
      const startedAt = Date.now();
      activeController = new AbortController();
      if (interruptedBy !== undefined) {
        activeController.abort(interruptedBy);
      }
      dependencies.writeStdout(`[Stage 2.1] ${command.label}\n`);
      const result = await dependencies.execute({
        abortSignal: activeController.signal,
        arguments: command.arguments,
        command: command.command,
        cwd: repositoryRoot,
        environment,
        onStderr: dependencies.writeStderr,
        onStdout: dependencies.writeStdout,
      });
      const durationMilliseconds = Date.now() - startedAt;
      commandEvidence.push(Object.freeze({
        label: command.label,
        durationMilliseconds,
        exitCode: result.exitCode,
        signal: result.signal,
      }));
      if (result.exitCode !== 0) {
        throw new Stage21VerificationError([
          `${command.label} failed with exit code ${result.exitCode}.`,
          result.signal === null ? "" : `Signal: ${result.signal}.`,
          result.stdout === "" ? "" : `stdout:\n${result.stdout.trimEnd()}`,
          result.stderr === "" ? "" : `stderr:\n${result.stderr.trimEnd()}`,
        ].filter(Boolean).join("\n"), result.exitCode);
      }
      if (interruptedBy !== undefined) {
        break;
      }
    }
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  } finally {
    activeController = undefined;
    unsubscribe();
  }

  const final = await dependencies.captureState(repositoryRoot);
  const hygiene = compareRepositoryStates(initial, final);
  if (!Object.values(hygiene).every(Boolean)) {
    const changed = Object.entries(hygiene)
      .filter(([, unchanged]) => !unchanged)
      .map(([name]) => name)
      .join(", ");
    const hygieneError = new Stage21VerificationError(
      `Stage 2.1 verification changed repository state: ${changed}.`,
    );
    primaryError = primaryError === undefined
      ? hygieneError
      : new Stage21VerificationError(`${primaryError.message}\n${hygieneError.message}`,
        primaryError.exitCode ?? 1);
  }
  if (interruptedBy !== undefined) {
    const exitCode = interruptedBy === "SIGINT" ? 130 : 143;
    primaryError = new Stage21VerificationError(
      primaryError === undefined
        ? `Stage 2.1 verification was interrupted by ${interruptedBy}.`
        : `${primaryError.message}\nStage 2.1 verification was interrupted by ${interruptedBy}.`,
      exitCode,
    );
  }
  if (primaryError !== undefined) {
    throw primaryError;
  }

  dependencies.writeStdout(
    `[Stage 2.1] Repository hygiene remained byte-identical across ${commandEvidence.length} commands.\n`,
  );
  return Object.freeze({
    commands: Object.freeze(commandEvidence),
    hygiene,
    initial,
    final,
  });
}

export function currentRuntimeCommands() {
  return Object.freeze([
    {
      label: "Require healthy PostgreSQL and MySQL endpoints",
      command: process.execPath,
      arguments: ["-e", databasePreflight],
    },
    { label: "Record Node.js version", command: process.execPath, arguments: ["--version"] },
    { label: "Record pnpm version", command: "pnpm", arguments: ["--version"] },
    { label: "Record agent-browser version", command: "agent-browser", arguments: ["--version"] },
    {
      label: "Run source-only Stage 2.1 verification",
      command: "pnpm",
      arguments: ["verify:stage-2-1:source"],
    },
    {
      label: "Build production browser hosts",
      command: "pnpm",
      arguments: ["build:browser-hosts"],
    },
    {
      label: "Run production browser smoke suites",
      command: "pnpm",
      arguments: ["test:browser"],
    },
  ]);
}

export async function verifyStage21CurrentRuntime(options = {}) {
  const repositoryRoot = options.repositoryRoot ?? resolve(import.meta.dirname, "..");
  return runStage21Verification({
    commands: options.commands ?? currentRuntimeCommands(),
    dependencies: options.dependencies,
    environment: options.environment,
    repositoryRoot,
  });
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  verifyStage21CurrentRuntime().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof Stage21VerificationError
      ? error.exitCode
      : 1;
  });
}
