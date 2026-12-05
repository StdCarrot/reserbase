#!/usr/bin/env node

import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  assertStage41BrowserEvidence,
  migrationIdsFromFileNames,
} from "./verify-stage-4-1.mjs";
import {
  captureRepositoryState,
  compareRepositoryStates,
} from "./verify-stage-2-1.mjs";
import { executeVerificationCommand } from "./verification-process.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const minimumNodeVersion = "22.24.0";
const pnpmVersion = "11.29.1";
const stage41GateCommit = "100c54897edfb1ae86b30083f3591ce44ca6c42a";
const stage4OperationBaselineCommit = "fe780218c25a083e06976a3bdb2d2d357564d248";
const priorClosureCommit = Object.freeze({
  commit: "92a6f5f80cad180ade918e968dd6060de4eb6315",
  subject: "test: close stage 4.2 acceptance",
});
const clientProfileCommit = Object.freeze({
  commit: "a92b74f4435d6f1c06af364c5107e090e980f46f",
  subject: "test(caldav): add hermetic client profile acceptance",
});
const closureSubject = "test: diagnose resource-constrained stage 4.2 gates";

export const STAGE42_RELIABILITY_TASK_COMMITS = Object.freeze([
  Object.freeze({
    commit: "fd1be952b62fb74e928fc0d561a17c5ba5842a5e",
    subject: "test(auth): stabilize protocol race workers",
  }),
  Object.freeze({
    commit: "a2c84bf9b951e404ecd2561f452b7056a4f187f3",
    subject: "test: close verification process trees",
  }),
]);

export const STAGE42_CHANGED_PATHS = Object.freeze([
  "compose.compatibility.yaml",
  "package.json",
  "packages/testing/src/index.ts",
  "packages/testing/src/process/owned-process.ts",
  "packages/testing/src/stage-4-2/caldav-client-profiles.ts",
  "packages/testing/src/stage-4-2/stage-5-readiness-matrix.ts",
  "packages/testing/test/owned-process.test.ts",
  "packages/testing/test/stage-4-2-caldav-client-profiles.test.ts",
  "packages/testing/test/stage-4-2-stage-5-readiness.test.ts",
  "scripts/verification-process.mjs",
  "scripts/verify-stage-4-2.mjs",
  "tests/stage-4-1-caldav-client-acceptance.mjs",
  "tests/stage-4-2-caldav-profile-acceptance.mjs",
  "tests/stage-4-verification.test.ts",
  "tests/verification-process.test.ts",
]);

const forbiddenSourceNames = new Set([
  ".agent-browser",
  ".git",
  ".next",
  ".open-next",
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  "ai-docs",
  "coverage",
  "dist",
  "node_modules",
]);
const databaseFilePattern = /\.(?:db|sqlite)(?:-(?:journal|shm|wal))?$/u;
const minimumGeneratedDirectoryNames = new Set([
  ".agent-browser",
  ".next",
  ".open-next",
  "coverage",
  "dist",
  "node_modules",
]);
const databasePreflight = String.raw`
const { Client } = require("pg");
const mysql = require("mysql2/promise");
function endpoint(name, prefix, defaultUser) {
  const host = process.env[prefix + "_HOST"];
  const port = process.env[prefix + "_PORT"];
  if (!host || !port) throw new Error(name + " Stage 4.2 endpoint is not configured");
  const parsedPort = Number(port);
  if (!Number.isSafeInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    throw new Error(name + " Stage 4.2 endpoint port is invalid");
  }
  return {
    host,
    password: process.env[prefix + "_PASSWORD"],
    port: parsedPort,
    user: process.env[prefix + "_USER"] || defaultUser,
  };
}
async function checkPostgres() {
  const target = endpoint("PostgreSQL", "RESERBASE_POSTGRES", "postgres");
  const client = new Client({
    ...target,
    connectionTimeoutMillis: 5000,
    database: "postgres",
    query_timeout: 5000,
  });
  try {
    await client.connect();
    await client.query("SELECT 1");
  } catch (error) {
    throw new Error("PostgreSQL Stage 4.2 query preflight failed", { cause: error });
  } finally {
    await client.end().catch(() => undefined);
  }
}
async function checkMySql() {
  const target = endpoint("MySQL", "RESERBASE_MYSQL", "root");
  let connection;
  try {
    connection = await mysql.createConnection({ ...target, connectTimeout: 5000 });
    await connection.query({ sql: "SELECT 1", timeout: 5000 });
  } catch (error) {
    throw new Error("MySQL Stage 4.2 query preflight failed", { cause: error });
  } finally {
    connection?.destroy();
  }
}
Promise.all([checkPostgres(), checkMySql()]).then(() => {
  console.log("PostgreSQL and MySQL Stage 4.2 query preflights passed.");
});
`;

export class Stage42VerificationError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "Stage42VerificationError";
    this.exitCode = exitCode;
  }
}

function fail(message, exitCode = 1) {
  throw new Stage42VerificationError(message, exitCode);
}

