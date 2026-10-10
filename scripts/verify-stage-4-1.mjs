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
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  captureRepositoryState,
  compareRepositoryStates,
} from "./verify-stage-2-1.mjs";
import { executeVerificationCommand } from "./verification-process.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const minimumNodeVersion = "22.13.0";
const pnpmVersion = "10.34.5";
const stage4BaselineCommit = "fe780218c25a083e06976a3bdb2d2d357564d248";
export const STAGE41_IMPLEMENTATION_TASK_COMMITS = Object.freeze([
  Object.freeze({
    commit: "a6418f248df1c1a59ad227638cbb199d2fab31d3",
    subject: "feat(server): complete reference operation composition",
  }),
  Object.freeze({
    commit: "32db4c107c03b654c9f567b6458b0d3659a55e45",
    subject: "fix(auth): apply live oauth configuration",
  }),
  Object.freeze({
    commit: "5aaf8d0b48f6bd18799ff4a675dfd20ddfd15cbc",
    subject: "test(auth): verify interaction browser flows",
  }),
  Object.freeze({
    commit: "9e08309b776b9169a326f802abbbfd0f57d6c2b6",
    subject: "test(caldav): verify client and database matrix",
  }),
  Object.freeze({
    commit: "9e70c9480ad58bcf2f183d7a63b35414f0d1323a",
    subject: "test: stabilize stage 4 evidence",
  }),
]);
const taskSubjects = Object.freeze(
  STAGE41_IMPLEMENTATION_TASK_COMMITS.map(({ subject }) => subject),
);
const closureSubject = "test: close stage 4.1 acceptance";
const databasePreflight = String.raw`
const net = require("node:net");
const targets = [
  ["PostgreSQL", process.env.RESERBASE_POSTGRES_HOST, process.env.RESERBASE_POSTGRES_PORT],
  ["MySQL", process.env.RESERBASE_MYSQL_HOST, process.env.RESERBASE_MYSQL_PORT],
];
Promise.all(targets.map(([name, host, port]) => new Promise((resolve, reject) => {
  if (!host || !port) return reject(new Error(name + " Stage 4.1 endpoint is not configured"));
  const socket = net.createConnection({ host, port: Number(port) });
  const timeout = setTimeout(() => socket.destroy(new Error(name + " Stage 4.1 endpoint timed out")), 5000);
  socket.once("connect", () => { clearTimeout(timeout); socket.end(); resolve(); });
  socket.once("error", reject);
}))).then(() => console.log("PostgreSQL and MySQL Stage 4.1 endpoints are reachable."));
`;

export const STAGE41_MINIMUM_OVERLAY_PATHS = Object.freeze([
  "package.json",
  "packages/testing/src/index.ts",
  "packages/testing/src/stage-4-1/identity-calendar-closure-matrix.ts",
  "packages/testing/test/stage-4-1-identity-calendar-closure.test.ts",
  "scripts/verify-stage-4-1.mjs",
  "tests/stage-4-verification.test.ts",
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
const forbiddenDependencyNames = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);
const localInstructionPattern = /^(?:AGENTS|CLAUDE|GEMINI)\.md$/iu;
const databaseFilePattern = /\.(?:db|sqlite)(?:-(?:journal|shm|wal))?$/u;

export class Stage41VerificationError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "Stage41VerificationError";
    this.exitCode = exitCode;
  }
}

function fail(message, exitCode = 1) {
  throw new Stage41VerificationError(message, exitCode);
}

