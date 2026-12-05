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
  Stage21VerificationError,
  executeVerificationCommand,
  runStage21Verification,
} from "./verify-stage-2-1.mjs";

export const MINIMUM_RUNTIME_PUBLIC_PATHS = Object.freeze([
  "package.json",
  "packages/testing/package.json",
  "packages/testing/src/index.ts",
  "packages/testing/src/stage-2-1/readiness-matrix.ts",
  "packages/testing/test/stage-2-1-readiness.test.ts",
  "scripts/verify-stage-2-1.mjs",
  "scripts/verify-stage-2-1-minimum-runtime.mjs",
  "tests/stage-2-1-verification.test.ts",
]);

const forbiddenNames = new Set([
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

async function executeChecked(command, arguments_, cwd, environment = process.env) {
  const result = await executeVerificationCommand({
    arguments: arguments_,
    command,
    cwd,
    environment,
  });
  if (result.exitCode !== 0) {
    throw new Stage21VerificationError([
      `${command} ${arguments_.join(" ")} failed with exit code ${result.exitCode}.`,
      result.stdout,
      result.stderr,
    ].filter(Boolean).join("\n"), result.exitCode);
  }
  return result;
}

async function assertDisposableSource(path) {
  const violations = [];
  async function visit(directory, relativeDirectory = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = relativeDirectory === ""
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      if (
        forbiddenNames.has(entry.name)
        || entry.name.endsWith(".sqlite")
        || entry.name.endsWith(".sqlite-journal")
      ) {
        violations.push(relativePath);
        continue;
      }
      if (entry.isDirectory()) {
        await visit(join(directory, entry.name), relativePath);
      }
    }
  }
  await visit(path);
  if (violations.length > 0) {
    throw new Stage21VerificationError(
      `Disposable minimum-runtime source contains forbidden paths: ${violations.join(", ")}`,
    );
  }
}

export async function prepareMinimumRuntimeSource(options) {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "reserbase-m2-1-minimum-"));
  const archivePath = join(temporaryDirectory, "source.tar");
  const sourceDirectory = join(temporaryDirectory, "source");
  await mkdir(sourceDirectory);
  try {
    await executeChecked(
      "git",
      ["archive", "--format=tar", "--output", archivePath, "HEAD"],
      options.repositoryRoot,
      options.environment,
    );
    await executeChecked(
      "tar",
      ["-xf", archivePath, "-C", sourceDirectory],
      options.repositoryRoot,
      options.environment,
    );
    for (const relativePath of MINIMUM_RUNTIME_PUBLIC_PATHS) {
      const sourcePath = resolve(options.repositoryRoot, relativePath);
      await stat(sourcePath);
      const destinationPath = resolve(sourceDirectory, relativePath);
      await mkdir(dirname(destinationPath), { recursive: true });
      await cp(sourcePath, destinationPath, { force: true });
    }
    await rm(archivePath, { force: true });
    await assertDisposableSource(sourceDirectory);
    return Object.freeze({ sourceDirectory, temporaryDirectory });
  } catch (error) {
    await rm(temporaryDirectory, { force: true, recursive: true });
    throw error;
  }
}

function containerEnvironment(environment) {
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

export function minimumRuntimeDockerCommand(
  sourceDirectory,
  containerName,
  environment,
) {
  const containerScript = [
    "set -eu",
    "cp -a /source /workspace",
    "cd /workspace",
    "test \"$(node --version)\" = \"v22.24.0\"",
    "npm install --global pnpm@11.29.1",
    "test \"$(pnpm --version)\" = \"11.29.1\"",
    "node --version",
    "pnpm --version",
    "pnpm install --frozen-lockfile",
    "pnpm verify:stage-2-1:source",
  ].join("\n");
  return Object.freeze({
    label: "Run source-only verification in Node.js 22.24.0",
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
      "RESERBASE_MYSQL_HOST=host.docker.internal",
      "--env",
      "RESERBASE_POSTGRES_HOST=host.docker.internal",
      ...containerEnvironment(environment),
      "node:22.24.0-bookworm",
      "sh",
      "-euc",
      containerScript,
    ],
  });
}

async function removeContainer(containerName, repositoryRoot, environment) {
  await executeVerificationCommand({
    arguments: ["rm", "--force", containerName],
    command: "docker",
    cwd: repositoryRoot,
    environment,
  });
}

export async function verifyStage21MinimumRuntime(options = {}) {
  const repositoryRoot = options.repositoryRoot ?? resolve(import.meta.dirname, "..");
  const environment = { ...(options.environment ?? process.env) };
  const prepared = await prepareMinimumRuntimeSource({
    environment,
    repositoryRoot,
  });
  const containerName = `reserbase-m2-1-min-${randomBytes(12).toString("hex")}`;
  try {
    const evidence = await runStage21Verification({
      commands: [minimumRuntimeDockerCommand(
        prepared.sourceDirectory,
        containerName,
        environment,
      )],
      dependencies: options.dependencies,
      environment,
      repositoryRoot,
    });
    return Object.freeze({
      ...evidence,
      containerName,
      sourceDirectory: prepared.sourceDirectory,
    });
  } finally {
    await removeContainer(containerName, repositoryRoot, environment);
    await rm(prepared.temporaryDirectory, { force: true, recursive: true });
  }
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  verifyStage21MinimumRuntime().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof Stage21VerificationError
      ? error.exitCode
      : 1;
  });
}