function arraysEqual(left, right) {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function sorted(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

export function assertStage42CommitHistory(records) {
  if (!Array.isArray(records) || records.length !== 5) {
    fail("Stage 4.2 commit history must contain the reliability, closure, client-profile, and diagnostic-correction commits.");
  }
  for (let index = 0; index < STAGE42_RELIABILITY_TASK_COMMITS.length; index += 1) {
    const actual = records[index];
    const expected = STAGE42_RELIABILITY_TASK_COMMITS[index];
    if (
      actual?.commit !== expected.commit
      || actual?.subject !== expected.subject
    ) fail("Stage 4.2 commit history does not match M4.2-T01 and M4.2-T02.");
  }
  const priorClosure = records.at(-3);
  if (
    priorClosure?.commit !== priorClosureCommit.commit
    || priorClosure?.subject !== priorClosureCommit.subject
  ) fail("Stage 4.2 prior closure commit is missing or changed.");
  const clientProfile = records.at(-2);
  if (
    clientProfile?.commit !== clientProfileCommit.commit
    || clientProfile?.subject !== clientProfileCommit.subject
  ) fail("Stage 4.2 client-profile commit is missing or changed.");
  const closure = records.at(-1);
  if (
    typeof closure?.commit !== "string"
    || !/^[a-f0-9]{40}$/u.test(closure.commit)
    || closure.subject !== closureSubject
  ) fail("Stage 4.2 closure commit is missing or changed.");
  return records;
}

export function assertStage42ChangedPaths(paths) {
  if (!Array.isArray(paths) || new Set(paths).size !== paths.length) {
    fail("Stage 4.2 changed paths contain a duplicate or invalid path.");
  }
  const unexpected = paths.find((path) => !STAGE42_CHANGED_PATHS.includes(path));
  if (unexpected !== undefined) {
    fail(`Stage 5 or unknown path is outside Stage 4.2: ${unexpected}.`);
  }
  const missing = STAGE42_CHANGED_PATHS.find((path) => !paths.includes(path));
  if (missing !== undefined) fail(`Stage 4.2 required path is missing: ${missing}.`);
  return paths;
}

function migrationOrdinal(migrationId) {
  const value = /^([0-9]{13})/u.exec(String(migrationId))?.[1];
  return value === undefined ? undefined : Number(value);
}

export function assertStage42RepositoryObservation(observation, expected) {
  if (!Array.isArray(observation?.statusPaths) || observation.statusPaths.length !== 0) {
    fail(
      "Stage 4.2 verification requires a clean repository state without nonignored overlays.",
    );
  }
  assertStage42CommitHistory(observation.commitHistory ?? []);
  if (JSON.stringify(observation.commitHistory) !== JSON.stringify(expected.commitHistory)) {
    fail("Stage 4.2 commit history differs from the expected gate history.");
  }
  assertStage42ChangedPaths(observation.changedPaths ?? []);
  if (!arraysEqual(sorted(observation.changedPaths), sorted(expected.changedPaths))) {
    fail("Stage 4.2 changed paths differ from the expected gate scope.");
  }
  if (!arraysEqual(observation.operationIds ?? [], expected.operationIds)) {
    const unexpected = (observation.operationIds ?? []).find(
      (id) => !expected.operationIds.includes(id),
    );
    fail(unexpected === undefined
      ? "Stage 4 operation coverage is incomplete or changed."
      : `Stage 5 operation is outside Stage 4.2: ${unexpected}.`);
  }
  if (!arraysEqual(observation.migrationIds ?? [], expected.migrationIds)) {
    const unexpected = (observation.migrationIds ?? []).find(
      (id) => !expected.migrationIds.includes(id),
    );
    fail(
      unexpected !== undefined && (migrationOrdinal(unexpected) ?? 0) >= 18
        ? `Stage 5 migration 18 or later is outside Stage 4.2: ${unexpected}.`
        : "Stage 4 migration coverage is incomplete or changed.",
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

function vitestFailureClass(assertion) {
  const messages = Array.isArray(assertion.failureMessages)
    ? assertion.failureMessages.filter((message) => typeof message === "string")
      .join("\n")
    : "";
  if (/(?:heap out of memory|out of memory|\bENOMEM\b|\bOOMKilled\b)/iu.test(messages)) {
    return "oom";
  }
  if (/(?:OAuth live-provider worker|WORKER_COMMAND_FAILED|worker exited unexpectedly)/iu.test(messages)) {
    return "worker";
  }
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT)\b/iu.test(messages)) {
    return "network";
  }
  if (/(?:timed out|timeout|TimeoutError)/iu.test(messages)) return "timeout";
  return "assertion";
}

function vitestFailureDuration(assertion) {
  return typeof assertion.duration === "number"
    && Number.isFinite(assertion.duration)
    && assertion.duration >= 0
    ? `${Math.round(assertion.duration)}ms`
    : "unknown";
}

async function failedVitestTupleSummary(evidence, root) {
  let report;
  try {
    report = JSON.parse(await readFile(evidence.reportPath, "utf8"));
  } catch {
    return "Vitest failure report could not be read.";
  }
  if (!Array.isArray(report.testResults)) {
    return "Vitest failure report did not contain test results.";
  }
  const tuples = report.testResults.flatMap((result) => {
    if (!Array.isArray(result.assertionResults) || typeof result.name !== "string") {
      return [];
    }
    const file = relative(root, result.name).replaceAll("\\", "/");
    return result.assertionResults.flatMap((assertion) => (
      assertion.status === "failed"
        ? [
            `${file} :: ${assertionTestName(assertion)} `
              + `[class=${vitestFailureClass(assertion)}, `
              + `duration=${vitestFailureDuration(assertion)}]`,
          ]
        : []
    ));
  });
  if (tuples.length === 0) {
    return "Vitest failure report did not contain a failed test tuple.";
  }
  return [
    "Vitest failed test tuples:",
    ...tuples.slice(0, 20).map((tuple) => `- ${tuple}`),
    tuples.length > 20 ? `- ${tuples.length - 20} additional failures omitted` : "",
  ].filter(Boolean).join("\n");
}

export function assertStage42VitestReport(input) {
  if (typeof input.project !== "string") {
    fail("Stage 4.2 Vitest evidence must be bound to one executed project.");
  }
  if (input.expectedCases.some(({ project }) => project !== input.project)) {
    fail("Stage 4.2 Vitest evidence is outside the executed project.");
  }
  if (
    typeof input.report !== "object"
    || input.report === null
    || input.report.success !== true
    || !Array.isArray(input.report.testResults)
  ) fail("Stage 4.2 Vitest evidence report is invalid or reports a failed run.");
  const observed = new Map();
  for (const result of input.report.testResults) {
    if (!Array.isArray(result.assertionResults) || typeof result.name !== "string") {
      fail("Stage 4.2 Vitest evidence report is invalid.");
    }
    const file = relative(input.repositoryRoot, result.name).replaceAll("\\", "/");
    for (const assertion of result.assertionResults) {
      const key = `${file}\0${assertionTestName(assertion)}`;
      const statuses = observed.get(key) ?? [];
      statuses.push(assertion.status);
      observed.set(key, statuses);
    }
  }
  const passed = [];
  for (const expected of input.expectedCases) {
    const statuses = observed.get(`${expected.file}\0${expected.testName}`) ?? [];
    if (statuses.length !== 1) {
      fail(statuses.length === 0
        ? `Stage 4.2 Vitest evidence is missing: ${expected.id}.`
        : `Stage 4.2 Vitest evidence is duplicated: ${expected.id}.`);
    }
    if (statuses[0] !== "passed") {
      fail(
        `Stage 4.2 Vitest evidence did not pass: ${expected.id} (${String(statuses[0])}).`,
      );
    }
    passed.push(expected.id);
  }
  return Object.freeze(passed);
}

function jsonLines(output) {
  return output.split(/\r?\n/u).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

export function assertStage42CalDavProfileOutput(
  output,
  expectedCommit,
  expectedIds,
) {
  const matches = jsonLines(output).filter((entry) => (
    entry?.caseId === "M4.2-T04-CALDAV-CLIENT-PROFILES"
  ));
  if (matches.length !== 1) {
    fail("Stage 4.2 CalDAV profile output is missing or duplicated.");
  }
  const value = matches[0];
  if (value.status !== "pass" || value.sourceCommit !== expectedCommit) {
    fail("Stage 4.2 CalDAV profile output is failed or bound to another commit.");
  }
  if (!arraysEqual(value.profileResultIds ?? [], expectedIds)) {
    fail("Stage 4.2 CalDAV profile identifiers are incomplete or changed.");
  }
  return Object.freeze([...expectedIds]);
}

function summaryObject(value, detail) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`Stage 4.2 CalDAV gate summary ${detail} is invalid.`);
  }
  return value;
}

function exactSummaryKeys(value, expected, detail) {
  const actual = Object.keys(value).sort();
  const target = [...expected].sort();
  if (
    actual.length !== target.length
    || actual.some((key, index) => key !== target[index])
  ) fail(`Stage 4.2 CalDAV gate summary ${detail} fields changed.`);
}

export function summarizeStage42CalDavProfileEvidence(evidence) {
  if (!Array.isArray(evidence?.profileResults)) {
    fail("Stage 4.2 validated CalDAV aggregate profile results are missing.");
  }
  const applicationPasswordIds = new Set();
  const credentialFingerprints = new Set();
  const profiles = evidence.profileResults.map((result) => {
    applicationPasswordIds.add(result.applicationPassword.applicationPasswordId);
    credentialFingerprints.add(result.applicationPassword.secretFingerprint);
    return Object.freeze({
      cleanup: Object.freeze({
        hostClosed: result.cleanup.hostClosed,
        temporaryDirectoryRemoved: result.cleanup.temporaryDirectoryRemoved,
      }),
      profileDigest: result.profileDigest,
      profileId: result.profileId,
      requestCount: result.requests.length,
      traceDigest: result.traceDigest,
    });
  });
  return Object.freeze({
    aggregateResultId: "M4.2-T04-CALDAV-CLIENT-PROFILES",
    credentialUniqueness: Object.freeze({
      credentialFingerprintCount: credentialFingerprints.size,
      issuedCredentialCount: applicationPasswordIds.size,
    }),
    profiles: Object.freeze(profiles),
    scenario: "stage-4-2-caldav-profile-summary",
    sourceCommit: evidence.sourceCommit,
  });
}

export function assertStage42CalDavGateSummary(input, options) {
  const summary = summaryObject(input, "root");
  exactSummaryKeys(summary, [
    "aggregateResultId",
    "credentialUniqueness",
    "profiles",
    "scenario",
    "sourceCommit",
  ], "root");
  if (
    summary.aggregateResultId !== "M4.2-T04-CALDAV-CLIENT-PROFILES"
    || summary.scenario !== "stage-4-2-caldav-profile-summary"
  ) fail("Stage 4.2 CalDAV gate summary aggregate result identifier changed.");
  if (summary.sourceCommit !== options.expectedCommit) {
    fail("Stage 4.2 CalDAV gate summary source commit changed.");
  }
  if (
    !Array.isArray(summary.profiles)
    || summary.profiles.length !== options.expectedProfiles.length
  ) fail("Stage 4.2 CalDAV gate summary profile coverage changed.");
  const profiles = summary.profiles.map((entry, index) => {
    const profile = summaryObject(entry, "profile");
    exactSummaryKeys(profile, [
      "cleanup",
      "profileDigest",
      "profileId",
      "requestCount",
      "traceDigest",
    ], "profile");
    const expected = options.expectedProfiles[index];
    if (
      expected === undefined
      || profile.profileId !== expected.profileId
      || profile.profileDigest !== expected.profileDigest
    ) fail("Stage 4.2 CalDAV gate summary profile identifier or digest changed.");
    if (profile.requestCount !== 13) {
      fail("Stage 4.2 CalDAV gate summary request count changed.");
    }
    if (typeof profile.traceDigest !== "string" || !/^[a-f0-9]{64}$/u.test(
      profile.traceDigest,
    )) fail("Stage 4.2 CalDAV gate summary trace digest is invalid.");
    const cleanup = summaryObject(profile.cleanup, "cleanup");
    exactSummaryKeys(
      cleanup,
      ["hostClosed", "temporaryDirectoryRemoved"],
      "cleanup",
    );
    if (
      cleanup.hostClosed !== true
      || cleanup.temporaryDirectoryRemoved !== true
    ) fail("Stage 4.2 CalDAV gate summary cleanup is incomplete.");
    return Object.freeze({
      cleanup: Object.freeze({
        hostClosed: true,
        temporaryDirectoryRemoved: true,
      }),
      profileDigest: profile.profileDigest,
      profileId: profile.profileId,
      requestCount: profile.requestCount,
      traceDigest: profile.traceDigest,
    });
  });
  const uniqueness = summaryObject(
    summary.credentialUniqueness,
    "credential uniqueness",
  );
  exactSummaryKeys(uniqueness, [
    "credentialFingerprintCount",
    "issuedCredentialCount",
  ], "credential uniqueness");
  if (
    uniqueness.credentialFingerprintCount !== profiles.length
    || uniqueness.issuedCredentialCount !== profiles.length
  ) fail("Stage 4.2 CalDAV gate summary credential uniqueness proof changed.");
  return Object.freeze({
    aggregateResultId: "M4.2-T04-CALDAV-CLIENT-PROFILES",
    credentialUniqueness: Object.freeze({
      credentialFingerprintCount: profiles.length,
      issuedCredentialCount: profiles.length,
    }),
    profiles: Object.freeze(profiles),
    scenario: "stage-4-2-caldav-profile-summary",
    sourceCommit: options.expectedCommit,
  });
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

export function currentStage42Commands(evidenceDirectory) {
  const unitReport = join(evidenceDirectory, "unit.json");
  const integrationReport = join(evidenceDirectory, "integration.json");
  const referenceReport = join(evidenceDirectory, "reference.json");
  return Object.freeze([
    {
      label: "Validate Stage 4.2 commit history and repository scope",
      command: process.execPath,
      arguments: ["scripts/verify-stage-4-2.mjs", "--validate-repository-scope"],
    },
    {
      label: "Require healthy PostgreSQL and MySQL endpoints",
      command: "pnpm",
      arguments: [
        "--filter", "@reserbase/typeorm", "exec", process.execPath,
        "-e", databasePreflight,
      ],
    },
    {
      label: "Record supported Node.js version",
      command: process.execPath,
      arguments: ["--version"],
      evidence: Object.freeze({ name: "node", type: "version" }),
    },
    {
      label: "Record exact pnpm version",
      command: "pnpm",
      arguments: ["--version"],
      evidence: Object.freeze({ name: "pnpm", type: "version" }),
    },
    {
      label: "Record agent-browser version",
      command: "agent-browser",
      arguments: ["--version"],
      evidence: Object.freeze({ name: "agent-browser", type: "version" }),
    },
    { label: "Build the complete workspace serially", command: "pnpm", arguments: ["build:verification"] },
    { label: "Type-check the complete workspace serially", command: "pnpm", arguments: ["typecheck:verification"] },
    {
      label: "Run Stage 4 and Stage 4.2 unit evidence with JSON results",
      ...vitestCommand([
        "exec", "vitest", "run", "--config", "vitest.config.ts", "--project", "unit",
      ], unitReport, "unit"),
    },
    {
      label: "Run Stage 4 integration evidence with JSON results",
      ...vitestCommand([
        "exec", "vitest", "run", "--config", "vitest.config.ts", "--project", "integration",
      ], integrationReport, "integration"),
    },
    {
      label: "Build the optimized reference host",
      command: "pnpm",
      arguments: ["--filter", "@reserbase/reference-next", "build"],
    },
    {
      label: "Run exhaustive optimized reference evidence with JSON results",
      ...vitestCommand([
        "--dir", "apps/reference-next", "exec", "vitest", "run", "--config",
        "vitest.config.ts", "test/operation-composition.test.ts",
        "test/public-api.test.ts", "test/administration.test.ts",
        "test/production-server.test.ts", "test/oauth-endpoints.test.ts",
        "test/auth-browser.test.ts", "test/shared-auth-persistence.test.ts",
      ], referenceReport, "reference"),
    },
    { label: "Check package boundaries", command: "pnpm", arguments: ["check:boundaries"] },
    {
      label: "Run hermetic CalDAV client-profile acceptance",
      command: process.execPath,
      arguments: [
        "tests/stage-4-2-caldav-profile-acceptance.mjs",
        "--evidence-dir",
        join(evidenceDirectory, "caldav-profiles"),
      ],
      evidence: Object.freeze({
        evidencePath: join(
          evidenceDirectory,
          "caldav-profiles",
          "caldav-profile-acceptance.json",
        ),
        type: "caldav-profiles",
      }),
    },
    {
      label: "Run real Stage 4 interaction browser acceptance",
      command: "pnpm",
      arguments: ["test:stage-4:browser"],
      evidence: Object.freeze({ type: "browser" }),
    },
  ]);
}

export function minimumSourceStage42Commands(evidenceDirectory) {
  return currentStage42Commands(evidenceDirectory).filter(({ label }) => ![
    "Validate Stage 4.2 commit history and repository scope",
    "Record agent-browser version",
    "Run real Stage 4 interaction browser acceptance",
  ].includes(label));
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

async function loadTestingModule(root) {
  const url = pathToFileURL(resolve(root, "packages/testing/dist/index.js"));
  url.searchParams.set("stage42Verification", String(Date.now()));
  return import(url.href);
}

async function loadExpectedEvidence(root) {
  const module = await loadTestingModule(root);
  return module.assertStage42ExpectedStage5Readiness(
    module.STAGE_4_2_EXPECTED_STAGE_5_READINESS,
  );
}

async function loadCalDavProfiles(root, module) {
  const fixtureRoot = resolve(
    root,
    "packages/caldav/test/fixtures/client-profiles",
  );
  const manifest = JSON.parse(await readFile(
    resolve(fixtureRoot, "manifest.json"),
    "utf8",
  ));
  const requestBodies = Object.fromEntries(await Promise.all(
    module.STAGE_4_2_CALDAV_CLIENT_PROFILE_IDS.map(async (profileId) => [
      profileId,
      JSON.parse(await readFile(
        resolve(fixtureRoot, profileId, "request-bodies.json"),
        "utf8",
      )),
    ]),
  ));
  return module.assertStage42CalDavClientProfiles({ manifest, requestBodies });
}

export async function captureStage42RepositoryState(
  root,
  expectedCommit,
  inputEnvironment = {},
) {
  if (
    typeof expectedCommit !== "string"
    || !/^[a-f0-9]{40}$/u.test(expectedCommit)
  ) fail("Stage 4.2 exact gate commit is missing or invalid.");
  const environment = { ...process.env, ...inputEnvironment };
  const [state, headOutput] = await Promise.all([
    captureRepositoryState(root),
    executeChecked("git", ["rev-parse", "HEAD"], root, environment),
  ]);
  const head = headOutput.trim();
  if (head !== expectedCommit) {
    fail("Stage 4.2 repository HEAD differs from the exact gate commit.");
  }
  return Object.freeze({
    ...state,
    trackedObjectIds: Buffer.concat([
      state.trackedObjectIds,
      Buffer.from(`HEAD\0${head}\0`),
    ]),
  });
}

async function minimumSourceDigest(root) {
  const hash = createHash("sha256");
  async function visit(directory, relativeDirectory = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isDirectory() && minimumGeneratedDirectoryNames.has(entry.name)) {
        continue;
      }
      const path = relativeDirectory === ""
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      const absolute = join(directory, entry.name);
      const metadata = await lstat(absolute);
      if (entry.isDirectory()) {
        hash.update(`directory\0${path}\0${metadata.mode & 0o777}\0`);
        await visit(absolute, path);
      } else if (entry.isFile()) {
        const contents = await readFile(absolute);
        hash.update(
          `file\0${path}\0${metadata.mode & 0o777}\0${contents.byteLength}\0`,
        );
        hash.update(contents);
      } else if (entry.isSymbolicLink()) {
        hash.update(
          `symlink\0${path}\0${metadata.mode & 0o777}\0${await readlink(absolute)}\0`,
        );
      } else {
        fail(`Stage 4.2 minimum source contains unsupported entry: ${path}.`);
      }
    }
  }
  await visit(root);
  return Buffer.from(hash.digest("hex"));
}

export async function captureStage42MinimumSourceState(root, baselineRoot) {
  const digest = await minimumSourceDigest(root);
  if (baselineRoot !== undefined) {
    if (typeof baselineRoot !== "string" || !isAbsolute(baselineRoot)) {
      fail("RESERBASE_STAGE4_2_SOURCE_ROOT must name the absolute clean archive source baseline.");
    }
    const baselineDigest = await minimumSourceDigest(baselineRoot);
    if (!digest.equals(baselineDigest)) {
      fail("Stage 4.2 minimum workspace does not match the clean archive source baseline.");
    }
  }
  return Object.freeze({
    trackedDiff: Buffer.from(digest),
    trackedObjectIds: Buffer.from(digest),
    untrackedPaths: Buffer.alloc(0),
  });
}

function assertVersion(name, output) {
  const value = output.trim();
  if (name === "node") {
    const match = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(value);
    if (match === null) fail("Stage 4.2 Node.js version output is invalid.");
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (!((major === 22 && minor >= 24) || (major === 24 && minor >= 11) || major > 24)) {
      fail(`Stage 4.2 Node.js version is outside the supported range: ${value}.`);
    }
  } else if (name === "pnpm" && value !== pnpmVersion) {
    fail(`Stage 4.2 pnpm version must be ${pnpmVersion}, received ${value}.`);
  } else if (name === "agent-browser" && value.length === 0) {
    fail("Stage 4.2 agent-browser version output is empty.");
  }
  return value;
}

export async function runStage42Commands(commands, options = {}) {
  const root = options.repositoryRoot ?? repositoryRoot;
  const environment = { ...process.env, ...(options.environment ?? {}) };
  if (
    options.minimumSource === true
    && (
      typeof environment.RESERBASE_STAGE4_2_SOURCE_ROOT !== "string"
      || !isAbsolute(environment.RESERBASE_STAGE4_2_SOURCE_ROOT)
    )
  ) {
    fail(
      "RESERBASE_STAGE4_2_SOURCE_ROOT must name the absolute clean archive source baseline.",
    );
  }
  const dependencies = options.dependencies ?? {
    captureState: options.minimumSource === true
      ? (captureRoot) => captureStage42MinimumSourceState(
        captureRoot,
        environment.RESERBASE_STAGE4_2_SOURCE_ROOT,
      )
      : (captureRoot) => captureStage42RepositoryState(
        captureRoot,
        environment.RESERBASE_STAGE4_2_COMMIT,
        environment,
      ),
    execute: executeVerificationCommand,
    signals: { subscribe: signalSubscription },
    writeStderr: (value) => process.stderr.write(value),
    writeStdout: (value) => process.stdout.write(value),
  };
  const initial = await dependencies.captureState(root);
  const commandEvidence = [];
  const evidenceIds = [];
  const runtimeVersions = {};
  let caldavProfileSummary;
  let controller;
  let expected;
  let interruptedBy;
  let primaryError;
  const unsubscribe = dependencies.signals.subscribe((signal) => {
    interruptedBy ??= signal;
    controller?.abort(signal);
  });
  try {
    for (const command of commands) {
      dependencies.writeStdout(`[Stage 4.2] ${command.label}\n`);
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
          if (command.evidence !== undefined) machineOutput += value;
        },
      });
      controller = undefined;
      if (machineOutput === "" && typeof execution.stdout === "string") {
        machineOutput = execution.stdout;
      }
      const durationMilliseconds = Date.now() - startedAt;
      commandEvidence.push(Object.freeze({
        durationMilliseconds,
        exitCode: execution.exitCode,
        label: command.label,
        signal: execution.signal,
      }));
      const cleanupDiagnostics = execution.cleanupDiagnostics ?? [];
      if (execution.exitCode !== 0 || cleanupDiagnostics.length > 0) {
        const exitCode = execution.exitCode === 0 ? 1 : execution.exitCode;
        const evidenceDiagnostics = command.evidence?.type === "vitest"
          ? await failedVitestTupleSummary(command.evidence, root)
          : "";
        fail([
          `${command.label} failed with exit code ${exitCode}.`,
          `Command duration: ${durationMilliseconds} ms.`,
          execution.signal === null ? "" : `Signal: ${execution.signal}.`,
          execution.stdout === "" ? "" : `stdout:\n${execution.stdout.trimEnd()}`,
          execution.stderr === "" ? "" : `stderr:\n${execution.stderr.trimEnd()}`,
          cleanupDiagnostics.length === 0
            ? ""
            : `Cleanup diagnostics:\n${cleanupDiagnostics.join("\n")}`,
          evidenceDiagnostics,
        ].filter(Boolean).join("\n"), exitCode);
      }
      if (command.evidence?.type === "vitest") {
        expected ??= await (
          dependencies.loadExpectedEvidence ?? loadExpectedEvidence
        )(root);
        const report = JSON.parse(await readFile(command.evidence.reportPath, "utf8"));
        const reliabilityCases = [
          ...expected.raceWorkerCases,
          ...expected.processTreeCases,
        ];
        const cases = [
          ...expected.stage41.vitestCases.filter(({ project }) => (
            command.evidence.project === project
          )),
          ...reliabilityCases.filter(({ project }) => (
            command.evidence.project === project
          )),
        ];
        const ids = assertStage42VitestReport({
          expectedCases: cases,
          project: command.evidence.project,
          report,
          repositoryRoot: root,
        });
        evidenceIds.push(...ids);
        dependencies.writeStdout(`${JSON.stringify({
          evidenceIds: ids,
          project: command.evidence.project,
          scenario: "stage-4-2-vitest",
        })}\n`);
      } else if (command.evidence?.type === "browser") {
        expected ??= await (
          dependencies.loadExpectedEvidence ?? loadExpectedEvidence
        )(root);
        const ids = assertStage41BrowserEvidence(
          machineOutput,
          expected.stage41.browserFlowResultIds,
        );
        evidenceIds.push(...ids);
      } else if (command.evidence?.type === "caldav-profiles") {
        expected ??= await (
          dependencies.loadExpectedEvidence ?? loadExpectedEvidence
        )(root);
        const commit = environment.RESERBASE_STAGE4_2_COMMIT;
        if (typeof commit !== "string") fail("Stage 4.2 gate commit is missing.");
        const ids = assertStage42CalDavProfileOutput(
          machineOutput,
          commit,
          expected.caldavClientProfileResultIds,
        );
        const validation = dependencies.validateCalDavProfileEvidence === undefined
          ? await (async () => {
              const module = await loadTestingModule(root);
              const profiles = await loadCalDavProfiles(root, module);
              const evidence = module.assertStage42CalDavProfileEvidence(
                JSON.parse(await readFile(command.evidence.evidencePath, "utf8")),
                { expectedCommit: commit, profiles },
              );
              return { evidence, profiles };
            })()
          : await dependencies.validateCalDavProfileEvidence({
              command,
              expectedCommit: commit,
              repositoryRoot: root,
            });
        const { evidence, profiles } = validation;
        if (!arraysEqual(
          evidence.profileResults.map(({ resultId }) => resultId),
          expected.caldavClientProfileResultIds,
        )) fail("Stage 4.2 CalDAV profile evidence identifiers changed.");
        if (caldavProfileSummary !== undefined) {
          fail("Stage 4.2 CalDAV profile evidence is duplicated.");
        }
        caldavProfileSummary = assertStage42CalDavGateSummary(
          summarizeStage42CalDavProfileEvidence(evidence),
          { expectedCommit: commit, expectedProfiles: profiles },
        );
        evidenceIds.push(...ids);
        dependencies.writeStdout(`${JSON.stringify(caldavProfileSummary)}\n`);
      } else if (command.evidence?.type === "version") {
        runtimeVersions[command.evidence.name] = assertVersion(
          command.evidence.name,
          machineOutput,
        );
      }
    }
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  } finally {
    controller = undefined;
    unsubscribe();
  }
  let hygiene;
  try {
    const final = await dependencies.captureState(root);
    hygiene = compareRepositoryStates(initial, final);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const message = `Stage 4.2 verification changed repository state: ${detail}`;
    primaryError = primaryError === undefined
      ? new Stage42VerificationError(message)
      : new Stage42VerificationError(
          `${primaryError.message}\n${message}`,
          primaryError.exitCode ?? 1,
        );
  }
  if (hygiene !== undefined && !Object.values(hygiene).every(Boolean)) {
    const changed = Object.entries(hygiene)
      .filter(([, unchanged]) => !unchanged)
      .map(([name]) => name)
      .join(", ");
    const message = `Stage 4.2 verification changed repository state: ${changed}.`;
    primaryError = primaryError === undefined
      ? new Stage42VerificationError(message)
      : new Stage42VerificationError(
          `${primaryError.message}\n${message}`,
          primaryError.exitCode ?? 1,
        );
  }
  if (interruptedBy !== undefined) {
    primaryError = new Stage42VerificationError(
      primaryError === undefined
        ? `Stage 4.2 verification was interrupted by ${interruptedBy}.`
        : `${primaryError.message}\nStage 4.2 verification was interrupted by ${interruptedBy}.`,
      interruptedBy === "SIGINT" ? 130 : 143,
    );
  }
  if (primaryError !== undefined) throw primaryError;
  if (hygiene === undefined) fail("Stage 4.2 repository hygiene result is missing.");
  return Object.freeze({
    ...(caldavProfileSummary === undefined ? {} : { caldavProfileSummary }),
    commands: Object.freeze(commandEvidence),
    evidenceIds: Object.freeze(evidenceIds),
    hygiene,
    processCleanup: "pass",
    runtimeVersions: Object.freeze(runtimeVersions),
  });
}