function arraysEqual(left, right) {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function sorted(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

export function assertStage41RepositoryObservation(observation, expected) {
  const statusPaths = observation?.statusPaths;
  if (!Array.isArray(statusPaths) || statusPaths.length !== 0) {
    fail("Stage 4.1 verification requires a clean tracked repository state.");
  }
  const expectedSubjects = expected.taskCommits.map(({ subject }) => subject);
  if (!arraysEqual(observation.commitSubjects ?? [], expectedSubjects)) {
    fail("Stage 4.1 task commit history does not match M4.1-T01 through M4.1-T05.");
  }
  if (!arraysEqual(observation.operationIds ?? [], expected.operationIds)) {
    const unexpected = (observation.operationIds ?? []).filter(
      (id) => !expected.operationIds.includes(id),
    );
    fail(
      unexpected.length === 0
        ? "Stage 4 operation coverage is incomplete."
        : `Stage 5 operation is outside Stage 4.1: ${unexpected.join(", ")}.`,
    );
  }
  if (!arraysEqual(observation.migrationIds ?? [], expected.migrationIds)) {
    const migration18 = (observation.migrationIds ?? []).find((id) => (
      /^0*1[89]|^0*[2-9]\d/u.test(String(id).split("-")[0] ?? "")
    ));
    fail(
      migration18 === undefined
        ? "Stage 4 migration coverage is incomplete or changed."
        : `Stage 5 migration 18 or later is outside Stage 4.1: ${migration18}.`,
    );
  }
  return observation;
}

function assertionTestName(assertion) {
  const ancestors = Array.isArray(assertion.ancestorTitles)
    ? assertion.ancestorTitles
    : [];
  return [...ancestors, assertion.title].join(" > ");
}

export function assertStage41VitestReport(input) {
  if (typeof input.project !== "string") {
    fail("Vitest evidence must be bound to one executed project.");
  }
  const expectedCases = input.expectedCases;
  if (expectedCases.some(({ project }) => project !== input.project)) {
    fail("Expected Vitest evidence is outside the executed project.");
  }
  if (
    typeof input.report !== "object"
    || input.report === null
    || !Array.isArray(input.report.testResults)
  ) fail("Vitest evidence report is invalid.");
  const observed = new Map();
  for (const result of input.report.testResults) {
    if (!Array.isArray(result.assertionResults) || typeof result.name !== "string") {
      fail("Vitest evidence report is invalid.");
    }
    const file = relative(input.repositoryRoot, result.name).replaceAll("\\", "/");
    for (const assertion of result.assertionResults) {
      const testName = assertionTestName(assertion);
      const key = `${file}\0${testName}`;
      const entries = observed.get(key) ?? [];
      entries.push(assertion.status);
      observed.set(key, entries);
    }
  }
  const passed = [];
  for (const expected of expectedCases) {
    const statuses = observed.get(`${expected.file}\0${expected.testName}`) ?? [];
    if (statuses.length !== 1) {
      fail(
        statuses.length === 0
          ? `Vitest evidence is missing: ${expected.id}.`
          : `Vitest evidence is duplicated: ${expected.id}.`,
      );
    }
    if (statuses[0] !== "passed") {
      fail(`Vitest evidence did not pass: ${expected.id} (${statuses[0]}).`);
    }
    passed.push(expected.id);
  }
  return Object.freeze(passed);
}

export function assertStage41BrowserEvidence(output, expectedIds) {
  const ids = [];
  for (const line of output.split(/\r?\n/u)) {
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      value?.scenario !== "stage-4-identity"
      || !Array.isArray(value.evidence)
    ) continue;
    for (const entry of value.evidence) {
      if (typeof entry?.caseId === "string") ids.push(`browser:${entry.caseId}`);
    }
  }
  if (new Set(ids).size !== ids.length) {
    fail("Stage 4.1 browser evidence contains a duplicate result identifier.");
  }
  if (!arraysEqual(sorted(ids), sorted(expectedIds))) {
    fail("Stage 4.1 browser evidence identifiers are incomplete or changed.");
  }
  return Object.freeze([...expectedIds]);
}

function vitestCommand(arguments_, reportPath, project) {
  return Object.freeze({
    arguments: [
      ...arguments_,
      "--no-file-parallelism",
      "--reporter=json",
      `--outputFile=${reportPath}`,
    ],
    command: "pnpm",
    evidence: Object.freeze({ project, reportPath, type: "vitest" }),
  });
}

export function currentStage41Commands(evidenceDirectory) {
  const unitReport = join(evidenceDirectory, "unit.json");
  const integrationReport = join(evidenceDirectory, "integration.json");
  const referenceReport = join(evidenceDirectory, "reference.json");
  return Object.freeze([
    {
      label: "Validate Stage 4.1 commit history and scope",
      command: process.execPath,
      arguments: ["scripts/verify-stage-4-1.mjs", "--validate-repository-scope"],
    },
    {
      label: "Require healthy PostgreSQL and MySQL endpoints",
      command: process.execPath,
      arguments: ["-e", databasePreflight],
    },
    { label: "Record Node.js version", command: process.execPath, arguments: ["--version"] },
    { label: "Record pnpm version", command: "pnpm", arguments: ["--version"] },
    { label: "Record agent-browser version", command: "agent-browser", arguments: ["--version"] },
    {
      label: "Build the complete workspace serially",
      command: "pnpm",
      arguments: ["build:verification"],
    },
    {
      label: "Type-check the complete workspace serially",
      command: "pnpm",
      arguments: ["typecheck:verification"],
    },
    {
      label: "Run Stage 4 unit evidence with JSON results",
      ...vitestCommand(
        [
          "exec",
          "vitest",
          "run",
          "--config",
          "vitest.config.ts",
          "--project",
          "unit",
        ],
        unitReport,
        "unit",
      ),
    },
    {
      label: "Run Stage 4 integration evidence with JSON results",
      ...vitestCommand(
        [
          "exec",
          "vitest",
          "run",
          "--config",
          "vitest.config.ts",
          "--project",
          "integration",
        ],
        integrationReport,
        "integration",
      ),
    },
    {
      label: "Build the optimized reference host",
      command: "pnpm",
      arguments: ["--filter", "@reserbase/reference-next", "build"],
    },
    {
      label: "Run exhaustive optimized reference evidence with JSON results",
      ...vitestCommand([
        "--dir",
        "apps/reference-next",
        "exec",
        "vitest",
        "run",
        "--config",
        "vitest.config.ts",
        "test/operation-composition.test.ts",
        "test/public-api.test.ts",
        "test/administration.test.ts",
        "test/production-server.test.ts",
        "test/oauth-endpoints.test.ts",
        "test/auth-browser.test.ts",
        "test/shared-auth-persistence.test.ts",
      ], referenceReport, "reference"),
    },
    { label: "Check package boundaries", command: "pnpm", arguments: ["check:boundaries"] },
    {
      label: "Validate reviewed CalDAV client fixtures",
      command: "pnpm",
      arguments: ["test:stage-4-1:caldav-client"],
    },
    {
      label: "Run real Stage 4 interaction browser acceptance",
      command: "pnpm",
      arguments: ["test:stage-4:browser"],
      evidence: Object.freeze({ type: "browser" }),
    },
    {
      label: "Validate aggregate external-client evidence",
      command: process.execPath,
      arguments: ["scripts/verify-stage-4-1.mjs", "--validate-client-evidence"],
    },
  ]);
}

export function validateStage41MinimumOverlayPaths(paths) {
  const seen = new Set();
  const result = [];
  for (const path of paths) {
    const segments = path.split("/");
    const name = segments.at(-1) ?? "";
    const forbidden = (
      path === ""
      || path.startsWith("/")
      || path.includes("\\")
      || segments.some((segment) => (
        segment === ""
        || segment === "."
        || segment === ".."
        || forbiddenNames.has(segment)
        || segment === "generated"
      ))
      || forbiddenDependencyNames.has(name)
      || (name === "package.json" && path !== "package.json")
      || localInstructionPattern.test(name)
      || databaseFilePattern.test(name)
    );
    if (forbidden) fail(`Stage 4.1 minimum overlay contains forbidden path: ${path}.`);
    if (seen.has(path)) fail(`Stage 4.1 minimum overlay contains duplicate path: ${path}.`);
    seen.add(path);
    result.push(path);
  }
  return Object.freeze(result);
}

export function assertStage41CommitHistory(records) {
  if (!Array.isArray(records) || records.length !== 6) {
    fail("Stage 4.1 commit history must contain five implementation commits and the closure commit.");
  }
  for (let index = 0; index < STAGE41_IMPLEMENTATION_TASK_COMMITS.length; index += 1) {
    const actual = records[index];
    const expected = STAGE41_IMPLEMENTATION_TASK_COMMITS[index];
    if (
      actual?.commit !== expected.commit
      || actual?.subject !== expected.subject
    ) fail("Stage 4.1 commit history does not match the reviewed implementation commits.");
  }
  const closure = records.at(-1);
  if (
    typeof closure?.commit !== "string"
    || !/^[a-f0-9]{40}$/u.test(closure.commit)
    || closure.subject !== closureSubject
  ) fail("Stage 4.1 closure commit is missing or changed.");
  return records;
}

export function assertStage41ClosurePaths(paths) {
  if (!Array.isArray(paths) || !arraysEqual(
    sorted(paths),
    sorted(STAGE41_MINIMUM_OVERLAY_PATHS),
  )) fail("Stage 4.1 closure paths contain a Stage 5 or unknown change.");
  return paths;
}

export function migrationIdsFromFileNames(fileNames) {
  return fileNames
    .filter((path) => /^\d{13}-.+\.ts$/u.test(path))
    .map((path) => path.slice(0, -3))
    .sort();
}

export function assertStage41MigrationCatalogs(catalogs, expectedCatalogs) {
  for (const dialect of ["postgres", "mysql", "sqlite"]) {
    const actual = catalogs?.[dialect];
    const expected = expectedCatalogs?.[dialect];
    if (
      !Array.isArray(actual)
      || !Array.isArray(expected)
      || !arraysEqual(actual, expected)
    ) {
      const unexpected = Array.isArray(actual)
        ? actual.find((id) => !expected?.includes(id))
        : undefined;
      fail(
        unexpected === undefined
          ? `Stage 4.1 ${dialect} migration dialect is incomplete or changed.`
          : `Stage 5 migration 18 or unknown migration is present in the ${dialect} dialect: ${unexpected}.`,
      );
    }
  }
  return catalogs;
}

export function requireStage41ClientEvidencePath(environment) {
  const manifestPath = environment.RESERBASE_STAGE4_1_CLIENT_EVIDENCE;
  if (typeof manifestPath !== "string" || !manifestPath.startsWith("/")) {
    fail("RESERBASE_STAGE4_1_CLIENT_EVIDENCE must name an absolute aggregate evidence manifest.");
  }
  return manifestPath;
}

async function executeChecked(command, arguments_, root, environment) {
  const result = await executeVerificationCommand({
    arguments: arguments_,
    command,
    cwd: root,
    environment,
  });
  if (result.exitCode !== 0) {
    fail([
      `${command} ${arguments_.join(" ")} failed with exit code ${result.exitCode}.`,
      result.stdout,
      result.stderr,
    ].filter(Boolean).join("\n"), result.exitCode);
  }
  return result.stdout;
}

async function trackedDiffPaths(root, environment) {
  const [tracked, untracked] = await Promise.all([
    executeChecked(
      "git",
      ["diff", "--name-only", "--diff-filter=ACDMRTUXB", "-z", "HEAD", "--"],
      root,
      environment,
    ),
    executeChecked(
      "git",
      ["ls-files", "--others", "--exclude-standard", "-z"],
      root,
      environment,
    ),
  ]);
  return [...new Set(
    `${tracked}${untracked}`.split("\0").filter(Boolean),
  )].sort();
}

function assertOverlaySet(overlays, tracked) {
  if (!arraysEqual(sorted(overlays), sorted(tracked))) {
    fail("Stage 4.1 minimum overlay manifest must equal the complete tracked diff.");
  }
}

async function sourceDigest(sourceDirectory) {
  const hash = createHash("sha256");
  async function visit(directory, relativeDirectory = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = relativeDirectory === ""
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        hash.update(`directory\0${path}\0`);
        await visit(absolute, path);
      } else if (entry.isFile()) {
        const contents = await readFile(absolute);
        hash.update(`file\0${path}\0${contents.byteLength}\0`);
        hash.update(contents);
      } else if (entry.isSymbolicLink()) {
        hash.update(`symlink\0${path}\0${await readlink(absolute)}\0`);
      } else {
        fail(`Stage 4.1 minimum source contains unsupported entry: ${path}.`);
      }
    }
  }
  await visit(sourceDirectory);
  return hash.digest("hex");
}

