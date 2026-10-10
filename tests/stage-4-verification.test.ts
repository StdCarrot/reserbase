import { execFile, spawn } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { describe, expect, test } from "vitest";

import {
  STAGE4_MINIMUM_OVERLAY_PATHS,
  currentStage4Commands,
  prepareStage4MinimumSource,
  runStage4Commands,
  validateStage4MinimumOverlayPaths,
} from "../scripts/verify-stage-4.mjs";
import {
  STAGE41_IMPLEMENTATION_TASK_COMMITS,
  STAGE41_MINIMUM_OVERLAY_PATHS,
  assertStage41BrowserEvidence,
  assertStage41ClosurePaths,
  assertStage41CommitHistory,
  assertStage41MigrationCatalogs,
  assertStage41RepositoryObservation,
  assertStage41VitestReport,
  currentStage41Commands,
  migrationIdsFromFileNames,
  minimumStage41Command,
  minimumSourceStage41Commands,
  prepareStage41ClientEvidence,
  requireStage41ClientEvidencePath,
  runStage41Commands,
  validateStage41MinimumOverlayPaths,
} from "../scripts/verify-stage-4-1.mjs";
import {
  STAGE42_CHANGED_PATHS,
  STAGE42_CLIENT_EVIDENCE_ARTIFACTS,
  STAGE42_RELIABILITY_TASK_COMMITS,
  assertStage42ActualClientOutput,
  assertStage42ChangedPaths,
  assertStage42CommitHistory,
  assertStage42RepositoryObservation,
  assertStage42VitestReport,
  captureStage42RepositoryState,
  captureStage42MinimumSourceState,
  currentStage42Commands,
  minimumSourceStage42Commands,
  minimumStage42Command,
  prepareStage42ClientEvidence,
  prepareStage42MinimumSource,
  requireStage42ClientEvidencePath,
  runStage42MinimumContainer,
  runStage42Commands,
  stage42RepositoryFamilyBoundary,
  stage42RepositoryStatusPaths,
} from "../scripts/verify-stage-4-2.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const executeFile = promisify(execFile);

describe("Stage 4 source verification", () => {
  test("keeps source, production, and browser verification serial", async () => {
    const manifest = JSON.parse(
      await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
    ) as {
      readonly scripts: Readonly<Record<string, string>>;
    };
    const labels = currentStage4Commands().map(({ label }) => label);

    expect(manifest.scripts["verify:stage-4:source"]).toBe(
      "pnpm verify && pnpm test:stage-4:reference",
    );
    expect(manifest.scripts["test:stage-4:reference"]).toMatch(
      /^pnpm --filter @reserbase\/reference-next build && /u,
    );
    expect(manifest.scripts["test:stage-4:reference"]).toContain(
      "--no-file-parallelism",
    );
    expect(labels).toEqual([
      "Require healthy PostgreSQL and MySQL endpoints",
      "Record Node.js version",
      "Record pnpm version",
      "Record agent-browser version",
      "Run complete serialized Stage 4 source verification",
      "Run optimized Stage 4 interaction browser acceptance",
    ]);
    expect(STAGE4_MINIMUM_OVERLAY_PATHS).toEqual([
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
  });

  test("does not start the next verification command before the prior one exits", async () => {
    const temporaryDirectory = await mkdtemp(
      join(tmpdir(), "reserbase-stage-4-serialization-"),
    );
    const evidencePath = join(temporaryDirectory, "evidence.txt");
    const fixtureRepository = join(temporaryDirectory, "repository");
    const append = (value: string) => [
      "-e",
      [
        "const fs = require('node:fs');",
        `fs.appendFileSync(${JSON.stringify(evidencePath)}, ${JSON.stringify(value)});`,
      ].join(""),
    ];

    try {
      await executeFile("git", ["init", "--quiet", fixtureRepository]);
      await executeFile("git", [
        "-c",
        "user.name=Reserbase Verification",
        "-c",
        "user.email=verification@reserbase.invalid",
        "commit",
        "--allow-empty",
        "--quiet",
        "-m",
        "initialize verification fixture",
      ], { cwd: fixtureRepository });
      const result = await runStage4Commands([
        {
          label: "first",
          command: process.execPath,
          arguments: append("first\n"),
        },
        {
          label: "second",
          command: process.execPath,
          arguments: [
            "-e",
            [
              "const fs = require('node:fs');",
              `const path = ${JSON.stringify(evidencePath)};`,
              "if (fs.readFileSync(path, 'utf8') !== 'first\\n') process.exit(9);",
              "fs.appendFileSync(path, 'second\\n');",
            ].join(""),
          ],
        },
      ], { repositoryRoot: fixtureRepository });

      expect(await readFile(evidencePath, "utf8")).toBe("first\nsecond\n");
      expect(result.evidence.map(({ label, exitCode }) => ({
        exitCode,
        label,
      }))).toEqual([
        { exitCode: 0, label: "first" },
        { exitCode: 0, label: "second" },
      ]);
    } finally {
      await rm(temporaryDirectory, { force: true, recursive: true });
    }
  });

  test("rejects unsafe minimum-runtime overlay paths", () => {
    for (const relativePath of [
      "ai-docs/implementation-plan.md",
      "AGENTS.md",
      "package.json",
      "pnpm-lock.yaml",
      "node_modules/dependency/index.js",
      "packages/sdk/src/generated/v1.ts",
      "packages/testing/dist/index.js",
      "coverage/results.json",
      ".next/server/app.js",
      "temporary.sqlite",
      "temporary.sqlite-journal",
      "temporary.db",
    ]) {
      expect(() => validateStage4MinimumOverlayPaths([relativePath]))
        .toThrow(/forbidden/u);
    }
  });

  test("requires the overlay manifest to equal the complete tracked diff", async () => {
    const temporaryDirectory = await mkdtemp(
      join(tmpdir(), "reserbase-stage-4-overlay-contract-"),
    );
    const fixtureRepository = join(temporaryDirectory, "repository");
    const sourcePath = "packages/example/src/source.ts";
    const testPath = "packages/example/test/source.test.ts";
    const extraPath = "packages/example/src/unchanged.ts";
    try {
      await mkdir(resolve(fixtureRepository, "packages/example/src"), {
        recursive: true,
      });
      await mkdir(resolve(fixtureRepository, "packages/example/test"), {
        recursive: true,
      });
      await Promise.all([
        writeFile(resolve(fixtureRepository, sourcePath), "source-before\n"),
        writeFile(resolve(fixtureRepository, testPath), "test-before\n"),
        writeFile(resolve(fixtureRepository, extraPath), "unchanged\n"),
      ]);
      await executeFile("git", ["init", "--quiet"], { cwd: fixtureRepository });
      await executeFile("git", ["add", "."], { cwd: fixtureRepository });
      await executeFile("git", [
        "-c",
        "user.name=Reserbase Verification",
        "-c",
        "user.email=verification@reserbase.invalid",
        "commit",
        "--quiet",
        "-m",
        "initialize overlay fixture",
      ], { cwd: fixtureRepository });
      await Promise.all([
        writeFile(resolve(fixtureRepository, sourcePath), "source-after\n"),
        writeFile(resolve(fixtureRepository, testPath), "test-after\n"),
      ]);

      await expect(prepareStage4MinimumSource({
        environment: {},
        overlayPaths: [sourcePath],
        repositoryRoot: fixtureRepository,
      })).rejects.toThrow(/tracked diff[\s\S]*source\.test\.ts/iu);
      await expect(prepareStage4MinimumSource({
        environment: {},
        overlayPaths: [sourcePath, testPath, extraPath],
        repositoryRoot: fixtureRepository,
      })).rejects.toThrow(/overlay manifest[\s\S]*unchanged\.ts/iu);

      const first = await prepareStage4MinimumSource({
        environment: {},
        overlayPaths: [sourcePath, testPath],
        repositoryRoot: fixtureRepository,
      });
      try {
        expect(await readFile(resolve(first.sourceDirectory, sourcePath), "utf8"))
          .toBe("source-after\n");
        expect(await readFile(resolve(first.sourceDirectory, testPath), "utf8"))
          .toBe("test-after\n");

        const second = await prepareStage4MinimumSource({
          environment: {},
          overlayPaths: [testPath, sourcePath],
          repositoryRoot: fixtureRepository,
        });
        try {
          expect(first.sourceDigest).toMatch(/^[a-f0-9]{64}$/u);
          expect(second.sourceDigest).toBe(first.sourceDigest);
        } finally {
          await rm(second.temporaryDirectory, { force: true, recursive: true });
        }
      } finally {
        await rm(first.temporaryDirectory, { force: true, recursive: true });
      }
    } finally {
      await rm(temporaryDirectory, { force: true, recursive: true });
    }
  });

  test("archives a clean committed HEAD without task overlays", async () => {
    const temporaryDirectory = await mkdtemp(
      join(tmpdir(), "reserbase-stage-4-clean-source-"),
    );
    const fixtureRepository = join(temporaryDirectory, "repository");
    try {
      await mkdir(fixtureRepository, { recursive: true });
      await writeFile(resolve(fixtureRepository, "source.ts"), "committed\n");
      await executeFile("git", ["init", "--quiet"], { cwd: fixtureRepository });
      await executeFile("git", ["add", "."], { cwd: fixtureRepository });
      await executeFile("git", [
        "-c",
        "user.name=Reserbase Verification",
        "-c",
        "user.email=verification@reserbase.invalid",
        "commit",
        "--quiet",
        "-m",
        "initialize clean source fixture",
      ], { cwd: fixtureRepository });

      const prepared = await prepareStage4MinimumSource({
        environment: {},
        repositoryRoot: fixtureRepository,
      });
      try {
        expect(await readFile(resolve(prepared.sourceDirectory, "source.ts"), "utf8"))
          .toBe("committed\n");
      } finally {
        await rm(prepared.temporaryDirectory, { force: true, recursive: true });
      }
    } finally {
      await rm(temporaryDirectory, { force: true, recursive: true });
    }
  });

  test("rejects a tracked overlay changed into a symbolic link", async () => {
    const temporaryDirectory = await mkdtemp(
      join(tmpdir(), "reserbase-stage-4-symlink-overlay-"),
    );
    const fixtureRepository = join(temporaryDirectory, "repository");
    const sourcePath = "packages/example/src/source.ts";
    try {
      await mkdir(resolve(fixtureRepository, "packages/example/src"), {
        recursive: true,
      });
      await writeFile(resolve(fixtureRepository, sourcePath), "committed\n");
      await writeFile(resolve(fixtureRepository, "outside.ts"), "dynamic\n");
      await executeFile("git", ["init", "--quiet"], { cwd: fixtureRepository });
      await executeFile("git", ["add", "."], { cwd: fixtureRepository });
      await executeFile("git", [
        "-c",
        "user.name=Reserbase Verification",
        "-c",
        "user.email=verification@reserbase.invalid",
        "commit",
        "--quiet",
        "-m",
        "initialize symlink fixture",
      ], { cwd: fixtureRepository });
      await rm(resolve(fixtureRepository, sourcePath));
      await symlink("../../../outside.ts", resolve(fixtureRepository, sourcePath));

      await expect(prepareStage4MinimumSource({
        environment: {},
        overlayPaths: [sourcePath],
        repositoryRoot: fixtureRepository,
      })).rejects.toThrow(/overlay source must be a regular file/iu);
    } finally {
      await rm(temporaryDirectory, { force: true, recursive: true });
    }
  });
});

const stage41Expected = Object.freeze({
  browserFlowResultIds: Object.freeze([
    "browser:M4.1-T03-FIRST",
    "browser:M4.1-T03-SECOND",
  ]),
  migrationIds: Object.freeze([
    "0000000000001-compatibility-proof",
    "0000000000017-external-identity-issuer",
  ]),
  operationIds: Object.freeze(["booking.read", "oauthClient.create"]),
  taskCommits: Object.freeze([
    Object.freeze({ subject: "first subject", taskId: "M4.1-T01" }),
    Object.freeze({ subject: "second subject", taskId: "M4.1-T02" }),
  ]),
  vitestCases: Object.freeze([
    Object.freeze({
      file: "packages/example/test/example.test.ts",
      id: "vitest:unit:packages/example/test/example.test.ts#example suite > first case",
      project: "unit",
      testName: "example suite > first case",
    }),
    Object.freeze({
      file: "packages/example/test/example.test.ts",
      id: "vitest:unit:packages/example/test/example.test.ts#example suite > second case",
      project: "unit",
      testName: "example suite > second case",
    }),
  ]),
});

function vitestReport(
  entries: readonly Readonly<{ name: string; status: string }>[],
) {
  return {
    success: entries.every(({ status }) => status === "passed"),
    testResults: [{
      assertionResults: entries.map(({ name, status }) => ({
        ancestorTitles: ["example suite"],
        fullName: `example suite ${name}`,
        status,
        title: name,
      })),
      name: resolve(
        repositoryRoot,
        "packages/example/test/example.test.ts",
      ),
    }],
  };
}

async function stage4ProcessIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ESRCH"
    ) return false;
    throw error;
  }
}