async function executeChecked(command, arguments_, root, environment) {
  const result = await executeVerificationCommand({
    arguments: arguments_,
    command,
    cwd: root,
    environment,
  });
  if (result.exitCode !== 0 || (result.cleanupDiagnostics ?? []).length > 0) {
    fail([
      `${command} ${arguments_.join(" ")} failed with exit code ${result.exitCode}.`,
      result.stdout,
      result.stderr,
      ...(result.cleanupDiagnostics ?? []),
    ].filter(Boolean).join("\n"), result.exitCode === 0 ? 1 : result.exitCode);
  }
  return result.stdout;
}

export async function stage42RepositoryFamilyBoundary(
  root,
  inputEnvironment = {},
) {
  const environment = { ...process.env, ...inputEnvironment };
  const commonDirectory = (await executeChecked(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    root,
    environment,
  )).trim();
  const boundary = dirname(commonDirectory);
  try {
    return realpathSync(boundary);
  } catch (error) {
    fail(
      `Stage 4.2 repository-family boundary is invalid: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
}

function arrayLiteral(source, declaration) {
  const start = source.indexOf(declaration);
  if (start < 0) fail(`Stage 4.2 scope declaration is missing: ${declaration}.`);
  const end = source.indexOf("] as const", start);
  if (end < 0) fail(`Stage 4.2 scope declaration is incomplete: ${declaration}.`);
  return [...source.slice(start, end).matchAll(/"([^"]+)"/gu)]
    .map((match) => match[1]);
}

function expectedOperationBaseline(source) {
  const match = source.match(
    /STAGE_4_OPERATION_BASELINE_COMMIT\s*=\s*\n?\s*"([a-f0-9]{40})"/u,
  );
  if (match === null) fail("Stage 4 operation baseline commit is missing.");
  return match[1];
}

export async function stage42RepositoryStatusPaths(
  root,
  inputEnvironment = {},
) {
  const environment = { ...process.env, ...inputEnvironment };
  return (await executeChecked(
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    root,
    environment,
  )).split("\0").filter(Boolean);
}

async function validateRepositoryScope(root, environment) {
  const statusPaths = await stage42RepositoryStatusPaths(root, environment);
  const baselineSource = await readFile(
    resolve(root, "packages/testing/src/stage-4/identity-calendar-matrix.ts"),
    "utf8",
  );
  if (expectedOperationBaseline(baselineSource) !== stage4OperationBaselineCommit) {
    fail("Stage 4.2 operation baseline commit is changed.");
  }
  const expectedOperationIds = arrayLiteral(
    baselineSource,
    "export const STAGE_4_OPERATION_IDS = Object.freeze([",
  );
  const expectedMigrationIds = arrayLiteral(
    baselineSource,
    "export const STAGE_4_MIGRATION_IDS = Object.freeze([",
  );
  const serverSource = await readFile(
    resolve(root, "packages/server/src/operations/core-operation-catalog.ts"),
    "utf8",
  );
  const operationIds = arrayLiteral(
    serverSource,
    "export const CORE_OPERATION_IDS = Object.freeze([",
  );
  await executeChecked(
    "git",
    ["merge-base", "--is-ancestor", stage41GateCommit, "HEAD"],
    root,
    environment,
  );
  const rawLog = (await executeChecked(
    "git",
    ["log", "--reverse", "--format=%H%x00%s", `${stage41GateCommit}..HEAD`],
    root,
    environment,
  )).trimEnd();
  const commitHistory = rawLog === "" ? [] : rawLog.split("\n").map((line) => {
    const separator = line.indexOf("\0");
    return Object.freeze({
      commit: separator < 0 ? "" : line.slice(0, separator),
      subject: separator < 0 ? line : line.slice(separator + 1),
    });
  });
  const expectedCommit = environment.RESERBASE_STAGE4_2_COMMIT;
  if (
    typeof expectedCommit !== "string"
    || !/^[a-f0-9]{40}$/u.test(expectedCommit)
    || commitHistory.at(-1)?.commit !== expectedCommit
  ) fail("Stage 4.2 repository scope is not bound to the exact gate commit.");
  const changedPaths = (await executeChecked(
    "git",
    [
      "diff", "--name-only", "--diff-filter=ACDMRTUXB", "-z",
      `${STAGE42_RELIABILITY_TASK_COMMITS.at(-1).commit}..HEAD`, "--",
    ],
    root,
    environment,
  )).split("\0").filter(Boolean);
  const [postgresFiles, mysqlFiles, sqliteFiles] = await Promise.all([
    readdir(resolve(root, "packages/typeorm/src/migrations/postgres")),
    readdir(resolve(root, "packages/typeorm/src/migrations/mysql")),
    readdir(resolve(root, "packages/typeorm/src/migrations/sqlite")),
  ]);
  const expectedDialects = {
    mysql: expectedMigrationIds.filter((id) => id !== "0000000000002-protocol-record"),
    postgres: expectedMigrationIds.filter((id) => id !== "0000000000002-protocol-record"),
    sqlite: expectedMigrationIds,
  };
  const actualDialects = {
    mysql: migrationIdsFromFileNames(mysqlFiles),
    postgres: migrationIdsFromFileNames(postgresFiles),
    sqlite: migrationIdsFromFileNames(sqliteFiles),
  };
  for (const dialect of ["postgres", "mysql", "sqlite"]) {
    if (!arraysEqual(actualDialects[dialect], expectedDialects[dialect])) {
      const unexpected = actualDialects[dialect].find(
        (id) => !expectedDialects[dialect].includes(id),
      );
      fail(
        unexpected !== undefined && (migrationOrdinal(unexpected) ?? 0) >= 18
          ? `Stage 5 migration 18 or later is present in ${dialect}: ${unexpected}.`
          : `Stage 4.2 ${dialect} migration catalog is incomplete or changed.`,
      );
    }
  }
  const expected = {
    changedPaths: STAGE42_CHANGED_PATHS,
    commitHistory: [
      ...STAGE42_RELIABILITY_TASK_COMMITS,
      priorClosureCommit,
      clientProfileCommit,
      commitHistory.at(-1),
    ],
    migrationIds: expectedMigrationIds,
    operationIds: expectedOperationIds,
  };
  return assertStage42RepositoryObservation({
    changedPaths,
    commitHistory,
    migrationIds: expectedMigrationIds,
    operationIds,
    statusPaths,
  }, expected);
}

async function assertCleanSource(sourceDirectory) {
  const violations = [];
  async function visit(directory, relativeDirectory = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = relativeDirectory === ""
        ? entry.name
        : `${relativeDirectory}/${entry.name}`;
      if (
        forbiddenSourceNames.has(entry.name)
        || databaseFilePattern.test(entry.name)
      ) violations.push(path);
      else if (entry.isDirectory()) await visit(join(directory, entry.name), path);
    }
  }
  await visit(sourceDirectory);
  if (violations.length > 0) {
    fail(`Stage 4.2 minimum source contains forbidden paths: ${violations.join(", ")}.`);
  }
}

async function sourceDigest(sourceDirectory) {
  return (await minimumSourceDigest(sourceDirectory)).toString("utf8");
}

export async function prepareStage42MinimumSource(options = {}) {
  const root = options.repositoryRoot ?? repositoryRoot;
  const environment = { ...process.env, ...(options.environment ?? {}) };
  const observedHead = (await executeChecked(
    "git",
    ["rev-parse", "HEAD"],
    root,
    environment,
  )).trim();
  const commit = options.commit ?? observedHead;
  if (!/^[a-f0-9]{40}$/u.test(commit)) {
    fail("Stage 4.2 minimum source gate commit is invalid.");
  }
  if (observedHead !== commit) {
    fail("Stage 4.2 minimum source HEAD changed from the exact gate commit.");
  }
  const tree = (await executeChecked(
    "git",
    ["rev-parse", `${commit}^{tree}`],
    root,
    environment,
  )).trim();
  const status = (await executeChecked(
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    root,
    environment,
  )).split("\0").filter(Boolean);
  if (status.length > 0) {
    fail(`Stage 4.2 minimum source requires a clean gate commit without overlays: ${status.join(", ")}.`);
  }
  const temporaryDirectory = await mkdtemp(
    join(tmpdir(), "reserbase-stage-4-2-minimum-"),
  );
  const archive = join(temporaryDirectory, "source.tar");
  const sourceDirectory = join(temporaryDirectory, "source");
  await mkdir(sourceDirectory);
  try {
    await executeChecked(
      "git",
      ["archive", "--format=tar", "--output", archive, commit],
      root,
      environment,
    );
    const finalHead = (await executeChecked(
      "git",
      ["rev-parse", "HEAD"],
      root,
      environment,
    )).trim();
    if (finalHead !== commit) {
      fail("Stage 4.2 minimum source HEAD changed while archiving the exact gate commit.");
    }
    await executeChecked(
      "tar",
      ["-xf", archive, "-C", sourceDirectory],
      root,
      environment,
    );
    await rm(archive, { force: true });
    await assertCleanSource(sourceDirectory);
    return Object.freeze({
      commit,
      sourceDigest: await sourceDigest(sourceDirectory),
      sourceDirectory,
      temporaryDirectory,
      tree,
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
    : ["--env", name]);
}

export function minimumStage42Command(
  sourceDirectory,
  containerName,
  commit,
  environment,
) {
  const command = [
    "set -eu",
    "cp -a /source /workspace",
    "cd /workspace",
    `npm install --global pnpm@${pnpmVersion}`,
    `test \"$(node --version)\" = \"v${minimumNodeVersion}\"`,
    `test \"$(pnpm --version)\" = \"${pnpmVersion}\"`,
    "pnpm install --frozen-lockfile",
    "pnpm verify:stage-4-2 --minimum-source",
  ].join("\n");
  return Object.freeze({
    label: `Run Stage 4.2 clean-source verification on Node.js ${minimumNodeVersion}`,
    command: "docker",
    arguments: [
      "run", "--name", containerName,
      "--add-host", "host.docker.internal:host-gateway",
      "--volume", `${sourceDirectory}:/source:ro`,
      "--env", "NEXT_TELEMETRY_DISABLED=1",
      "--env", "RESERBASE_MYSQL_HOST=host.docker.internal",
      "--env", "RESERBASE_POSTGRES_HOST=host.docker.internal",
      "--env", `RESERBASE_STAGE4_2_COMMIT=${commit}`,
      "--env", "RESERBASE_STAGE4_2_REPOSITORY_BOUNDARY=/workspace",
      "--env", "RESERBASE_STAGE4_2_SOURCE_ROOT=/source",
      ...forwardedDatabaseEnvironment(environment),
      `node:${minimumNodeVersion}-bookworm`,
      "sh", "-euc", command,
    ],
  });
}

function outputContainsAbsentContainer(result) {
  return /No such (?:container|object)/iu.test(
    `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  );
}

function assertStage42MinimumContainerCleanup(
  containerName,
  removal,
  inspection,
) {
  const removalDiagnostics = removal.cleanupDiagnostics ?? [];
  const inspectionDiagnostics = inspection.cleanupDiagnostics ?? [];
  const removalPassed = removal.exitCode === 0
    && removal.signal === null
    && removalDiagnostics.length === 0;
  const removalConfirmedAbsent = removal.exitCode === 1
    && removal.signal === null
    && removalDiagnostics.length === 0
    && outputContainsAbsentContainer(removal);
  if (!removalPassed && !removalConfirmedAbsent) {
    fail([
      `Stage 4.2 minimum container cleanup failed for ${containerName}.`,
      removal.stderr,
      ...removalDiagnostics,
    ].filter(Boolean).join("\n"));
  }
  if (
    inspection.exitCode !== 1
    || inspection.signal !== null
    || inspectionDiagnostics.length > 0
    || !outputContainsAbsentContainer(inspection)
  ) {
    fail([
      `Stage 4.2 minimum container remained or its absence could not be proved: ${containerName}.`,
      inspection.stdout,
      inspection.stderr,
      ...inspectionDiagnostics,
    ].filter(Boolean).join("\n"));
  }
}

function appendStage42CleanupError(primaryError, cleanupError) {
  if (primaryError === undefined) return cleanupError;
  if (cleanupError === undefined) return primaryError;
  const primary = primaryError instanceof Error
    ? primaryError
    : new Error(String(primaryError));
  const cleanup = cleanupError instanceof Error
    ? cleanupError
    : new Error(String(cleanupError));
  return new Stage42VerificationError(
    `${primary.message}\n${cleanup.message}`,
    primary.exitCode ?? 1,
  );
}

function assertStage42MinimumContainerOom(
  containerName,
  inspection,
  primaryError,
) {
  const diagnostics = inspection.cleanupDiagnostics ?? [];
  const output = inspection.stdout.trim();
  if (
    inspection.exitCode === 0
    && inspection.signal === null
    && diagnostics.length === 0
  ) {
    if (output === "false") return;
    if (output === "true") {
      fail(
        `Stage 4.2 minimum container ${containerName} was OOM-killed in the constrained two-gigabyte environment.`,
        primaryError?.exitCode ?? 137,
      );
    }
  }
  if (
    primaryError !== undefined
    && inspection.exitCode === 1
    && inspection.signal === null
    && diagnostics.length === 0
    && outputContainsAbsentContainer(inspection)
  ) return;
  fail([
    `Stage 4.2 minimum container OOM state could not be inspected for ${containerName}.`,
    inspection.stdout,
    inspection.stderr,
    ...diagnostics,
  ].filter(Boolean).join("\n"), primaryError?.exitCode ?? 1);
}

export async function runStage42MinimumContainer(
  command,
  containerName,
  options = {},
) {
  const root = options.repositoryRoot ?? repositoryRoot;
  const environment = { ...process.env, ...(options.environment ?? {}) };
  const runCommands = options.dependencies?.runCommands ?? runStage42Commands;
  const execute = options.dependencies?.execute ?? executeVerificationCommand;
  let gateResult;
  let primaryError;
  try {
    gateResult = await runCommands([command], {
      environment,
      repositoryRoot: root,
    });
  } catch (error) {
    primaryError = error;
  }

  let oomInspection;
  try {
    oomInspection = await execute({
      arguments: ["inspect", "--format", "{{.State.OOMKilled}}", containerName],
      command: "docker",
      cwd: root,
      environment,
    });
    assertStage42MinimumContainerOom(
      containerName,
      oomInspection,
      primaryError,
    );
  } catch (error) {
    primaryError = appendStage42CleanupError(primaryError, error);
  }

  let removal;
  let inspection;
  let cleanupError;
  try {
    removal = await execute({
      arguments: ["rm", "--force", containerName],
      command: "docker",
      cwd: root,
      environment,
    });
  } catch (error) {
    cleanupError = new Stage42VerificationError(
      `Stage 4.2 minimum container removal could not run: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  try {
    inspection = await execute({
      arguments: ["container", "inspect", containerName],
      command: "docker",
      cwd: root,
      environment,
    });
  } catch (error) {
    cleanupError = appendStage42CleanupError(
      cleanupError,
      new Stage42VerificationError(
        `Stage 4.2 minimum container absence inspection could not run: ${error instanceof Error ? error.message : String(error)}.`,
      ),
    );
  }
  if (removal !== undefined && inspection !== undefined) {
    try {
      assertStage42MinimumContainerCleanup(containerName, removal, inspection);
    } catch (error) {
      cleanupError = appendStage42CleanupError(cleanupError, error);
    }
  }
  const combinedError = appendStage42CleanupError(primaryError, cleanupError);
  if (combinedError !== undefined) throw combinedError;
  return gateResult;
}

async function verifyCurrent() {
  const environment = { ...process.env };
  environment.RESERBASE_STAGE4_2_REPOSITORY_BOUNDARY =
    await stage42RepositoryFamilyBoundary(repositoryRoot, environment);
  const commit = (await executeChecked(
    "git", ["rev-parse", "HEAD"], repositoryRoot, environment,
  )).trim();
  environment.RESERBASE_STAGE4_2_COMMIT = commit;
  const evidenceDirectory = await mkdtemp(
    join(tmpdir(), "reserbase-stage-4-2-results-"),
  );
  try {
    return await runStage42Commands(currentStage42Commands(evidenceDirectory), {
      environment,
      repositoryRoot,
    });
  } finally {
    await rm(evidenceDirectory, { force: true, recursive: true });
  }
}

async function verifyMinimumSource() {
  const environment = { ...process.env };
  const evidenceDirectory = await mkdtemp(
    join(tmpdir(), "reserbase-stage-4-2-results-"),
  );
  try {
    return await runStage42Commands(
      minimumSourceStage42Commands(evidenceDirectory),
      { environment, minimumSource: true, repositoryRoot },
    );
  } finally {
    await rm(evidenceDirectory, { force: true, recursive: true });
  }
}

async function verifyMinimum() {
  const environment = { ...process.env };
  environment.RESERBASE_STAGE4_2_REPOSITORY_BOUNDARY =
    await stage42RepositoryFamilyBoundary(repositoryRoot, environment);
  const commit = (await executeChecked(
    "git", ["rev-parse", "HEAD"], repositoryRoot, environment,
  )).trim();
  environment.RESERBASE_STAGE4_2_COMMIT = commit;
  await validateRepositoryScope(repositoryRoot, environment);
  let prepared;
  try {
    prepared = await prepareStage42MinimumSource({
      commit,
      environment,
      repositoryRoot,
    });
    const containerName = `reserbase-stage-4-2-min-${randomBytes(12).toString("hex")}`;
    process.stdout.write(`[Stage 4.2] Minimum source SHA-256: ${prepared.sourceDigest}.\n`);
    const result = await runStage42MinimumContainer(
      minimumStage42Command(
        prepared.sourceDirectory,
        containerName,
        commit,
        environment,
      ),
      containerName,
      { environment, repositoryRoot },
    );
    return Object.freeze({ ...result, sourceDigest: prepared.sourceDigest });
  } finally {
    if (prepared !== undefined) {
      await rm(prepared.temporaryDirectory, { force: true, recursive: true });
    }
  }
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const arguments_ = process.argv.slice(2);
  let execution;
  if (arraysEqual(arguments_, ["--validate-repository-scope"])) {
    execution = validateRepositoryScope(repositoryRoot, process.env);
  } else if (arraysEqual(arguments_, ["--minimum-source"])) {
    execution = verifyMinimumSource();
  } else if (arraysEqual(arguments_, ["--minimum"])) {
    execution = verifyMinimum();
  } else if (arguments_.length === 0) {
    execution = verifyCurrent();
  } else {
    process.stderr.write(
      "Usage: node scripts/verify-stage-4-2.mjs [--minimum|--minimum-source|--validate-repository-scope]\n",
    );
    process.exitCode = 2;
  }
  execution?.catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof Stage42VerificationError
      ? error.exitCode
      : 1;
  });
}