async function assertCleanMinimumSource(sourceDirectory) {
  const violations = [];
  async function visit(directory, relativeDirectory = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = relativeDirectory === ""
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      if (forbiddenNames.has(entry.name) || databaseFilePattern.test(entry.name)) {
        violations.push(path);
      } else if (entry.isDirectory()) await visit(join(directory, entry.name), path);
    }
  }
  await visit(sourceDirectory);
  if (violations.length > 0) {
    fail(`Stage 4.1 minimum source contains forbidden paths: ${violations.join(", ")}.`);
  }
}

export async function prepareStage41MinimumSource(options = {}) {
  const root = options.repositoryRoot ?? repositoryRoot;
  const environment = { ...process.env, ...(options.environment ?? {}) };
  const tracked = await trackedDiffPaths(root, environment);
  const overlays = validateStage41MinimumOverlayPaths(
    options.overlayPaths
      ?? (tracked.length === 0 ? [] : STAGE41_MINIMUM_OVERLAY_PATHS),
  );
  assertOverlaySet(overlays, tracked);
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "reserbase-stage-4-1-minimum-"));
  const archive = join(temporaryDirectory, "source.tar");
  const sourceDirectory = join(temporaryDirectory, "source");
  await mkdir(sourceDirectory);
  try {
    await executeChecked("git", ["archive", "--format=tar", "--output", archive, "HEAD"], root, environment);
    await executeChecked("tar", ["-xf", archive, "-C", sourceDirectory], root, environment);
    for (const path of overlays) {
      const source = resolve(root, path);
      const metadata = await lstat(source);
      if (!metadata.isFile()) fail(`Stage 4.1 overlay source must be a regular file: ${path}.`);
      const destination = resolve(sourceDirectory, path);
      await mkdir(dirname(destination), { recursive: true });
      await rm(destination, { force: true });
      await cp(source, destination, { errorOnExist: true, force: false });
    }
    await rm(archive, { force: true });
    await assertCleanMinimumSource(sourceDirectory);
    return Object.freeze({
      sourceDigest: await sourceDigest(sourceDirectory),
      sourceDirectory,
      temporaryDirectory,
    });
  } catch (error) {
    await rm(temporaryDirectory, { force: true, recursive: true });
    throw error;
  }
}