async function stage4ProcessGroupIsAlive(processGroupId: number) {
  try {
    process.kill(
      process.platform === "win32" ? processGroupId : -processGroupId,
      0,
    );
    return true;
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ESRCH"
    ) return false;
    throw error;
  }
}

describe("Stage 4.1 exit verification", () => {
  test.each(["SIGINT", "SIGTERM"] as const)(
    "lets the actual CalDAV runner own %s without process residue",
    async (signal) => {
      await executeFile("pnpm", ["--filter", "@reserbase/testing", "build"], {
        cwd: repositoryRoot,
      });
      const fixtureRoot = await mkdtemp(
        join(tmpdir(), "reserbase-actual-client-signal-test-"),
      );
      const statePath = join(fixtureRoot, "state.json");
      const child = spawn(process.execPath, [
        resolve(repositoryRoot, "tests/stage-4-1-caldav-client-acceptance.mjs"),
        "--signal-ownership-self-test",
        statePath,
      ], {
        cwd: repositoryRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk.toString(); });
      child.stderr.on("data", (chunk) => { output += chunk.toString(); });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit, rejectExit) => {
          child.once("error", rejectExit);
          child.once("exit", (code, signal) => resolveExit({ code, signal }));
        },
      );
      type SignalState = Readonly<{
        ownedPid: number;
        ownedProcessGroupId: number;
        phase: "complete" | "ready";
        temporaryDirectory: string;
        wroteEvidenceAfterSignal?: boolean;
      }>;
      const waitForPhase = async (phase: SignalState["phase"]) => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          try {
            const state = JSON.parse(await readFile(statePath, "utf8")) as SignalState;
            if (state.phase === phase) return state;
          } catch (error) {
            if (
              typeof error !== "object"
              || error === null
              || !("code" in error)
              || error.code !== "ENOENT"
            ) throw error;
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        }
        throw new Error(`Actual client signal state did not reach ${phase}: ${output}`);
      };
      let readyState: SignalState | undefined;

      try {
        readyState = await waitForPhase("ready");
        const promptDeadline = Date.now() + 2_000;
        while (!output.includes("press Enter or send SIGINT") && Date.now() < promptDeadline) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        }
        expect(output).toContain("press Enter or send SIGINT");
        const completionState = signal === "SIGINT"
          ? waitForPhase("complete")
          : undefined;
        child.kill(signal);
        const exit = await exited;
        const completed = completionState === undefined
          ? JSON.parse(await readFile(statePath, "utf8")) as SignalState
          : await completionState;

        expect(exit).toEqual(signal === "SIGINT"
          ? { code: 0, signal: null }
          : { code: null, signal: "SIGTERM" });
        if (signal === "SIGINT") {
          expect(completed).toMatchObject({
            phase: "complete",
            wroteEvidenceAfterSignal: true,
          });
        } else {
          expect(completed.phase).toBe("ready");
          expect("wroteEvidenceAfterSignal" in completed).toBe(false);
        }
        expect(await stage4ProcessIsAlive(completed.ownedPid)).toBe(false);
        expect(await stage4ProcessGroupIsAlive(
          completed.ownedProcessGroupId,
        )).toBe(false);
        await expect(stat(completed.temporaryDirectory)).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        if (
          readyState !== undefined
          && await stage4ProcessGroupIsAlive(readyState.ownedProcessGroupId)
        ) {
          process.kill(
            process.platform === "win32"
              ? readyState.ownedProcessGroupId
              : -readyState.ownedProcessGroupId,
            "SIGKILL",
          );
        }
        if (readyState !== undefined) {
          await rm(readyState.temporaryDirectory, { force: true, recursive: true });
        }
        await rm(fixtureRoot, { force: true, recursive: true });
      }
    },
    15_000,
  );

  test("hands the actual CalDAV client host to primary-preserving ownership", async () => {
    const source = await readFile(resolve(
      repositoryRoot,
      "tests/stage-4-1-caldav-client-acceptance.mjs",
    ), "utf8");
    const actualRun = source.slice(
      source.indexOf("async function actualRun"),
      source.indexOf("const arguments_ ="),
    );

    expect(actualRun).toMatch(
      /const \[\{\s*usingCleanup,\s*usingOwnedProcess,\s*validateStage41CalDavClientEvidence,?\s*\}, targets\]/u,
    );
    expect(actualRun).toMatch(
      /const host = await startHost[\s\S]*await runActualClientHostOwnership\(\{[\s\S]*await waitForHealth[\s\S]*await waitForTester/u,
    );
    expect(actualRun).toMatch(
      /await runActualClientHostOwnership\(\{[\s\S]*usingCleanup,[\s\S]*usingOwnedProcess,/u,
    );
    expect(actualRun).toContain("return runActualClientCleanupScope({");
    expect(actualRun).not.toContain("stopHost");
    expect(source).toMatch(
      /async function startHost\(port, environment, processSignalHandling = "managed"\)/u,
    );
    expect(actualRun).toMatch(
      /const host = await startHost\([\s\S]*?\}, "caller-sigint"\);/u,
    );
  });

  test("preserves the actual CalDAV client failure when host cleanup fails", async () => {
    const [{ usingCleanup, usingOwnedProcess }, runner] = await Promise.all([
      import("../packages/testing/src/index.js"),
      import("./stage-4-1-caldav-client-acceptance.mjs"),
    ]);
    const primaryError = new Error("actual client readiness failed") as Error & {
      cleanupDiagnostics?: readonly string[];
    };
    let proxyClosed = false;

    const failure = await runner.runActualClientHostOwnership({
      async closeProxy() {
        proxyClosed = true;
        throw new Error("actual client proxy cleanup failed");
      },
      host: {
        owned: {
          async close() {
            throw new Error("actual client host cleanup failed");
          },
        },
      },
      async run() {
        throw primaryError;
      },
      usingCleanup,
      usingOwnedProcess,
    }).catch((error: unknown) => error);

    expect(failure).toBe(primaryError);
    expect(primaryError.cleanupDiagnostics).toEqual([
      "actual client proxy cleanup failed",
      "actual client host cleanup failed",
    ]);
    expect(proxyClosed).toBe(true);
  });

  test("preserves actual CalDAV client failure across runner cleanup", async () => {
    const [{ usingCleanup }, runner] = await Promise.all([
      import("../packages/testing/src/index.js"),
      import("./stage-4-1-caldav-client-acceptance.mjs"),
    ]);
    const primaryError = new Error("actual client execution failed") as Error & {
      cleanupDiagnostics?: readonly string[];
    };

    const failure = await runner.runActualClientCleanupScope({
      async closeProxy() {
        throw new Error("runner proxy cleanup failed");
      },
      async removeAndroidReverse() {
        throw new Error("runner reverse cleanup failed");
      },
      async removeTemporaryDirectory() {
        throw new Error("runner temporary cleanup failed");
      },
      async run() {
        throw primaryError;
      },
      usingCleanup,
    }).catch((error: unknown) => error);

    expect(failure).toBe(primaryError);
    expect(primaryError.cleanupDiagnostics).toEqual([
      "runner proxy cleanup failed",
      "runner reverse cleanup failed",
      "runner temporary cleanup failed",
    ]);
  });

  test("declares the exact current and minimum command surfaces", () => {
    const current = currentStage41Commands("/temporary/reports");
    const labels = current.map(({ label }) => label);
    const minimumSourceLabels = minimumSourceStage41Commands(
      "/temporary/reports",
    ).map(({ label }) => label);
    const minimum = minimumStage41Command(
      "/temporary/source",
      "stage-4-1-minimum-test",
      "/temporary/evidence/manifest.json",
      "0123456789abcdef0123456789abcdef01234567",
      {},
    );

    expect(labels).toEqual([
      "Validate Stage 4.1 commit history and scope",
      "Require healthy PostgreSQL and MySQL endpoints",
      "Record Node.js version",
      "Record pnpm version",
      "Record agent-browser version",
      "Build the complete workspace serially",
      "Type-check the complete workspace serially",
      "Run Stage 4 unit evidence with JSON results",
      "Run Stage 4 integration evidence with JSON results",
      "Build the optimized reference host",
      "Run exhaustive optimized reference evidence with JSON results",
      "Check package boundaries",
      "Validate reviewed CalDAV client fixtures",
      "Run real Stage 4 interaction browser acceptance",
      "Validate aggregate external-client evidence",
    ]);
    expect(current).toEqual([
      {
        arguments: ["scripts/verify-stage-4-1.mjs", "--validate-repository-scope"],
        command: process.execPath,
        label: "Validate Stage 4.1 commit history and scope",
      },
      {
        arguments: ["-e", expect.stringContaining("PostgreSQL and MySQL Stage 4.1 endpoints")],
        command: process.execPath,
        label: "Require healthy PostgreSQL and MySQL endpoints",
      },
      { arguments: ["--version"], command: process.execPath, label: "Record Node.js version" },
      { arguments: ["--version"], command: "pnpm", label: "Record pnpm version" },
      { arguments: ["--version"], command: "agent-browser", label: "Record agent-browser version" },
      { arguments: ["build:verification"], command: "pnpm", label: "Build the complete workspace serially" },
      { arguments: ["typecheck:verification"], command: "pnpm", label: "Type-check the complete workspace serially" },
      {
        arguments: [
          "exec", "vitest", "run", "--config", "vitest.config.ts",
          "--project", "unit", "--no-file-parallelism", "--reporter=json",
          "--outputFile=/temporary/reports/unit.json",
        ],
        command: "pnpm",
        evidence: {
          project: "unit",
          reportPath: "/temporary/reports/unit.json",
          type: "vitest",
        },
        label: "Run Stage 4 unit evidence with JSON results",
      },
      {
        arguments: [
          "exec", "vitest", "run", "--config", "vitest.config.ts",
          "--project", "integration", "--no-file-parallelism", "--reporter=json",
          "--outputFile=/temporary/reports/integration.json",
        ],
        command: "pnpm",
        evidence: {
          project: "integration",
          reportPath: "/temporary/reports/integration.json",
          type: "vitest",
        },
        label: "Run Stage 4 integration evidence with JSON results",
      },
      {
        arguments: ["--filter", "@reserbase/reference-next", "build"],
        command: "pnpm",
        label: "Build the optimized reference host",
      },
      {
        arguments: [
          "--dir", "apps/reference-next", "exec", "vitest", "run", "--config",
          "vitest.config.ts", "test/operation-composition.test.ts",
          "test/public-api.test.ts", "test/administration.test.ts",
          "test/production-server.test.ts", "test/oauth-endpoints.test.ts",
          "test/auth-browser.test.ts", "test/shared-auth-persistence.test.ts",
          "--no-file-parallelism", "--reporter=json",
          "--outputFile=/temporary/reports/reference.json",
        ],
        command: "pnpm",
        evidence: {
          project: "reference",
          reportPath: "/temporary/reports/reference.json",
          type: "vitest",
        },
        label: "Run exhaustive optimized reference evidence with JSON results",
      },
      { arguments: ["check:boundaries"], command: "pnpm", label: "Check package boundaries" },
      { arguments: ["test:stage-4-1:caldav-client"], command: "pnpm", label: "Validate reviewed CalDAV client fixtures" },
      {
        arguments: ["test:stage-4:browser"],
        command: "pnpm",
        evidence: { type: "browser" },
        label: "Run real Stage 4 interaction browser acceptance",
      },
      {
        arguments: ["scripts/verify-stage-4-1.mjs", "--validate-client-evidence"],
        command: process.execPath,
        label: "Validate aggregate external-client evidence",
      },
    ]);
    expect(minimumSourceLabels).toEqual(labels.filter((label) => ![
      "Validate Stage 4.1 commit history and scope",
      "Record agent-browser version",
      "Run real Stage 4 interaction browser acceptance",
    ].includes(label)));
    expect(STAGE41_MINIMUM_OVERLAY_PATHS).toEqual([
      "package.json",
      "packages/testing/src/index.ts",
      "packages/testing/src/stage-4-1/identity-calendar-closure-matrix.ts",
      "packages/testing/test/stage-4-1-identity-calendar-closure.test.ts",
      "scripts/verify-stage-4-1.mjs",
      "tests/stage-4-verification.test.ts",
    ]);
    expect(minimum).toEqual({
      arguments: [
        "run",
        "--rm",
        "--name",
        "stage-4-1-minimum-test",
        "--add-host",
        "host.docker.internal:host-gateway",
        "--volume",
        "/temporary/source:/source:ro",
        "--volume",
        "/temporary/evidence:/client-evidence:ro",
        "--env",
        "NEXT_TELEMETRY_DISABLED=1",
        "--env",
        "RESERBASE_MYSQL_HOST=host.docker.internal",
        "--env",
        "RESERBASE_POSTGRES_HOST=host.docker.internal",
        "--env",
        "RESERBASE_STAGE4_1_CLIENT_EVIDENCE=/client-evidence/manifest.json",
        "--env",
        "RESERBASE_STAGE4_1_COMMIT=0123456789abcdef0123456789abcdef01234567",
        "node:22.13.0-bookworm",
        "sh",
        "-euc",
        [
          "set -eu",
          "cp -a /source /workspace",
          "cd /workspace",
          "npm install --global pnpm@10.34.5",
          'test "$(node --version)" = "v22.13.0"',
          'test "$(pnpm --version)" = "10.34.5"',
          "pnpm install --frozen-lockfile",
          "pnpm verify:stage-4-1 --minimum-source",
        ].join("\n"),
      ],
      command: "docker",
      label: "Run Stage 4.1 minimum source verification on Node.js 22.13.0",
    });
    expect(minimum.arguments.join(" ")).not.toMatch(
      /agent-browser|--profile|--actual/u,
    );

    return readFile(resolve(repositoryRoot, "package.json"), "utf8")
      .then((source) => {
        const scripts = (JSON.parse(source) as {
          scripts: Record<string, string>;
        }).scripts;
        expect(scripts["verify:stage-4-1"]).toBe(
          "node scripts/verify-stage-4-1.mjs",
        );
        expect(scripts["verify:stage-4-1:minimum"]).toBe(
          "node scripts/verify-stage-4-1.mjs --minimum",
        );
      });
  });

  test("accepts only passed expected Vitest tuples from the executed project", () => {
    const valid = vitestReport([
      { name: "first case", status: "passed" },
      { name: "second case", status: "passed" },
    ]);
    expect(assertStage41VitestReport({
      expectedCases: stage41Expected.vitestCases,
      project: "unit",
      report: valid,
      repositoryRoot,
    })).toEqual(stage41Expected.vitestCases.map(({ id }) => id));

    for (const invalid of [
      vitestReport([{ name: "first case", status: "passed" }]),
      vitestReport([
        { name: "first case", status: "passed" },
        { name: "renamed case", status: "passed" },
      ]),
      vitestReport([
        { name: "first case", status: "passed" },
        { name: "second case", status: "skipped" },
      ]),
      vitestReport([
        { name: "first case", status: "passed" },
        { name: "first case", status: "passed" },
        { name: "second case", status: "passed" },
      ]),
    ]) {
      expect(() => assertStage41VitestReport({
        expectedCases: stage41Expected.vitestCases,
        project: "unit",
        report: invalid,
        repositoryRoot,
      })).toThrow(/Vitest evidence/iu);
    }
    expect(() => assertStage41VitestReport({
      expectedCases: stage41Expected.vitestCases,
      project: "integration",
      report: valid,
      repositoryRoot,
    })).toThrow(/outside the executed project/iu);
  });

  test("requires the exact immutable implementation history and closure paths", () => {
    const closure = {
      commit: "0123456789abcdef0123456789abcdef01234567",
      subject: "test: close stage 4.1 acceptance",
    };
    const valid = [...STAGE41_IMPLEMENTATION_TASK_COMMITS, closure];
    expect(assertStage41CommitHistory(valid)).toEqual(valid);
    expect(() => assertStage41CommitHistory(valid.slice(0, -1)))
      .toThrow(/closure commit|history/iu);
    expect(() => assertStage41CommitHistory([
      { ...valid[0]!, commit: "f".repeat(40) },
      ...valid.slice(1),
    ])).toThrow(/commit history/iu);
    expect(() => assertStage41CommitHistory([
      ...valid,
      { commit: "f".repeat(40), subject: "feat(delivery): add outbox" },
    ])).toThrow(/commit history/iu);

    expect(assertStage41ClosurePaths(STAGE41_MINIMUM_OVERLAY_PATHS))
      .toEqual(STAGE41_MINIMUM_OVERLAY_PATHS);
    expect(() => assertStage41ClosurePaths([
      ...STAGE41_MINIMUM_OVERLAY_PATHS,
      "packages/notifications/src/outbox.ts",
    ])).toThrow(/closure paths|Stage 5/iu);
  });

  test("requires the same exact migration set in every dialect", () => {
    expect(migrationIdsFromFileNames([
      "0000000000001-compatibility-proof.ts",
      "0000000000017-external-identity-issuer.ts",
      "README.md",
    ])).toEqual(stage41Expected.migrationIds);
    const expected = {
      mysql: stage41Expected.migrationIds.filter((id) => !id.includes("protocol-record")),
      postgres: stage41Expected.migrationIds.filter((id) => !id.includes("protocol-record")),
      sqlite: [...stage41Expected.migrationIds],
    };
    const valid = structuredClone(expected);
    expect(assertStage41MigrationCatalogs(valid, expected))
      .toEqual(valid);
    expect(() => assertStage41MigrationCatalogs({
      ...valid,
      mysql: [...valid.mysql, "0000000000018-delivery-outbox"],
    }, expected)).toThrow(/migration 18|Stage 5|dialect/iu);
  });

  test("fails before expensive commands when aggregate client evidence is absent", () => {
    expect(requireStage41ClientEvidencePath({
      RESERBASE_STAGE4_1_CLIENT_EVIDENCE: "/evidence/manifest.json",
    })).toBe("/evidence/manifest.json");
    expect(() => requireStage41ClientEvidencePath({})).toThrow(
      /RESERBASE_STAGE4_1_CLIENT_EVIDENCE/iu,
    );
    expect(() => requireStage41ClientEvidencePath({
      RESERBASE_STAGE4_1_CLIENT_EVIDENCE: "relative/manifest.json",
    })).toThrow(/absolute/iu);
  });

  test("copies only reviewed regular client artifacts into the minimum mount", async () => {
    const source = await mkdtemp(join(tmpdir(), "stage-4-1-client-source-"));
    const names = [
      "manifest.json",
      "apple-calendar.result.json",
      "apple-calendar.trace.json",
      "thunderbird.result.json",
      "thunderbird.trace.json",
      "davx5.result.json",
      "davx5.trace.json",
    ];
    let prepared: Awaited<ReturnType<typeof prepareStage41ClientEvidence>>
      | undefined;
    try {
      await Promise.all(names.map((name) => writeFile(join(source, name), "{}\n")));
      await writeFile(join(source, "unrelated-private-file.txt"), "private\n");
      prepared = await prepareStage41ClientEvidence(join(source, "manifest.json"));
      expect((await readdir(prepared.temporaryDirectory)).sort())
        .toEqual([...names].sort());
      expect(prepared.temporaryDirectory).not.toBe(source);
    } finally {
      if (prepared !== undefined) {
        await rm(prepared.temporaryDirectory, { force: true, recursive: true });
      }
      await rm(source, { force: true, recursive: true });
    }
  });

  test("requires the exact machine-readable browser result identifiers", () => {
    const valid = [
      JSON.stringify({
        evidence: [{ caseId: "M4.1-T03-FIRST" }],
        renderer: "default",
        scenario: "stage-4-identity",
      }),
      JSON.stringify({
        evidence: [{ caseId: "M4.1-T03-SECOND" }],
        renderer: "host",
        scenario: "stage-4-identity",
      }),
    ].join("\n");
    expect(assertStage41BrowserEvidence(
      valid,
      stage41Expected.browserFlowResultIds,
    )).toEqual(stage41Expected.browserFlowResultIds);
    expect(() => assertStage41BrowserEvidence(
      valid.replace("SECOND", "RENAMED"),
      stage41Expected.browserFlowResultIds,
    )).toThrow(/browser evidence/iu);
    expect(() => assertStage41BrowserEvidence(
      `${valid}\n${valid}`,
      stage41Expected.browserFlowResultIds,
    )).toThrow(/duplicate/iu);
  });

  test("rejects dirty, changed-history, and Stage 5 repository observations", () => {
    const valid = {
      commitSubjects: ["first subject", "second subject"],
      migrationIds: [...stage41Expected.migrationIds],
      operationIds: [...stage41Expected.operationIds],
      statusPaths: [] as string[],
    };
    expect(assertStage41RepositoryObservation(valid, stage41Expected))
      .toEqual(valid);
    expect(() => assertStage41RepositoryObservation({
      ...valid,
      statusPaths: ["packages/server/src/outbox.ts"],
    }, stage41Expected)).toThrow(/clean/iu);
    expect(() => assertStage41RepositoryObservation({
      ...valid,
      commitSubjects: ["first subject", "changed"],
    }, stage41Expected)).toThrow(/commit history/iu);
    expect(() => assertStage41RepositoryObservation({
      ...valid,
      operationIds: [...valid.operationIds, "notification.deliver"],
    }, stage41Expected)).toThrow(/Stage 5|operation/iu);
    expect(() => assertStage41RepositoryObservation({
      ...valid,
      migrationIds: [...valid.migrationIds, "0000000000018-outbox"],
    }, stage41Expected)).toThrow(/migration 18|Stage 5/iu);
  });

  test("rejects private, local, dependency, generated, browser, and database overlays", () => {
    for (const path of [
      "ai-docs/implementation-plan.md",
      "AGENTS.md",
      "pnpm-lock.yaml",
      "node_modules/example/index.js",
      "packages/testing/dist/index.js",
      ".agent-browser/session.json",
      "temporary.sqlite-wal",
      "../outside.ts",
    ]) {
      expect(() => validateStage41MinimumOverlayPaths([path]))
        .toThrow(/forbidden/iu);
    }
    expect(validateStage41MinimumOverlayPaths(STAGE41_MINIMUM_OVERLAY_PATHS))
      .toEqual(STAGE41_MINIMUM_OVERLAY_PATHS);
  });

  test("preserves command failure, signal, and byte-level hygiene failures", async () => {
    const state = (value: string) => ({
      trackedDiff: Buffer.from(value),
      trackedObjectIds: Buffer.from(value),
      untrackedPaths: Buffer.from(value),
    });
    const command = { label: "contract command", command: "fixture", arguments: [] };
    function dependencies(input: {
      readonly after?: string;
      readonly cleanupDiagnostics?: readonly string[];
      readonly exitCode: number;
      readonly signal?: "SIGINT" | "SIGTERM";
    }) {
      const states = [state("before"), state(input.after ?? "before")];
      let listener: ((signal: "SIGINT" | "SIGTERM") => void) | undefined;
      return {
        captureState: async () => states.shift()!,
        execute: async () => {
          if (input.signal !== undefined) listener?.(input.signal);
          return {
            cleanupDiagnostics: input.cleanupDiagnostics ?? [],
            exitCode: input.exitCode,
            signal: input.signal ?? null,
            stderr: input.exitCode === 0 ? "" : "stderr evidence",
            stdout: input.exitCode === 0 ? "" : "stdout evidence",
          };
        },
        signals: {
          subscribe(next: typeof listener) {
            listener = next;
            return () => { listener = undefined; };
          },
        },
        writeStderr: () => undefined,
        writeStdout: () => undefined,
      };
    }

    await expect(runStage41Commands([command], {
      dependencies: dependencies({ exitCode: 9 }),
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 9,
      message: expect.stringMatching(/stdout evidence[\s\S]*stderr evidence/u),
    });
    await expect(runStage41Commands([command], {
      dependencies: dependencies({ exitCode: 143, signal: "SIGTERM" }),
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 143,
      message: expect.stringContaining("SIGTERM"),
    });
    await expect(runStage41Commands([command], {
      dependencies: dependencies({ after: "changed", exitCode: 0 }),
      environment: {},
      repositoryRoot,
    })).rejects.toThrow(/changed repository state/iu);
    await expect(runStage41Commands([command], {
      dependencies: dependencies({
        cleanupDiagnostics: ["registered listener remained occupied"],
        exitCode: 0,
      }),
      environment: {},
      repositoryRoot,
    })).rejects.toThrow(/cleanup|listener|occupied/iu);
  });
});

const stage42ExpectedCases = Object.freeze([
  Object.freeze({
    file: "packages/example/test/example.test.ts",
    id: "reliability:M4.2-T01:first",
    project: "unit",
    taskId: "M4.2-T01",
    testName: "example suite > first case",
  }),
  Object.freeze({
    file: "packages/example/test/example.test.ts",
    id: "reliability:M4.2-T02:second",
    project: "unit",
    taskId: "M4.2-T02",
    testName: "example suite > second case",
  }),
]);

describe("Stage 4.2 exit verification", () => {
  test("declares distinct runner self-test and actual-client command surfaces", async () => {
    const manifest = JSON.parse(
      await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    const current = currentStage42Commands("/temporary/reports");
    expect(current.map(({ label }) => label)).toEqual([
      "Validate Stage 4.2 commit history and repository scope",
      "Require healthy PostgreSQL and MySQL endpoints",
      "Record supported Node.js version",
      "Record exact pnpm version",
      "Record agent-browser version",
      "Build the complete workspace serially",
      "Type-check the complete workspace serially",
      "Run Stage 4 and Stage 4.2 unit evidence with JSON results",
      "Run Stage 4 integration evidence with JSON results",
      "Build the optimized reference host",
      "Run exhaustive optimized reference evidence with JSON results",
      "Check package boundaries",
      "Run the CalDAV acceptance runner self-test",
      "Run real Stage 4 interaction browser acceptance",
      "Validate aggregate actual-client evidence",
    ]);
    const runner = current.find(({ label }) => label.includes("runner self-test"));
    const client = current.find(({ label }) => label.includes("actual-client evidence"));

    expect(manifest.scripts["test:stage-4-1:caldav-runner-self-test"]).toBe(
      "node tests/stage-4-1-caldav-client-acceptance.mjs --self-test",
    );
    expect(manifest.scripts["verify:stage-4-2"]).toBe(
      "node scripts/verify-stage-4-2.mjs",
    );
    expect(manifest.scripts["verify:stage-4-2:minimum"]).toBe(
      "node scripts/verify-stage-4-2.mjs --minimum",
    );
    expect(runner).toMatchObject({
      arguments: ["test:stage-4-1:caldav-runner-self-test"],
      command: "pnpm",
    });
    expect(client).toMatchObject({
      arguments: ["scripts/verify-stage-4-2.mjs", "--validate-client-evidence"],
      command: process.execPath,
    });

    const runnerSource = await readFile(resolve(
      repositoryRoot,
      "tests/stage-4-1-caldav-client-acceptance.mjs",
    ), "utf8");
    expect(runnerSource).toMatch(/--profile/u);
    expect(runnerSource).toMatch(/--output-dir/u);
    expect(runnerSource).toMatch(/--adb-serial/u);
  });

  test("rejects ambiguous or expanded CalDAV runner modes before work starts", async () => {
    const runner = await import("./stage-4-1-caldav-client-acceptance.mjs") as {
      parseCalDavAcceptanceArguments: (
        arguments_: readonly string[],
      ) => ReadonlyMap<string, string>;
    };
    expect([...runner.parseCalDavAcceptanceArguments([
      "--profile", "apple-calendar",
      "--output-dir", "/temporary/client-evidence",
    ])]).toEqual([
      ["profile", "apple-calendar"],
      ["output-dir", "/temporary/client-evidence"],
    ]);
    expect(() => runner.parseCalDavAcceptanceArguments([
      "--self-test",
      "--profile", "apple-calendar",
      "--output-dir", "/temporary/client-evidence",
    ])).toThrow(/exclusive|mode|self-test/iu);
    expect(() => runner.parseCalDavAcceptanceArguments([
      "--profile", "apple-calendar",
    ])).toThrow(/output-dir|required/iu);
    expect(() => runner.parseCalDavAcceptanceArguments([
      "--profile", "apple-calendar",
      "--output-dir", "/temporary/client-evidence",
      "--unreviewed-option", "value",
    ])).toThrow(/unknown argument/iu);
  });

  test("fails the aggregate evidence preflight before command construction", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "stage-4-2-evidence-path-"));
    const fixtureRepository = join(fixtureRoot, "repository");
    const externalDirectory = join(fixtureRoot, "external-evidence");
    const externalManifest = join(externalDirectory, "manifest.json");
    try {
      await mkdir(fixtureRepository);
      await mkdir(externalDirectory);
      await writeFile(externalManifest, "{}\n");
      const environment = {
        RESERBASE_STAGE4_2_CLIENT_EVIDENCE: externalManifest,
        RESERBASE_STAGE4_2_REPOSITORY_BOUNDARY: fixtureRepository,
      };
      expect(requireStage42ClientEvidencePath(
        environment,
        fixtureRepository,
      )).toBe(await realpath(externalManifest));
      expect(() => requireStage42ClientEvidencePath(
        { RESERBASE_STAGE4_2_REPOSITORY_BOUNDARY: fixtureRepository },
        fixtureRepository,
      )).toThrow(/RESERBASE_STAGE4_2_CLIENT_EVIDENCE/iu);
      expect(() => requireStage42ClientEvidencePath({
        ...environment,
        RESERBASE_STAGE4_2_CLIENT_EVIDENCE: "relative/manifest.json",
      }, fixtureRepository)).toThrow(/absolute/iu);
      expect(() => requireStage42ClientEvidencePath({
        ...environment,
        RESERBASE_STAGE4_2_CLIENT_EVIDENCE: join(fixtureRoot, "missing.json"),
      }, fixtureRepository)).toThrow(/exist|regular|manifest/iu);

      const internalManifest = join(fixtureRepository, "manifest.json");
      await writeFile(internalManifest, "{}\n");
      expect(() => requireStage42ClientEvidencePath({
        ...environment,
        RESERBASE_STAGE4_2_CLIENT_EVIDENCE: internalManifest,
      }, fixtureRepository)).toThrow(/outside|repository/iu);

      const outsideLinkToRepository = join(fixtureRoot, "linked-repository");
      await symlink(fixtureRepository, outsideLinkToRepository, "dir");
      expect(() => requireStage42ClientEvidencePath({
        ...environment,
        RESERBASE_STAGE4_2_CLIENT_EVIDENCE: join(
          outsideLinkToRepository,
          "manifest.json",
        ),
      }, fixtureRepository)).toThrow(/outside|repository/iu);

      const internalLinkToExternal = join(fixtureRepository, "external-link");
      await symlink(externalDirectory, internalLinkToExternal, "dir");
      expect(() => requireStage42ClientEvidencePath({
        ...environment,
        RESERBASE_STAGE4_2_CLIENT_EVIDENCE: join(
          internalLinkToExternal,
          "manifest.json",
        ),
      }, fixtureRepository)).toThrow(/outside|repository/iu);

      const directoryManifest = join(fixtureRoot, "manifest-directory");
      await mkdir(directoryManifest);
      expect(() => requireStage42ClientEvidencePath({
        ...environment,
        RESERBASE_STAGE4_2_CLIENT_EVIDENCE: directoryManifest,
      }, fixtureRepository)).toThrow(/regular|manifest/iu);
    } finally {
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("accepts only passed exact reliability tuples", () => {
    const valid = vitestReport([
      { name: "first case", status: "passed" },
      { name: "second case", status: "passed" },
    ]);
    expect(assertStage42VitestReport({
      expectedCases: stage42ExpectedCases,
      project: "unit",
      report: valid,
      repositoryRoot,
    })).toEqual(stage42ExpectedCases.map(({ id }) => id));

    for (const entries of [
      [{ name: "first case", status: "passed" }],
      [
        { name: "first case", status: "passed" },
        { name: "renamed case", status: "passed" },
      ],
      [
        { name: "first case", status: "passed" },
        { name: "second case", status: "skipped" },
      ],
      [
        { name: "first case", status: "passed" },
        { name: "second case", status: "pending" },
      ],
      [
        { name: "first case", status: "passed" },
        { name: "second case", status: "failed" },
      ],
    ]) {
      expect(() => assertStage42VitestReport({
        expectedCases: stage42ExpectedCases,
        project: "unit",
        report: vitestReport(entries),
        repositoryRoot,
      })).toThrow(/Stage 4.2 Vitest evidence/iu);
    }
    expect(() => assertStage42VitestReport({
      expectedCases: stage42ExpectedCases,
      project: "unit",
      report: { ...valid, success: false },
      repositoryRoot,
    })).toThrow(/failed|success/iu);
  });

  test("requires exact reliability commits, closure subject, and changed paths", () => {
    const closure = {
      commit: "0123456789abcdef0123456789abcdef01234567",
      subject: "test: close stage 4.2 acceptance",
    };
    const valid = [...STAGE42_RELIABILITY_TASK_COMMITS, closure];
    expect(assertStage42CommitHistory(valid)).toEqual(valid);
    expect(() => assertStage42CommitHistory(valid.slice(0, -1)))
      .toThrow(/closure|history/iu);
    expect(() => assertStage42CommitHistory([
      { ...valid[0]!, commit: "f".repeat(40) },
      ...valid.slice(1),
    ])).toThrow(/history/iu);
    expect(() => assertStage42CommitHistory([
      ...valid,
      { commit: "f".repeat(40), subject: "feat(delivery): add outbox" },
    ])).toThrow(/history/iu);

    expect(assertStage42ChangedPaths(STAGE42_CHANGED_PATHS))
      .toEqual(STAGE42_CHANGED_PATHS);
    expect(STAGE42_CHANGED_PATHS).toContain(
      "tests/stage-4-1-caldav-client-acceptance.mjs",
    );
    expect(() => assertStage42ChangedPaths([
      ...STAGE42_CHANGED_PATHS,
      "packages/notifications/src/outbox.ts",
    ])).toThrow(/Stage 5|unknown path/iu);
    expect(() => assertStage42ChangedPaths(
      STAGE42_CHANGED_PATHS.filter((path) => !path.includes("stage-5-readiness-matrix")),
    )).toThrow(/required path/iu);
  });

  test("rejects dirty state, operation drift, migration 18, and client commit drift", () => {
    const expected = {
      changedPaths: STAGE42_CHANGED_PATHS,
      commitHistory: [
        ...STAGE42_RELIABILITY_TASK_COMMITS,
        {
          commit: "0123456789abcdef0123456789abcdef01234567",
          subject: "test: close stage 4.2 acceptance",
        },
      ],
      migrationIds: stage41Expected.migrationIds,
      operationIds: stage41Expected.operationIds,
    };
    const valid = {
      ...expected,
      statusPaths: [] as string[],
    };
    expect(assertStage42RepositoryObservation(valid, expected)).toEqual(valid);
    expect(assertStage42RepositoryObservation(
      structuredClone(valid),
      structuredClone(expected),
    )).toEqual(valid);
    expect(() => assertStage42RepositoryObservation({
      ...valid,
      statusPaths: ["packages/testing/src/index.ts"],
    }, expected)).toThrow(/clean repository|nonignored/iu);
    expect(() => assertStage42RepositoryObservation({
      ...valid,
      operationIds: [...valid.operationIds, "notification.deliver"],
    }, expected)).toThrow(/Stage 5|operation/iu);
    expect(() => assertStage42RepositoryObservation({
      ...valid,
      migrationIds: [...valid.migrationIds, "0000000000018-delivery-outbox"],
    }, expected)).toThrow(/migration 18|Stage 5/iu);

    expect(assertStage42ActualClientOutput(
      `${JSON.stringify({
        actualClientResultIds: [
          "actual-client:apple-calendar:pass",
          "actual-client:thunderbird:pass",
          "actual-client:davx5:pass",
        ],
        commit: "a".repeat(40),
      })}\n`,
      "a".repeat(40),
      [
        "actual-client:apple-calendar:pass",
        "actual-client:thunderbird:pass",
        "actual-client:davx5:pass",
      ],
    )).toHaveLength(3);
    expect(() => assertStage42ActualClientOutput(
      `${JSON.stringify({
        actualClientResultIds: [
          "actual-client:apple-calendar:pass",
          "actual-client:thunderbird:pass",
          "actual-client:davx5:pass",
        ],
        commit: "b".repeat(40),
      })}\n`,
      "a".repeat(40),
      stage41Expected.browserFlowResultIds,
    )).toThrow(/another commit|identifiers/iu);
    expect(() => assertStage42ActualClientOutput(
      `${JSON.stringify({
        actualClientResultIds: [
          "actual-client:apple-calendar:pass",
          "actual-client:thunderbird:pass",
          "actual-client:renamed:pass",
        ],
        commit: "a".repeat(40),
      })}\n`,
      "a".repeat(40),
      [
        "actual-client:apple-calendar:pass",
        "actual-client:thunderbird:pass",
        "actual-client:davx5:pass",
      ],
    )).toThrow(/identifiers/iu);
  });

  test("copies exactly seven reviewed artifacts to a read-only directory", async () => {
    const source = await mkdtemp(join(tmpdir(), "stage-4-2-client-source-"));
    let prepared: Awaited<ReturnType<typeof prepareStage42ClientEvidence>>
      | undefined;
    try {
      await Promise.all(STAGE42_CLIENT_EVIDENCE_ARTIFACTS.map((name) => (
        writeFile(join(source, name), "{}\n")
      )));
      prepared = await prepareStage42ClientEvidence(join(source, "manifest.json"));
      expect((await readdir(prepared.temporaryDirectory)).sort()).toEqual(
        [...STAGE42_CLIENT_EVIDENCE_ARTIFACTS].sort(),
      );
      for (const name of STAGE42_CLIENT_EVIDENCE_ARTIFACTS) {
        expect((await stat(join(prepared.temporaryDirectory, name))).mode & 0o777)
          .toBe(0o444);
      }
      expect((await stat(prepared.temporaryDirectory)).mode & 0o777).toBe(0o555);
    } finally {
      if (prepared !== undefined) {
        await chmod(prepared.temporaryDirectory, 0o755);
        await rm(prepared.temporaryDirectory, { force: true, recursive: true });
      }
      await rm(source, { force: true, recursive: true });
    }

    const extra = await mkdtemp(join(tmpdir(), "stage-4-2-client-extra-"));
    try {
      await Promise.all(STAGE42_CLIENT_EVIDENCE_ARTIFACTS.map((name) => (
        writeFile(join(extra, name), "{}\n")
      )));
      await writeFile(join(extra, "unreviewed.json"), "{}\n");
      await expect(prepareStage42ClientEvidence(join(extra, "manifest.json")))
        .rejects.toThrow(/unreviewed|exactly seven/iu);
    } finally {
      await rm(extra, { force: true, recursive: true });
    }
  });

  test("archives only the exact clean gate commit without overlays", async () => {
    const temporaryDirectory = await mkdtemp(
      join(tmpdir(), "reserbase-stage-4-2-clean-source-"),
    );
    const fixtureRepository = join(temporaryDirectory, "repository");
    try {
      await mkdir(fixtureRepository, { recursive: true });
      await writeFile(resolve(fixtureRepository, "source.ts"), "committed\n");
      await executeFile("git", ["init", "--quiet"], { cwd: fixtureRepository });
      await executeFile("git", ["add", "."], { cwd: fixtureRepository });
      await executeFile("git", [
        "-c", "user.name=Reserbase Verification",
        "-c", "user.email=verification@reserbase.invalid",
        "commit", "--quiet", "-m", "initialize clean fixture",
      ], { cwd: fixtureRepository });
      const gateCommit = (await executeFile("git", ["rev-parse", "HEAD"], {
        cwd: fixtureRepository,
      })).stdout.trim();

      const prepared = await prepareStage42MinimumSource({
        commit: gateCommit,
        environment: {},
        repositoryRoot: fixtureRepository,
      });
      try {
        expect(await readFile(resolve(prepared.sourceDirectory, "source.ts"), "utf8"))
          .toBe("committed\n");
        expect(prepared.commit).toBe(gateCommit);
      } finally {
        await rm(prepared.temporaryDirectory, { force: true, recursive: true });
      }

      await writeFile(resolve(fixtureRepository, "source.ts"), "new head\n");
      await executeFile("git", ["add", "."], { cwd: fixtureRepository });
      await executeFile("git", [
        "-c", "user.name=Reserbase Verification",
        "-c", "user.email=verification@reserbase.invalid",
        "commit", "--quiet", "-m", "move fixture head",
      ], { cwd: fixtureRepository });
      await expect(prepareStage42MinimumSource({
        commit: gateCommit,
        environment: {},
        repositoryRoot: fixtureRepository,
      })).rejects.toThrow(/exact gate commit|HEAD changed/iu);

      await writeFile(resolve(fixtureRepository, "source.ts"), "overlay\n");
      await expect(prepareStage42MinimumSource({
        environment: {},
        repositoryRoot: fixtureRepository,
      })).rejects.toThrow(/clean|overlay|tracked/iu);
    } finally {
      await rm(temporaryDirectory, { force: true, recursive: true });
    }
  });

  test("binds repository state to the exact HEAD and rejects untracked overlays", async () => {
    const fixtureRepository = await mkdtemp(
      join(tmpdir(), "reserbase-stage-4-2-repository-state-"),
    );
    try {
      await writeFile(join(fixtureRepository, "source.ts"), "committed\n");
      await executeFile("git", ["init", "--quiet"], { cwd: fixtureRepository });
      await executeFile("git", ["add", "."], { cwd: fixtureRepository });
      await executeFile("git", [
        "-c", "user.name=Reserbase Verification",
        "-c", "user.email=verification@reserbase.invalid",
        "commit", "--quiet", "-m", "initialize repository state fixture",
      ], { cwd: fixtureRepository });
      const gateCommit = (await executeFile("git", ["rev-parse", "HEAD"], {
        cwd: fixtureRepository,
      })).stdout.trim();

      await expect(captureStage42RepositoryState(
        fixtureRepository,
        gateCommit,
        {},
      )).resolves.toMatchObject({
        trackedDiff: expect.any(Buffer),
        trackedObjectIds: expect.any(Buffer),
        untrackedPaths: expect.any(Buffer),
      });
      await writeFile(join(fixtureRepository, "untracked-route.ts"), "export {};\n");
      await expect(stage42RepositoryStatusPaths(fixtureRepository, {}))
        .resolves.toEqual(["?? untracked-route.ts"]);
      await rm(join(fixtureRepository, "untracked-route.ts"));

      await executeFile("git", [
        "-c", "user.name=Reserbase Verification",
        "-c", "user.email=verification@reserbase.invalid",
        "commit", "--quiet", "--allow-empty", "-m", "move same tree head",
      ], { cwd: fixtureRepository });
      await expect(captureStage42RepositoryState(
        fixtureRepository,
        gateCommit,
        {},
      )).rejects.toThrow(/exact gate commit|HEAD/iu);
    } finally {
      await rm(fixtureRepository, { force: true, recursive: true });
    }
  });

  test("derives one repository-family boundary for linked worktrees", async () => {
    const fixtureRoot = await mkdtemp(
      join(tmpdir(), "reserbase-stage-4-2-repository-family-"),
    );
    const fixtureRepository = join(fixtureRoot, "repository");
    const linkedWorktree = join(fixtureRoot, "linked-worktree");
    try {
      await mkdir(fixtureRepository);
      await writeFile(join(fixtureRepository, "source.ts"), "committed\n");
      await executeFile("git", ["init", "--quiet"], { cwd: fixtureRepository });
      await executeFile("git", ["add", "."], { cwd: fixtureRepository });
      await executeFile("git", [
        "-c", "user.name=Reserbase Verification",
        "-c", "user.email=verification@reserbase.invalid",
        "commit", "--quiet", "-m", "initialize repository family fixture",
      ], { cwd: fixtureRepository });
      await executeFile(
        "git",
        ["worktree", "add", "--quiet", "--detach", linkedWorktree, "HEAD"],
        { cwd: fixtureRepository },
      );

      await expect(stage42RepositoryFamilyBoundary(linkedWorktree, {}))
        .resolves.toBe(await realpath(fixtureRepository));
    } finally {
      await executeFile(
        "git",
        ["worktree", "remove", "--force", linkedWorktree],
        { cwd: fixtureRepository },
      ).catch(() => undefined);
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("checks minimum-source hygiene without Git metadata", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "stage-4-2-no-git-"));
    const baseline = join(fixtureRoot, "source");
    const source = join(fixtureRoot, "workspace");
    await mkdir(baseline);
    await cp(baseline, source, { recursive: true });
    const baselinePath = join(baseline, "source.txt");
    const sourcePath = join(source, "source.txt");
    const baselineLink = join(baseline, "source-link");
    const sourceLink = join(source, "source-link");
    try {
      await writeFile(baselinePath, "unchanged\n");
      await writeFile(sourcePath, "unchanged\n");
      await symlink("source.txt", baselineLink);
      await symlink("source.txt", sourceLink);
      await mkdir(join(source, "node_modules"));
      await writeFile(join(source, "node_modules", "generated.txt"), "allowed\n");
      expect(await stat(join(source, ".git")).then(
        () => true,
        () => false,
      )).toBe(false);
      await expect(runStage42Commands([], {
        environment: {},
        minimumSource: true,
        repositoryRoot: source,
      })).rejects.toThrow(/RESERBASE_STAGE4_2_SOURCE_ROOT|source baseline/iu);

      const result = await runStage42Commands([{
        arguments: ["--eval", "process.exit(0)"],
        command: process.execPath,
        label: "no-git no-op",
      }], {
        environment: { RESERBASE_STAGE4_2_SOURCE_ROOT: baseline },
        minimumSource: true,
        repositoryRoot: source,
      });
      expect(result.hygiene).toEqual({
        trackedDiff: true,
        trackedObjectIds: true,
        untrackedPaths: true,
      });

      await expect(runStage42Commands([{
        arguments: [
          "--eval",
          `require("node:fs").writeFileSync(${JSON.stringify(sourcePath)}, "changed\\n")`,
        ],
        command: process.execPath,
        label: "mutate minimum source",
      }], {
        environment: { RESERBASE_STAGE4_2_SOURCE_ROOT: baseline },
        minimumSource: true,
        repositoryRoot: source,
      })).rejects.toThrow(/changed repository state/iu);
      expect(await captureStage42MinimumSourceState(source)).toMatchObject({
        trackedDiff: expect.any(Buffer),
        trackedObjectIds: expect.any(Buffer),
        untrackedPaths: expect.any(Buffer),
      });

      await writeFile(sourcePath, "unchanged\n");
      const baselineMode = (await stat(baselinePath)).mode & 0o777;
      await chmod(sourcePath, baselineMode === 0o755 ? 0o644 : 0o755);
      await expect(captureStage42MinimumSourceState(source, baseline))
        .rejects.toThrow(/clean archive|source baseline/iu);
      await chmod(sourcePath, baselineMode);

      await rm(sourceLink);
      await symlink("node_modules/generated.txt", sourceLink);
      await expect(captureStage42MinimumSourceState(source, baseline))
        .rejects.toThrow(/clean archive|source baseline/iu);
      await rm(sourceLink);
      await symlink("source.txt", sourceLink);

      await writeFile(sourcePath, "install lifecycle mutation\n");
      await expect(runStage42Commands([{
        arguments: ["--eval", "process.exit(0)"],
        command: process.execPath,
        label: "pre-command archive comparison",
      }], {
        environment: { RESERBASE_STAGE4_2_SOURCE_ROOT: baseline },
        minimumSource: true,
        repositoryRoot: source,
      })).rejects.toThrow(/clean archive|source baseline/iu);
    } finally {
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("declares the minimum clean-archive command and reviewed evidence mount", () => {
    const minimum = minimumStage42Command(
      "/temporary/source",
      "stage-4-2-minimum-test",
      "/temporary/evidence/manifest.json",
      "0123456789abcdef0123456789abcdef01234567",
      {
        RESERBASE_MYSQL_PASSWORD: "mysql-secret-value",
        RESERBASE_POSTGRES_PASSWORD: "postgres-secret-value",
      },
    );
    expect(minimum.arguments).toEqual(expect.arrayContaining([
      "/temporary/source:/source:ro",
      "/temporary/evidence:/client-evidence:ro",
      "RESERBASE_STAGE4_2_CLIENT_EVIDENCE=/client-evidence/manifest.json",
      "RESERBASE_STAGE4_2_COMMIT=0123456789abcdef0123456789abcdef01234567",
      "RESERBASE_STAGE4_2_REPOSITORY_BOUNDARY=/workspace",
      "RESERBASE_STAGE4_2_SOURCE_ROOT=/source",
      "RESERBASE_MYSQL_PASSWORD",
      "RESERBASE_POSTGRES_PASSWORD",
      "node:22.13.0-bookworm",
    ]));
    expect(minimum.arguments.join("\n")).not.toMatch(
      /mysql-secret-value|postgres-secret-value/u,
    );
    expect(minimum.arguments.at(-1)).toContain(
      "pnpm verify:stage-4-2 --minimum-source",
    );
    const minimumLabels = minimumSourceStage42Commands("/temporary/reports")
      .map(({ label }) => label);
    expect(minimumLabels).not.toEqual(expect.arrayContaining([
      expect.stringMatching(/agent-browser|browser acceptance|commit history/iu),
    ]));
    expect(minimumLabels).toEqual(expect.arrayContaining([
      expect.stringMatching(/runner self-test/iu),
      expect.stringMatching(/actual-client evidence/iu),
    ]));
  });

  test("proves minimum container absence and preserves cleanup failures", async () => {
    const command = {
      arguments: ["run"],
      command: "docker",
      label: "minimum container fixture",
    };
    const successfulGate = Object.freeze({ gate: "pass" });
    const result = (
      exitCode: number,
      stderr: string,
      cleanupDiagnostics: readonly string[] = [],
    ) => ({
      cleanupDiagnostics,
      exitCode,
      signal: null,
      stderr,
      stdout: "",
    });

    const alreadyAbsent = [
      result(1, "Error response from daemon: No such container: stage42-test"),
      result(1, "Error: No such object: stage42-test"),
    ];
    await expect(runStage42MinimumContainer(command, "stage42-test", {
      dependencies: {
        execute: async () => alreadyAbsent.shift()!,
        runCommands: async () => successfulGate,
      },
      environment: {},
      repositoryRoot,
    })).resolves.toBe(successfulGate);

    const cleanupFailure = [
      result(1, "permission denied by Docker daemon"),
      result(0, ""),
    ];
    await expect(runStage42MinimumContainer(command, "stage42-test", {
      dependencies: {
        execute: async () => cleanupFailure.shift()!,
        runCommands: async () => {
          throw Object.assign(new Error("primary minimum gate failure"), {
            exitCode: 9,
          });
        },
      },
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 9,
      message: expect.stringMatching(
        /primary minimum gate failure[\s\S]*(?:permission denied|remained)/iu,
      ),
    });
  });

  test("validates the exact gate scope before minimum evidence and source preparation", async () => {
    const source = await readFile(
      resolve(repositoryRoot, "scripts/verify-stage-4-2.mjs"),
      "utf8",
    );
    const minimum = source.slice(
      source.indexOf("async function verifyMinimum()"),
      source.indexOf("const isMain"),
    );
    const evidencePreflight = minimum.indexOf("requireStage42ClientEvidencePath");
    const scopeValidation = minimum.indexOf("await validateRepositoryScope");
    const evidencePreparation = minimum.indexOf("prepareStage42ClientEvidence");
    const sourcePreparation = minimum.indexOf("prepareStage42MinimumSource");

    expect(evidencePreflight).toBeGreaterThanOrEqual(0);
    expect(scopeValidation).toBeGreaterThan(evidencePreflight);
    expect(evidencePreparation).toBeGreaterThan(scopeValidation);
    expect(sourcePreparation).toBeGreaterThan(evidencePreparation);
  });

  test("fails successful commands when owned cleanup is incomplete", async () => {
    const state = {
      trackedDiff: Buffer.from("same"),
      trackedObjectIds: Buffer.from("same"),
      untrackedPaths: Buffer.from("same"),
    };
    await expect(runStage42Commands([{
      arguments: [],
      command: "fixture",
      label: "cleanup contract",
    }], {
      dependencies: {
        captureState: async () => state,
        execute: async () => ({
          cleanupDiagnostics: ["run-owned listener remained occupied"],
          exitCode: 0,
          signal: null,
          stderr: "",
          stdout: "",
        }),
        signals: { subscribe: () => () => undefined },
        writeStderr: () => undefined,
        writeStdout: () => undefined,
      },
      environment: {},
      repositoryRoot,
    })).rejects.toThrow(/cleanup|listener|occupied/iu);
  });

  test("preserves Stage 4.2 command, signal, and repository-hygiene failures", async () => {
    const state = (value: string) => ({
      trackedDiff: Buffer.from(value),
      trackedObjectIds: Buffer.from(value),
      untrackedPaths: Buffer.from(value),
    });
    const command = { arguments: [], command: "fixture", label: "contract" };
    function dependencies(input: Readonly<{
      after?: string;
      exitCode: number;
      signal?: "SIGINT" | "SIGTERM";
    }>) {
      const states = [state("before"), state(input.after ?? "before")];
      let listener: ((signal: "SIGINT" | "SIGTERM") => void) | undefined;
      return {
        captureState: async () => states.shift()!,
        execute: async () => {
          if (input.signal !== undefined) listener?.(input.signal);
          return {
            cleanupDiagnostics: [],
            exitCode: input.exitCode,
            signal: input.signal ?? null,
            stderr: input.exitCode === 0 ? "" : "stage42 stderr",
            stdout: input.exitCode === 0 ? "" : "stage42 stdout",
          };
        },
        signals: {
          subscribe(next: typeof listener) {
            listener = next;
            return () => { listener = undefined; };
          },
        },
        writeStderr: () => undefined,
        writeStdout: () => undefined,
      };
    }

    await expect(runStage42Commands([command], {
      dependencies: dependencies({ exitCode: 9 }),
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 9,
      message: expect.stringMatching(/stage42 stdout[\s\S]*stage42 stderr/u),
    });
    await expect(runStage42Commands([command], {
      dependencies: dependencies({ exitCode: 143, signal: "SIGTERM" }),
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 143,
      message: expect.stringContaining("SIGTERM"),
    });
    await expect(runStage42Commands([command], {
      dependencies: dependencies({ after: "changed", exitCode: 0 }),
      environment: {},
      repositoryRoot,
    })).rejects.toThrow(/changed repository state/iu);

    const commandAndCaptureFailure = dependencies({ exitCode: 9 });
    let captureCount = 0;
    commandAndCaptureFailure.captureState = async () => {
      captureCount += 1;
      if (captureCount === 2) {
        throw new Error("clean source baseline changed during final capture");
      }
      return state("before");
    };
    await expect(runStage42Commands([command], {
      dependencies: commandAndCaptureFailure,
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 9,
      message: expect.stringMatching(
        /stage42 stdout[\s\S]*stage42 stderr[\s\S]*clean source baseline/iu,
      ),
    });
  });
});
