#!/usr/bin/env node

import { createHash, randomBytes } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  captureRepositoryState,
  compareRepositoryStates,
  executeVerificationCommand,
} from "./verify-stage-2-1.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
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
}))).then(() => console.log("PostgreSQL and MySQL Stage 4 endpoints are reachable."));
`;

export const STAGE4_MINIMUM_OVERLAY_PATHS = Object.freeze([
  "examples/academy/src/public-operations.ts",
  "examples/museum/src/public-operations.ts",
  "examples/salon/src/public-operations.ts",
  "packages/auth/test/default-credentials.integration.test.ts",
  "packages/auth/test/exchange-credentials.integration.test.ts",
  "packages/testing/src/index.ts",
  "packages/testing/src/stage-4/identity-calendar-matrix.ts",
  "packages/testing/test/stage-4-identity-calendar.test.ts",
  "packages/typeorm/test/migration-matrix.integration.test.ts",
  "scripts/verify-stage-4.mjs",
  "tests/stage-4-verification.test.ts",
]);

const forbiddenMinimumNames = new Set([
  ".agent-browser",
  ".git",
  ".next",
  ".open-next",
  "AGENTS.md",
  "ai-docs",
  "coverage",
  "dist",
  "node_modules",
]);
const forbiddenDependencyNames = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "package.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);
const databaseFilePattern = /\.(?:db|sqlite)(?:-(?:journal|shm|wal))?$/u;
const localInstructionPattern = /^(?:AGENTS|CLAUDE|GEMINI)\.md$/iu;

export class Stage4VerificationError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "Stage4VerificationError";
    this.exitCode = exitCode;
  }
}

export function currentStage4Commands() {
  return Object.freeze([
    {
      label: "Require healthy PostgreSQL and MySQL endpoints",
      command: process.execPath,
      arguments: ["-e", databasePreflight],
    },
    {
      label: "Record Node.js version",
      command: process.execPath,
      arguments: ["--version"],
    },
    {
      label: "Record pnpm version",
      command: "pnpm",
      arguments: ["--version"],
    },
    {
      label: "Record agent-browser version",
      command: "agent-browser",
      arguments: ["--version"],
    },
    {
      label: "Run complete serialized Stage 4 source verification",
      command: "pnpm",
      arguments: ["verify:stage-4:source"],
    },
    {
      label: "Run optimized Stage 4 interaction browser acceptance",
      command: "pnpm",
      arguments: ["test:stage-4:browser"],
    },
  ]);
}

function signalSubscription(listener) {
  const interrupt = () => listener("SIGINT");
  const terminate = () => listener("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  return () => {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  };
}

export async function runStage4Commands(commands, options = {}) {
  const root = options.repositoryRoot ?? repositoryRoot;
  const environment = { ...process.env, ...(options.environment ?? {}) };
  const initial = await captureRepositoryState(root);
  const evidence = [];
  let controller;
  let interruptedBy;
  let primaryError;
  const unsubscribe = signalSubscription((signal) => {
    interruptedBy ??= signal;
    controller?.abort(signal);
  });

  try {
    for (const command of commands) {
      process.stdout.write(`[Stage 4] ${command.label}\n`);
      const startedAt = Date.now();
      controller = new AbortController();
      if (interruptedBy !== undefined) controller.abort(interruptedBy);
      const execution = await executeVerificationCommand({
        abortSignal: controller.signal,
        arguments: command.arguments,
        command: command.command,
        cwd: root,
        environment,
        onStderr: (value) => process.stderr.write(value),
        onStdout: (value) => process.stdout.write(value),
      });
      controller = undefined;
      evidence.push(Object.freeze({
        durationMilliseconds: Date.now() - startedAt,
        exitCode: execution.exitCode,
        label: command.label,
        signal: execution.signal,
      }));
      if (execution.exitCode !== 0) {
        throw new Stage4VerificationError([
          `${command.label} failed with exit code ${execution.exitCode}.`,
          execution.signal === null ? "" : `Signal: ${execution.signal}.`,
          execution.stdout === ""
            ? ""
            : `stdout:\n${execution.stdout.trimEnd()}`,
          execution.stderr === ""
            ? ""
            : `stderr:\n${execution.stderr.trimEnd()}`,
        ].filter(Boolean).join("\n"), execution.exitCode);
      }
    }
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  } finally {
    controller = undefined;
    unsubscribe();
  }

  const final = await captureRepositoryState(root);
  const hygiene = compareRepositoryStates(initial, final);
  if (!Object.values(hygiene).every(Boolean)) {
    const changed = Object.entries(hygiene)
      .filter(([, unchanged]) => !unchanged)
      .map(([name]) => name)
      .join(", ");
    const hygieneError = new Stage4VerificationError(
      `Stage 4 verification changed repository state: ${changed}.`,
    );
    primaryError = primaryError === undefined
      ? hygieneError
      : new Stage4VerificationError(
          `${primaryError.message}\n${hygieneError.message}`,
          primaryError.exitCode ?? 1,
        );
  }
  if (interruptedBy !== undefined) {
    primaryError = new Stage4VerificationError(
      primaryError === undefined
        ? `Stage 4 verification was interrupted by ${interruptedBy}.`
        : `${primaryError.message}\nStage 4 verification was interrupted by ${interruptedBy}.`,
      interruptedBy === "SIGINT" ? 130 : 143,
    );
  }
  if (primaryError !== undefined) throw primaryError;

  process.stdout.write(
    `[Stage 4] Repository hygiene remained byte-identical across ${
      evidence.length
    } commands.\n`,
  );
  return Object.freeze({
    evidence: Object.freeze(evidence),
    hygiene,
  });
}

async function executeChecked(command, arguments_, cwd, environment) {
  const execution = await executeVerificationCommand({
    arguments: arguments_,
    command,
    cwd,
    environment,
  });
  if (execution.exitCode !== 0) {
    throw new Stage4VerificationError([
      `${command} ${arguments_.join(" ")} failed with exit code ${execution.exitCode}.`,
      execution.stdout,
      execution.stderr,
    ].filter(Boolean).join("\n"), execution.exitCode);
  }
  return execution;
}

export function validateStage4MinimumOverlayPaths(paths) {
  const seen = new Set();
  const validated = [];
  for (const relativePath of paths) {
    const segments = relativePath.split("/");
    const name = segments.at(-1) ?? "";
    const forbidden = (
      relativePath === ""
      || relativePath.startsWith("/")
      || relativePath.includes("\\")
      || segments.some((segment) => (
        segment === ""
        || segment === "."
        || segment === ".."
        || forbiddenMinimumNames.has(segment)
        || segment === "generated"
      ))
      || forbiddenDependencyNames.has(name)
      || localInstructionPattern.test(name)
      || databaseFilePattern.test(name)
    );
    if (forbidden) {
      throw new Stage4VerificationError(
        `Minimum-runtime overlay contains forbidden path: ${relativePath}.`,
      );
    }
    if (seen.has(relativePath)) {
      throw new Stage4VerificationError(
        `Minimum-runtime overlay contains duplicate path: ${relativePath}.`,
      );
    }
    seen.add(relativePath);
    validated.push(relativePath);
  }
  return Object.freeze(validated);
}

async function trackedDiffPaths(root, environment) {
  const execution = await executeChecked(
    "git",
    ["diff", "--name-only", "--diff-filter=ACDMRTUXB", "-z", "HEAD", "--"],
    root,
    environment,
  );
  return execution.stdout.split("\0").filter(Boolean).sort();
}

function assertOverlayMatchesTrackedDiff(overlayPaths, trackedPaths) {
  const overlay = [...overlayPaths].sort();
  const tracked = [...trackedPaths].sort();
  const overlaySet = new Set(overlay);
  const trackedSet = new Set(tracked);
  const missing = tracked.filter((path) => !overlaySet.has(path));
  const unexpected = overlay.filter((path) => !trackedSet.has(path));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Stage4VerificationError([
      "Minimum-runtime overlay manifest must equal the complete tracked diff.",
      missing.length === 0
        ? ""
        : `Tracked diff paths missing from overlay manifest: ${missing.join(", ")}.`,
      unexpected.length === 0
        ? ""
        : `Overlay manifest paths absent from tracked diff: ${unexpected.join(", ")}.`,
    ].filter(Boolean).join("\n"));
  }
}

async function assertMinimumSource(sourceDirectory) {
  const violations = [];
  async function visit(directory, relativeDirectory = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = relativeDirectory === ""
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      if (
        forbiddenMinimumNames.has(entry.name)
        || databaseFilePattern.test(entry.name)
      ) {
        violations.push(relativePath);
      } else if (entry.isDirectory()) {
        await visit(join(directory, entry.name), relativePath);
      }
    }
  }
  await visit(sourceDirectory);
  if (violations.length > 0) {
    throw new Stage4VerificationError(
      `Minimum-runtime source contains forbidden paths: ${violations.join(", ")}.`,
    );
  }
}

async function minimumSourceDigest(sourceDirectory) {
  const hash = createHash("sha256");
  async function visit(directory, relativeDirectory = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name
      ? -1
      : left.name > right.name
        ? 1
        : 0);
    for (const entry of entries) {
      const relativePath = relativeDirectory === ""
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        hash.update(`directory\0${relativePath}\0`);
        await visit(absolutePath, relativePath);
      } else if (entry.isFile()) {
        const contents = await readFile(absolutePath);
        hash.update(`file\0${relativePath}\0${contents.byteLength}\0`);
        hash.update(contents);
      } else if (entry.isSymbolicLink()) {
        const target = await readlink(absolutePath);
        hash.update(`symlink\0${relativePath}\0${target}\0`);
      } else {
        const metadata = await lstat(absolutePath);
        throw new Stage4VerificationError(
          `Minimum-runtime source contains unsupported entry ${relativePath} (${metadata.mode}).`,
        );
      }
    }
  }
  await visit(sourceDirectory);
  return hash.digest("hex");
}

export async function prepareStage4MinimumSource(options = {}) {
  const root = options.repositoryRoot ?? repositoryRoot;
  const environment = { ...process.env, ...(options.environment ?? {}) };
  const trackedPaths = await trackedDiffPaths(root, environment);
  const overlayPaths = validateStage4MinimumOverlayPaths(
    options.overlayPaths
      ?? (trackedPaths.length === 0 ? [] : STAGE4_MINIMUM_OVERLAY_PATHS),
  );
  assertOverlayMatchesTrackedDiff(overlayPaths, trackedPaths);
  const temporaryDirectory = await mkdtemp(
    join(tmpdir(), "reserbase-stage-4-minimum-"),
  );
  const archivePath = join(temporaryDirectory, "source.tar");
  const sourceDirectory = join(temporaryDirectory, "source");
  await mkdir(sourceDirectory);
  try {
    await executeChecked(
      "git",
      ["archive", "--format=tar", "--output", archivePath, "HEAD"],
      root,
      environment,
    );
    await executeChecked(
      "tar",
      ["-xf", archivePath, "-C", sourceDirectory],
      root,
      environment,
    );
    for (const relativePath of overlayPaths) {
      const sourcePath = resolve(root, relativePath);
      const sourceMetadata = await lstat(sourcePath);
      if (!sourceMetadata.isFile()) {
        throw new Stage4VerificationError(
          `Minimum-runtime overlay source must be a regular file: ${relativePath}.`,
        );
      }
      const destinationPath = resolve(sourceDirectory, relativePath);
      await mkdir(dirname(destinationPath), { recursive: true });
      await rm(destinationPath, { force: true });
      await cp(sourcePath, destinationPath, {
        errorOnExist: true,
        force: false,
      });
    }
    await rm(archivePath, { force: true });
    await assertMinimumSource(sourceDirectory);
    const sourceDigest = await minimumSourceDigest(sourceDirectory);
    return Object.freeze({ sourceDigest, sourceDirectory, temporaryDirectory });
  } catch (error) {
    await rm(temporaryDirectory, { force: true, recursive: true });
    throw error;
  }
}

function forwardedDatabaseEnvironment(environment) {
  const names = [
    "RESERBASE_MYSQL_ADMIN_DATABASE",
    "RESERBASE_MYSQL_PASSWORD",
    "RESERBASE_MYSQL_PORT",
    "RESERBASE_MYSQL_USER",
    "RESERBASE_POSTGRES_ADMIN_DATABASE",
    "RESERBASE_POSTGRES_PASSWORD",
    "RESERBASE_POSTGRES_PORT",
    "RESERBASE_POSTGRES_USER",
  ];
  return names.flatMap((name) => environment[name] === undefined
    ? []
    : ["--env", `${name}=${environment[name]}`]);
}

function minimumCommand(sourceDirectory, containerName, environment) {
  const sourceVerification = [
    "set -eu",
    "cp -a /source /workspace",
    "cd /workspace",
    "npm install --global pnpm@10.34.5",
    "test \"$(node --version)\" = \"v22.13.0\"",
    "test \"$(pnpm --version)\" = \"10.34.5\"",
    "pnpm install --frozen-lockfile",
    "pnpm verify:stage-4:source",
  ].join("\n");
  return Object.freeze({
    label: "Run source-only Stage 4 verification on Node.js 22.13.0",
    command: "docker",
    arguments: [
      "run",
      "--rm",
      "--name",
      containerName,
      "--add-host",
      "host.docker.internal:host-gateway",
      "--volume",
      `${sourceDirectory}:/source:ro`,
      "--env",
      "NEXT_TELEMETRY_DISABLED=1",
      "--env",
      "RESERBASE_MYSQL_HOST=host.docker.internal",
      "--env",
      "RESERBASE_POSTGRES_HOST=host.docker.internal",
      ...forwardedDatabaseEnvironment(environment),
      "node:22.13.0-bookworm",
      "sh",
      "-euc",
      sourceVerification,
    ],
  });
}

export async function verifyStage4MinimumRuntime(options = {}) {
  const environment = { ...process.env, ...(options.environment ?? {}) };
  const prepared = await prepareStage4MinimumSource({
    environment,
    repositoryRoot,
  });
  const containerName =
    `reserbase-stage-4-min-${randomBytes(12).toString("hex")}`;
  try {
    process.stdout.write(
      `[Stage 4] Minimum-runtime source SHA-256: ${prepared.sourceDigest}.\n`,
    );
    const result = await runStage4Commands([
      minimumCommand(prepared.sourceDirectory, containerName, environment),
    ], { environment, repositoryRoot });
    return Object.freeze({ ...result, sourceDigest: prepared.sourceDigest });
  } finally {
    await executeVerificationCommand({
      arguments: ["rm", "--force", containerName],
      command: "docker",
      cwd: repositoryRoot,
      environment,
    });
    await rm(prepared.temporaryDirectory, { force: true, recursive: true });
  }
}

export function verifyStage4CurrentRuntime(options = {}) {
  return runStage4Commands(
    options.commands ?? currentStage4Commands(),
    { environment: options.environment, repositoryRoot },
  );
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const minimum = process.argv.slice(2).includes("--minimum");
  const unexpected = process.argv.slice(2)
    .filter((value) => value !== "--minimum");
  if (unexpected.length > 0) {
    process.stderr.write("Usage: node scripts/verify-stage-4.mjs [--minimum]\n");
    process.exitCode = 2;
  } else {
    (minimum
      ? verifyStage4MinimumRuntime()
      : verifyStage4CurrentRuntime())
      .catch((error) => {
        process.stderr.write(
          `${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exitCode = error instanceof Stage4VerificationError
          ? error.exitCode
          : 1;
      });
  }
}