function forwardedDatabaseEnvironment(environment) {
  return [
    "RESERBASE_MYSQL_ADMIN_DATABASE",
    "RESERBASE_MYSQL_PASSWORD",
    "RESERBASE_MYSQL_PORT",
    "RESERBASE_MYSQL_USER",
    "RESERBASE_POSTGRES_ADMIN_DATABASE",
    "RESERBASE_POSTGRES_PASSWORD",
    "RESERBASE_POSTGRES_PORT",
    "RESERBASE_POSTGRES_USER",
  ].flatMap((name) => environment[name] === undefined
    ? []
    : ["--env", `${name}=${environment[name]}`]);
}

const stage41ClientEvidenceArtifactNames = Object.freeze([
  "manifest.json",
  "apple-calendar.result.json",
  "apple-calendar.trace.json",
  "thunderbird.result.json",
  "thunderbird.trace.json",
  "davx5.result.json",
  "davx5.trace.json",
]);

export async function prepareStage41ClientEvidence(manifestPath) {
  if (basename(manifestPath) !== "manifest.json") {
    fail("Stage 4.1 aggregate evidence file must be named manifest.json.");
  }
  const sourceDirectory = dirname(manifestPath);
  const temporaryDirectory = await mkdtemp(
    join(tmpdir(), "reserbase-stage-4-1-client-evidence-"),
  );
  try {
    for (const name of stage41ClientEvidenceArtifactNames) {
      const source = join(sourceDirectory, name);
      const metadata = await lstat(source);
      if (!metadata.isFile()) {
        fail(`Stage 4.1 client evidence artifact must be a regular file: ${name}.`);
      }
      await cp(source, join(temporaryDirectory, name), {
        errorOnExist: true,
        force: false,
      });
    }
    return Object.freeze({
      manifestPath: join(temporaryDirectory, "manifest.json"),
      temporaryDirectory,
    });
  } catch (error) {
    await rm(temporaryDirectory, { force: true, recursive: true });
    throw error;
  }
}

