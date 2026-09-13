#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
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
}))).then(() => console.log("PostgreSQL and MySQL Stage 3 endpoints are reachable."));
`;

export const STAGE3_MINIMUM_OVERLAY_PATHS = Object.freeze([
  "package.json",
  "apps/reference-next/test/stage-3-production.test.ts",
  "packages/testing/src/index.ts",
  "packages/testing/src/stage-3/public-surface-matrix.ts",
  "packages/testing/test/stage-3-public-surface.test.ts",
  "scripts/verify-stage-3.mjs",
  "tests/stage-3-verification.test.ts",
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

export class Stage3VerificationError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "Stage3VerificationError";
    this.exitCode = exitCode;
  }
}

export function currentStage3Commands() {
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
      label: "Regenerate the public OpenAPI contract and SDK",
      command: "pnpm",
      arguments: ["generate:sdk"],
    },
    {
      label: "Reject generated public-contract drift",
      command: "git",
      arguments: [
        "diff",
        "--exit-code",
        "--",
        "packages/server/test/fixtures/openapi-v1.json",
        "packages/sdk/src/generated/v1.ts",
      ],
    },
    {
      label: "Run the complete Stage 3 source verification",
      command: "pnpm",
      arguments: ["verify:stage-3:source"],
    },
    {
      label: "Run the reference optimized production acceptance",
      command: "pnpm",
      arguments: ["test:stage-3:reference"],
    },
    {
      label: "Run maintained optimized browser acceptance",
      command: "pnpm",
      arguments: ["test:browser"],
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

export async function runStage3Commands(commands, options = {}) {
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
      process.stdout.write(`[Stage 3] ${command.label}\n`);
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
        label: command.label,
        durationMilliseconds: Date.now() - startedAt,
        exitCode: execution.exitCode,
        signal: execution.signal,
      }));
      if (execution.exitCode !== 0) {
        throw new Stage3VerificationError([
          `${command.label} failed with exit code ${execution.exitCode}.`,
          execution.signal === null ? "" : `Signal: ${execution.signal}.`,
          execution.stdout === "" ? "" : `stdout:\n${execution.stdout.trimEnd()}`,
          execution.stderr === "" ? "" : `stderr:\n${execution.stderr.trimEnd()}`,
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
    const hygieneError = new Stage3VerificationError(
      `Stage 3 verification changed repository state: ${changed}.`,
    );
    primaryError = primaryError === undefined
      ? hygieneError
      : new Stage3VerificationError(
          `${primaryError.message}\n${hygieneError.message}`,
          primaryError.exitCode ?? 1,
        );
  }
  if (interruptedBy !== undefined) {
    const interruptionError = new Stage3VerificationError(
      primaryError === undefined
        ? `Stage 3 verification was interrupted by ${interruptedBy}.`
        : `${primaryError.message}\nStage 3 verification was interrupted by ${interruptedBy}.`,
      interruptedBy === "SIGINT" ? 130 : 143,
    );
    primaryError = interruptionError;
  }
  if (primaryError !== undefined) {
    throw primaryError;
  }
  process.stdout.write(
    `[Stage 3] Repository hygiene remained byte-identical across ${evidence.length} commands.\n`,
  );
  return Object.freeze({ evidence: Object.freeze(evidence), hygiene });
}

async function executeChecked(command, arguments_, cwd, environment) {
  const execution = await executeVerificationCommand({
    arguments: arguments_,
    command,
    cwd,
    environment,
  });
  if (execution.exitCode !== 0) {
    throw new Stage3VerificationError([
      `${command} ${arguments_.join(" ")} failed with exit code ${execution.exitCode}.`,
      execution.stdout,
      execution.stderr,
    ].filter(Boolean).join("\n"), execution.exitCode);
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
        || entry.name.endsWith(".sqlite")
        || entry.name.endsWith(".sqlite-journal")
      ) {
        violations.push(relativePath);
      } else if (entry.isDirectory()) {
        await visit(join(directory, entry.name), relativePath);
      }
    }
  }
  await visit(sourceDirectory);
  if (violations.length > 0) {
    throw new Stage3VerificationError(
      `Minimum-runtime source contains forbidden paths: ${violations.join(", ")}.`,
    );
  }
}

async function prepareMinimumSource(environment) {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "reserbase-stage-3-minimum-"));
  const archivePath = join(temporaryDirectory, "source.tar");
  const sourceDirectory = join(temporaryDirectory, "source");
  await mkdir(sourceDirectory);
  try {
    await executeChecked(
      "git",
      ["archive", "--format=tar", "--output", archivePath, "HEAD"],
      repositoryRoot,
      environment,
    );
    await executeChecked(
      "tar",
      ["-xf", archivePath, "-C", sourceDirectory],
      repositoryRoot,
      environment,
    );
    for (const relativePath of STAGE3_MINIMUM_OVERLAY_PATHS) {
      const sourcePath = resolve(repositoryRoot, relativePath);
      await stat(sourcePath);
      const destinationPath = resolve(sourceDirectory, relativePath);
      await mkdir(dirname(destinationPath), { recursive: true });
      await cp(sourcePath, destinationPath, { force: true });
    }
    await rm(archivePath, { force: true });
    await assertMinimumSource(sourceDirectory);
    return { sourceDirectory, temporaryDirectory };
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
    "pnpm verify:stage-3:source",
  ].join("\n");
  return Object.freeze({
    label: "Run source-only Stage 3 verification on Node.js 22.13.0",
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

export async function verifyStage3MinimumRuntime(options = {}) {
  const environment = { ...process.env, ...(options.environment ?? {}) };
  const prepared = await prepareMinimumSource(environment);
  const containerName = `reserbase-stage-3-min-${randomBytes(12).toString("hex")}`;
  try {
    return await runStage3Commands([
      minimumCommand(prepared.sourceDirectory, containerName, environment),
    ], { environment, repositoryRoot });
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

export function verifyStage3CurrentRuntime(options = {}) {
  return runStage3Commands(
    options.commands ?? currentStage3Commands(),
    { environment: options.environment, repositoryRoot },
  );
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const minimum = process.argv.slice(2).includes("--minimum");
  const unexpected = process.argv.slice(2).filter((value) => value !== "--minimum");
  if (unexpected.length > 0) {
    process.stderr.write("Usage: node scripts/verify-stage-3.mjs [--minimum]\n");
    process.exitCode = 2;
  } else {
    (minimum ? verifyStage3MinimumRuntime() : verifyStage3CurrentRuntime())
      .catch((error) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = error instanceof Stage3VerificationError
          ? error.exitCode
          : 1;
      });
  }
}
