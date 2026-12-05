#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repositoryRoot = resolve(import.meta.dirname, "..");
const minimumNodeVersion = "22.24.0";
const pnpmVersion = "11.29.1";
const postgresMemoryLimit = "384m";
const mysqlMemoryLimit = "512m";
const minimumNodeMemoryLimit = "1152m";

export const STAGE_5_1_REQUIRED_REFERENCE_TEST_FILES = Object.freeze([
  "test/operation-composition.test.ts",
  "test/delivery-administration.test.ts",
  "test/payment-callback-route.test.ts",
  "test/administration.test.ts",
]);

export const STAGE_5_2_REQUIRED_REFERENCE_TEST_FILES = Object.freeze([
  ...STAGE_5_1_REQUIRED_REFERENCE_TEST_FILES,
  "test/booking-test-window.test.ts",
  "test/public-api.test.ts",
  "test/production-server.test.ts",
  "test/oauth-endpoints.test.ts",
  "test/auth-browser.test.ts",
  "test/shared-auth-persistence.test.ts",
]);

export const STAGE_5_1_REQUIRED_BROWSER_CASE_IDS = Object.freeze([
  "WAITLIST-PROMOTE",
  "NOTIFICATION-PUT",
  "NOTIFICATION-DISABLE",
  "WEBHOOK-CREATE",
  "WEBHOOK-READ-SECRET-SAFE",
  "WEBHOOK-INSPECT",
  "WEBHOOK-ROTATE",
  "WEBHOOK-ROTATE-SECRET-SAFE",
  "WEBHOOK-TEST",
  "WEBHOOK-DISABLE",
  "PAYMENT-RECONCILE",
  "REFUND-RECONCILE",
  "PROVIDER-STATE",
  "DEAD-LETTER-REPLAY",
  "READ-ONLY-WEBHOOK",
  "READ-ONLY-NOTIFICATION",
  "READ-ONLY-PAYMENT-FILTERED",
  "READ-ONLY-DEAD-LETTER",
]);

function run(label, command, arguments_, options = {}) {
  process.stdout.write(`[Stage 5] ${label}\n`);
  execFileSync(command, arguments_, {
    cwd: options.cwd ?? repositoryRoot,
    env: options.environment ?? process.env,
    stdio: options.stdio ?? "inherit",
  });
}

function output(command, arguments_, options = {}) {
  return execFileSync(command, arguments_, {
    cwd: repositoryRoot,
    env: options.environment ?? process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function availablePort() {
  const server = createServer();
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Stage 5 database port allocation failed."));
        return;
      }
      server.close((error) => (
        error === undefined ? resolvePort(address.port) : reject(error)
      ));
    });
  });
}