export function minimumStage41Command(
  sourceDirectory,
  containerName,
  manifestPath,
  commit,
  environment,
) {
  const evidenceDirectory = dirname(manifestPath);
  const containerManifest = `/client-evidence/${basename(manifestPath)}`;
  const command = [
    "set -eu",
    "cp -a /source /workspace",
    "cd /workspace",
    `npm install --global pnpm@${pnpmVersion}`,
    `test \"$(node --version)\" = \"v${minimumNodeVersion}\"`,
    `test \"$(pnpm --version)\" = \"${pnpmVersion}\"`,
    "pnpm install --frozen-lockfile",
    "pnpm verify:stage-4-1 --minimum-source",
  ].join("\n");
  return Object.freeze({
    label: `Run Stage 4.1 minimum source verification on Node.js ${minimumNodeVersion}`,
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
      "--volume",
      `${evidenceDirectory}:/client-evidence:ro`,
      "--env",
      "NEXT_TELEMETRY_DISABLED=1",
      "--env",
      "RESERBASE_MYSQL_HOST=host.docker.internal",
      "--env",
      "RESERBASE_POSTGRES_HOST=host.docker.internal",
      "--env",
      `RESERBASE_STAGE4_1_CLIENT_EVIDENCE=${containerManifest}`,
      "--env",
      `RESERBASE_STAGE4_1_COMMIT=${commit}`,
      ...forwardedDatabaseEnvironment(environment),
      `node:${minimumNodeVersion}-bookworm`,
      "sh",
      "-euc",
      command,
    ],
  });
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

async function loadExpectedEvidence(root) {
  const url = pathToFileURL(resolve(root, "packages/testing/dist/index.js"));
  url.searchParams.set("verification", String(Date.now()));
  const module = await import(url.href);
  return module.assertStage41ExpectedClosureEvidence(
    module.STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE,
  );
}

export async function runStage41Commands(commands, options = {}) {
  const root = options.repositoryRoot ?? repositoryRoot;
  const environment = { ...process.env, ...(options.environment ?? {}) };
  const dependencies = options.dependencies ?? {
    captureState: captureRepositoryState,
    execute: executeVerificationCommand,
    signals: { subscribe: signalSubscription },
    writeStderr: (value) => process.stderr.write(value),
    writeStdout: (value) => process.stdout.write(value),
  };
  const initial = await dependencies.captureState(root);
  const commandEvidence = [];
  const executedEvidenceIds = [];
  let controller;
  let interruptedBy;
  let primaryError;
  let expected;
  const unsubscribe = dependencies.signals.subscribe((signal) => {
    interruptedBy ??= signal;
    controller?.abort(signal);
  });
  try {
    for (const command of commands) {
      dependencies.writeStdout(`[Stage 4.1] ${command.label}\n`);
      const startedAt = Date.now();
      let machineOutput = "";
      controller = new AbortController();
      if (interruptedBy !== undefined) controller.abort(interruptedBy);
      const execution = await dependencies.execute({
        abortSignal: controller.signal,
        arguments: command.arguments,
        command: command.command,
        cwd: root,
        environment,
        onStderr: dependencies.writeStderr,
        onStdout: (value) => {
          dependencies.writeStdout(value);
          if (command.evidence?.type === "browser") machineOutput += value;
        },
      });
      controller = undefined;
      commandEvidence.push(Object.freeze({
        durationMilliseconds: Date.now() - startedAt,
        exitCode: execution.exitCode,
        label: command.label,
        signal: execution.signal,
      }));
      const cleanupDiagnostics = execution.cleanupDiagnostics ?? [];
      if (execution.exitCode !== 0 || cleanupDiagnostics.length > 0) {
        const effectiveExitCode = execution.exitCode === 0
          ? 1
          : execution.exitCode;
        fail([
          `${command.label} failed with exit code ${effectiveExitCode}.`,
          execution.signal === null ? "" : `Signal: ${execution.signal}.`,
          execution.stdout === "" ? "" : `stdout:\n${execution.stdout.trimEnd()}`,
          execution.stderr === "" ? "" : `stderr:\n${execution.stderr.trimEnd()}`,
          cleanupDiagnostics.length === 0
            ? ""
            : `Cleanup diagnostics:\n${cleanupDiagnostics.join("\n")}`,
        ].filter(Boolean).join("\n"), effectiveExitCode);
      }
      if (command.evidence?.type === "vitest") {
        expected ??= await loadExpectedEvidence(root);
        const report = JSON.parse(await readFile(command.evidence.reportPath, "utf8"));
        const cases = expected.vitestCases.filter(({ project }) => (
          command.evidence.project === project
        ));
        const ids = assertStage41VitestReport({
          expectedCases: cases,
          project: command.evidence.project,
          report,
          repositoryRoot: root,
        });
        executedEvidenceIds.push(...ids);
        dependencies.writeStdout(`${JSON.stringify({
          evidenceIds: ids,
          project: command.evidence.project,
          scenario: "stage-4-1-vitest",
        })}\n`);
      } else if (command.evidence?.type === "browser") {
        expected ??= await loadExpectedEvidence(root);
        const ids = assertStage41BrowserEvidence(
          machineOutput,
          expected.browserFlowResultIds,
        );
        executedEvidenceIds.push(...ids);
        dependencies.writeStdout(`${JSON.stringify({
          evidenceIds: ids,
          scenario: "stage-4-1-browser",
        })}\n`);
      }
    }
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  } finally {
    controller = undefined;
    unsubscribe();
  }
  const final = await dependencies.captureState(root);
  const hygiene = compareRepositoryStates(initial, final);
  if (!Object.values(hygiene).every(Boolean)) {
    const names = Object.entries(hygiene)
      .filter(([, unchanged]) => !unchanged)
      .map(([name]) => name)
      .join(", ");
    const message = `Stage 4.1 verification changed repository state: ${names}.`;
    primaryError = primaryError === undefined
      ? new Stage41VerificationError(message)
      : new Stage41VerificationError(
          `${primaryError.message}\n${message}`,
          primaryError.exitCode ?? 1,
        );
  }
  if (interruptedBy !== undefined) {
    primaryError = new Stage41VerificationError(
      primaryError === undefined
        ? `Stage 4.1 verification was interrupted by ${interruptedBy}.`
        : `${primaryError.message}\nStage 4.1 verification was interrupted by ${interruptedBy}.`,
      interruptedBy === "SIGINT" ? 130 : 143,
    );
  }
  if (primaryError !== undefined) throw primaryError;
  return Object.freeze({
    commands: Object.freeze(commandEvidence),
    evidenceIds: Object.freeze(executedEvidenceIds),
    hygiene,
  });
}

function arrayLiteral(source, declaration) {
  const start = source.indexOf(declaration);
  if (start < 0) fail(`Stage 4.1 scope declaration is missing: ${declaration}.`);
  const end = source.indexOf("] as const", start);
  if (end < 0) fail(`Stage 4.1 scope declaration is incomplete: ${declaration}.`);
  return [...source.slice(start, end).matchAll(/"([^"]+)"/gu)]
    .map((match) => match[1]);
}