function composeContainerIds(composeArguments, environment) {
  try {
    return output(
      "docker",
      [...composeArguments, "ps", "--all", "--quiet"],
      { environment },
    ).split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function anyContainerOom(containerIds) {
  return containerIds.some((containerId) => inspectOom(containerId));
}

async function withCompatibilityDatabases(label, callback) {
  const postgresPort = await availablePort();
  let mysqlPort = await availablePort();
  while (mysqlPort === postgresPort) mysqlPort = await availablePort();
  const projectName = `reserbase-stage5-full-${randomBytes(10).toString("hex")}`;
  const composeArguments = [
    "compose",
    "--file",
    "compose.compatibility.yaml",
    "--project-name",
    projectName,
  ];
  const environment = {
    ...process.env,
    RESERBASE_POSTGRES_PORT: String(postgresPort),
    RESERBASE_MYSQL_PORT: String(mysqlPort),
    RESERBASE_POSTGRES_MEMORY_LIMIT: postgresMemoryLimit,
    RESERBASE_MYSQL_MEMORY_LIMIT: mysqlMemoryLimit,
  };
  let failure;
  try {
    run(label, "docker", [
      ...composeArguments,
      "up",
      "--detach",
      "--wait",
      "postgres",
      "mysql",
    ], { environment });
    return await callback(environment);
  } catch (error) {
    failure = error;
    if (anyContainerOom(composeContainerIds(composeArguments, environment))) {
      throw new Error(
        "Stage 5 compatibility databases were OOM-killed within the fixed 2 GiB total limit.",
        { cause: error },
      );
    }
    throw error;
  } finally {
    try {
      run("Remove compatibility databases, volumes, and network", "docker", [
        ...composeArguments,
        "down",
        "--volumes",
        "--remove-orphans",
      ], { environment });
    } catch (cleanupError) {
      if (failure === undefined) throw cleanupError;
    }
  }
}

function referenceTests() {
  run(
    "Verify reference composition, protocols, and administration",
    "pnpm",
    [
      "--dir",
      "apps/reference-next",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.config.ts",
      ...STAGE_5_2_REQUIRED_REFERENCE_TEST_FILES,
      "--no-file-parallelism",
    ],
  );
}

function verifyMinimumSource() {
  run("Run source-only workspace verification", "pnpm", ["verify"]);
  referenceTests();
}

async function verifyCurrent() {
  await withCompatibilityDatabases(
    "Start bounded compatibility databases for the complete workspace suite",
    async (environment) => {
      run("Run current-runtime workspace verification", "pnpm", ["verify"], {
        environment,
      });
    },
  );
  run("Build the production reference host", "pnpm", [
    "--filter",
    "@reserbase/reference-next",
    "build",
  ]);
  referenceTests();
  run("Verify delivery administration with agent-browser", "pnpm", [
    "test:stage-5:browser",
  ]);
  run("Run PostgreSQL Stage 5 matrix in one database container", "node", [
    "scripts/run-stage-5-dialect-verification.mjs",
    "--dialect",
    "postgres",
  ]);
  run("Run MySQL Stage 5 matrix after PostgreSQL cleanup", "node", [
    "scripts/run-stage-5-dialect-verification.mjs",
    "--dialect",
    "mysql",
  ]);
}

function inspectOom(containerName) {
  try {
    return output("docker", [
      "inspect",
      "--format",
      "{{.State.OOMKilled}}",
      containerName,
    ]) === "true";
  } catch {
    return false;
  }
}

export function minimumStage5Command(
  sourceDirectory,
  containerName,
  databaseEnvironment,
) {
  const command = [
    "set -eu",
    "cp -a /source /workspace",
    "cd /workspace",
    `npm install --global pnpm@${pnpmVersion}`,
    `test \"$(node --version)\" = \"v${minimumNodeVersion}\"`,
    `test \"$(pnpm --version)\" = \"${pnpmVersion}\"`,
    "pnpm install --frozen-lockfile",
    "pnpm verify:stage-5 --minimum-source",
  ].join("\n");
  return Object.freeze({
    label: `Run clean source on Node.js ${minimumNodeVersion} within the 2 GiB total limit`,
    command: "docker",
    arguments: [
      "run",
      "--name",
      containerName,
      "--memory",
      minimumNodeMemoryLimit,
      "--add-host",
      "host.docker.internal:host-gateway",
      "--volume",
      `${sourceDirectory}:/source:ro`,
      "--env",
      "NEXT_TELEMETRY_DISABLED=1",
      "--env",
      "RESERBASE_STAGE4_2_SOURCE_ROOT=/source",
      "--env",
      "RESERBASE_POSTGRES_HOST=host.docker.internal",
      "--env",
      `RESERBASE_POSTGRES_PORT=${databaseEnvironment.RESERBASE_POSTGRES_PORT}`,
      "--env",
      "RESERBASE_MYSQL_HOST=host.docker.internal",
      "--env",
      `RESERBASE_MYSQL_PORT=${databaseEnvironment.RESERBASE_MYSQL_PORT}`,
      `node:${minimumNodeVersion}-bookworm`,
      "sh",
      "-euc",
      command,
    ],
  });
}

async function verifyMinimum() {
  const status = output("git", [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  if (status !== "") {
    throw new Error("Stage 5 minimum-runtime verification requires a clean committed tree.");
  }
  const commit = output("git", ["rev-parse", "HEAD"]);
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "reserbase-stage-5-minimum-"));
  const archive = join(temporaryDirectory, "source.tar");
  const sourceDirectory = join(temporaryDirectory, "source");
  const containerName = `reserbase-stage-5-min-${randomBytes(10).toString("hex")}`;
  await mkdir(sourceDirectory);
  try {
    run("Archive the exact committed source", "git", [
      "archive",
      "--format=tar",
      "--output",
      archive,
      commit,
    ]);
    run("Extract the clean minimum-runtime source", "tar", [
      "-xf",
      archive,
      "-C",
      sourceDirectory,
    ]);
    await withCompatibilityDatabases(
      "Start bounded compatibility databases for the minimum-runtime suite",
      async (databaseEnvironment) => {
        let failure;
        try {
          const minimumCommand = minimumStage5Command(
            sourceDirectory,
            containerName,
            databaseEnvironment,
          );
          run(
            minimumCommand.label,
            minimumCommand.command,
            minimumCommand.arguments,
          );
        } catch (error) {
          failure = error;
          if (inspectOom(containerName)) {
            throw new Error(
              "Stage 5 minimum-runtime container was OOM-killed within the fixed 2 GiB total limit; this environment cannot establish the minimum-runtime gate.",
              { cause: error },
            );
          }
          throw error;
        } finally {
          try {
            run("Remove the minimum-runtime container", "docker", [
              "rm",
              "--force",
              containerName,
            ]);
          } catch (cleanupError) {
            if (failure === undefined) throw cleanupError;
          }
        }
      },
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const arguments_ = process.argv.slice(2);
  const execution = arguments_.length === 0
    ? Promise.resolve().then(verifyCurrent)
    : arguments_.length === 1 && arguments_[0] === "--minimum"
      ? verifyMinimum()
      : arguments_.length === 1 && arguments_[0] === "--minimum-source"
        ? Promise.resolve().then(verifyMinimumSource)
        : Promise.reject(new Error(
            "Usage: node scripts/verify-stage-5.mjs [--minimum|--minimum-source]",
          ));
  execution.catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