async function validateRepositoryScope(root, environment) {
  const status = (await executeChecked(
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    root,
    environment,
  )).split("\0").filter(Boolean);
  const baselineSource = await readFile(
    resolve(root, "packages/testing/src/stage-4/identity-calendar-matrix.ts"),
    "utf8",
  );
  const serverSource = await readFile(
    resolve(root, "packages/server/src/operations/core-operation-catalog.ts"),
    "utf8",
  );
  const operationIds = arrayLiteral(
    serverSource,
    "export const CORE_OPERATION_IDS = Object.freeze([",
  );
  const expectedOperationIds = arrayLiteral(
    baselineSource,
    "export const STAGE_4_OPERATION_IDS = Object.freeze([",
  );
  const expectedMigrationIds = arrayLiteral(
    baselineSource,
    "export const STAGE_4_MIGRATION_IDS = Object.freeze([",
  );
  if (expectedOperationBaseline(baselineSource) !== stage4BaselineCommit) {
    fail("Stage 4.1 operation baseline commit is changed.");
  }
  await executeChecked(
    "git",
    ["merge-base", "--is-ancestor", stage4BaselineCommit, "HEAD"],
    root,
    environment,
  );
  const rawLog = (await executeChecked(
    "git",
    ["log", "--reverse", "--format=%H%x00%s", `${stage4BaselineCommit}..HEAD`],
    root,
    environment,
  )).trimEnd();
  const history = rawLog === "" ? [] : rawLog.split("\n").map((line) => {
    const separator = line.indexOf("\0");
    return Object.freeze({
      commit: separator < 0 ? "" : line.slice(0, separator),
      subject: separator < 0 ? line : line.slice(separator + 1),
    });
  });
  assertStage41CommitHistory(history);
  const closurePaths = (await executeChecked(
    "git",
    [
      "diff",
      "--name-only",
      "--diff-filter=ACDMRTUXB",
      "-z",
      `${STAGE41_IMPLEMENTATION_TASK_COMMITS.at(-1).commit}..HEAD`,
      "--",
    ],
    root,
    environment,
  )).split("\0").filter(Boolean);
  assertStage41ClosurePaths(closurePaths);
  const [postgresFiles, mysqlFiles, sqliteFiles] = await Promise.all([
    readdir(resolve(root, "packages/typeorm/src/migrations/postgres")),
    readdir(resolve(root, "packages/typeorm/src/migrations/mysql")),
    readdir(resolve(root, "packages/typeorm/src/migrations/sqlite")),
  ]);
  const migrationCatalogs = {
    mysql: migrationIdsFromFileNames(mysqlFiles),
    postgres: migrationIdsFromFileNames(postgresFiles),
    sqlite: migrationIdsFromFileNames(sqliteFiles),
  };
  const expectedDialectMigrationIds = {
    mysql: expectedMigrationIds.filter((id) => (
      id !== "0000000000002-protocol-record"
    )),
    postgres: expectedMigrationIds.filter((id) => (
      id !== "0000000000002-protocol-record"
    )),
    sqlite: expectedMigrationIds,
  };
  assertStage41MigrationCatalogs(
    migrationCatalogs,
    expectedDialectMigrationIds,
  );
  return assertStage41RepositoryObservation({
    commitSubjects: history.slice(0, taskSubjects.length)
      .map(({ subject }) => subject),
    migrationIds: expectedMigrationIds,
    operationIds,
    statusPaths: status,
  }, {
    migrationIds: expectedMigrationIds,
    operationIds: expectedOperationIds,
    taskCommits: taskSubjects.map((subject, index) => ({
      subject,
      taskId: `M4.1-T0${index + 1}`,
    })),
  });
}

function expectedOperationBaseline(source) {
  const match = source.match(
    /STAGE_4_OPERATION_BASELINE_COMMIT\s*=\s*\n?\s*"([a-f0-9]{40})"/u,
  );
  if (match === null) fail("Stage 4 operation baseline commit is missing.");
  return match[1];
}

async function validateClientEvidence(root, environment) {
  const manifestPath = requireStage41ClientEvidencePath(environment);
  const commit = environment.RESERBASE_STAGE4_1_COMMIT
    ?? (await executeChecked("git", ["rev-parse", "HEAD"], root, environment)).trim();
  if (!/^[a-f0-9]{40}$/u.test(commit)) fail("Stage 4.1 evidence commit is invalid.");
  const fixture = JSON.parse(await readFile(
    resolve(root, "packages/caldav/test/fixtures/client-profiles/manifest.json"),
    "utf8",
  ));
  const expectedProfiles = fixture.profiles.map(({ clientVersion, platform, profileId }) => ({
    clientVersion,
    platform,
    profileId,
  }));
  const module = await import(pathToFileURL(
    resolve(root, "packages/testing/dist/index.js"),
  ).href);
  const result = await module.validateStage41CalDavClientEvidence({
    expectedCommit: commit,
    expectedProfiles,
    manifestPath,
  });
  const expected = await loadExpectedEvidence(root);
  const actualClientResultIds = result.results.map(({ profileId }) => (
    `actual-client:${profileId}:pass`
  ));
  if (!arraysEqual(sorted(actualClientResultIds), sorted(expected.actualClientResultIds))) {
    fail("Aggregate external-client evidence identifiers do not match Stage 4.1 closure.");
  }
  process.stdout.write(`${JSON.stringify({
    actualClientResultIds,
    commit: result.commit,
    profiles: expectedProfiles,
    traceDigests: result.results.map(({ profileId, traceSha256 }) => ({
      profileId,
      traceSha256,
    })),
  })}\n`);
  return result;
}

export function minimumSourceStage41Commands(evidenceDirectory) {
  return currentStage41Commands(evidenceDirectory).filter(({ label }) => ![
    "Validate Stage 4.1 commit history and scope",
    "Record agent-browser version",
    "Run real Stage 4 interaction browser acceptance",
  ].includes(label));
}

async function verifyCurrent() {
  const environment = { ...process.env };
  requireStage41ClientEvidencePath(environment);
  const commit = (await executeChecked(
    "git",
    ["rev-parse", "HEAD"],
    repositoryRoot,
    environment,
  )).trim();
  environment.RESERBASE_STAGE4_1_COMMIT = commit;
  const evidenceDirectory = await mkdtemp(join(tmpdir(), "reserbase-stage-4-1-results-"));
  try {
    return await runStage41Commands(currentStage41Commands(evidenceDirectory), {
      environment,
      repositoryRoot,
    });
  } finally {
    await rm(evidenceDirectory, { force: true, recursive: true });
  }
}

async function verifyMinimumSource() {
  requireStage41ClientEvidencePath(process.env);
  const evidenceDirectory = await mkdtemp(join(tmpdir(), "reserbase-stage-4-1-results-"));
  try {
    return await runStage41Commands(minimumSourceStage41Commands(evidenceDirectory), {
      environment: process.env,
      repositoryRoot,
    });
  } finally {
    await rm(evidenceDirectory, { force: true, recursive: true });
  }
}

async function verifyMinimum() {
  const environment = { ...process.env };
  const manifestPath = requireStage41ClientEvidencePath(environment);
  const commit = (await executeChecked(
    "git",
    ["rev-parse", "HEAD"],
    repositoryRoot,
    environment,
  )).trim();
  environment.RESERBASE_STAGE4_1_COMMIT = commit;
  const clientEvidence = await prepareStage41ClientEvidence(manifestPath);
  try {
    const prepared = await prepareStage41MinimumSource({
      environment,
      repositoryRoot,
    });
    const containerName = `reserbase-stage-4-1-min-${randomBytes(12).toString("hex")}`;
    try {
      process.stdout.write(`[Stage 4.1] Minimum source SHA-256: ${prepared.sourceDigest}.\n`);
      const result = await runStage41Commands([
        minimumStage41Command(
          prepared.sourceDirectory,
          containerName,
          clientEvidence.manifestPath,
          commit,
          environment,
        ),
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
  } finally {
    await rm(clientEvidence.temporaryDirectory, { force: true, recursive: true });
  }
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const arguments_ = process.argv.slice(2);
  let execution;
  if (arraysEqual(arguments_, ["--validate-repository-scope"])) {
    execution = validateRepositoryScope(repositoryRoot, process.env);
  } else if (arraysEqual(arguments_, ["--validate-client-evidence"])) {
    execution = validateClientEvidence(repositoryRoot, process.env);
  } else if (arraysEqual(arguments_, ["--minimum-source"])) {
    execution = verifyMinimumSource();
  } else if (arraysEqual(arguments_, ["--minimum"])) {
    execution = verifyMinimum();
  } else if (arguments_.length === 0) {
    execution = verifyCurrent();
  } else {
    process.stderr.write(
      "Usage: node scripts/verify-stage-4-1.mjs [--minimum|--minimum-source|--validate-client-evidence|--validate-repository-scope]\n",
    );
    process.exitCode = 2;
  }
  execution?.catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof Stage41VerificationError
      ? error.exitCode
      : 1;
  });
}
