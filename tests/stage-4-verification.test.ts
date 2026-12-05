import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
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
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
  STAGE42_RELIABILITY_TASK_COMMITS,
  assertStage42CalDavProfileOutput,
  assertStage42ChangedPaths,
  assertStage42CommitHistory,
  assertStage42RepositoryObservation,
  assertStage42VitestReport,
  captureStage42RepositoryState,
  captureStage42MinimumSourceState,
  currentStage42Commands,
  minimumSourceStage42Commands,
  minimumStage42Command,
  prepareStage42MinimumSource,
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

describe("Stage 4.1 exit verification", () => {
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
        "node:22.24.0-bookworm",
        "sh",
        "-euc",
        [
          "set -eu",
          "cp -a /source /workspace",
          "cd /workspace",
          "npm install --global pnpm@11.29.1",
          'test "$(node --version)" = "v22.24.0"',
          'test "$(pnpm --version)" = "11.29.1"',
          "pnpm install --frozen-lockfile",
          "pnpm verify:stage-4-1 --minimum-source",
        ].join("\n"),
      ],
      command: "docker",
      label: "Run Stage 4.1 minimum source verification on Node.js 22.24.0",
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
  test("rejects database endpoints that accept TCP without answering a query", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Database preflight fixture did not bind a TCP port.");
    }
    const preflight = currentStage42Commands("/temporary/reports").find(
      ({ label }) => label === "Require healthy PostgreSQL and MySQL endpoints",
    );
    if (preflight === undefined) throw new Error("Database preflight command is missing.");

    try {
      await expect(executeFile(preflight.command, preflight.arguments, {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          RESERBASE_MYSQL_HOST: "127.0.0.1",
          RESERBASE_MYSQL_PORT: String(address.port),
          RESERBASE_MYSQL_USER: "root",
          RESERBASE_POSTGRES_HOST: "127.0.0.1",
          RESERBASE_POSTGRES_PORT: String(address.port),
          RESERBASE_POSTGRES_USER: "postgres",
        },
        timeout: 12_000,
      })).rejects.toThrow();
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
      await once(server, "close");
    }
  }, 15_000);

  test("keeps compatibility databases within the constrained verification budget", async () => {
    const compose = await readFile(
      resolve(repositoryRoot, "compose.compatibility.yaml"),
      "utf8",
    );

    expect(compose).toContain([
      "  mysql:",
      "    image: mysql:8.4",
      "    command:",
      "      - --performance-schema=OFF",
      "      - --innodb-buffer-pool-size=128M",
      "      - --innodb-log-buffer-size=8M",
      "      - --max-connections=64",
      "    environment:",
    ].join("\n"));
  });

  test("runs the repository-owned CalDAV profile harness without external client modes", async () => {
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
      "Run hermetic CalDAV client-profile acceptance",
      "Run real Stage 4 interaction browser acceptance",
    ]);
    const profileHarness = current.find(({ label }) => (
      label.includes("CalDAV client-profile")
    ));

    expect(manifest.scripts["test:stage-4-1:caldav-runner-self-test"]).toBe(
      "node tests/stage-4-1-caldav-client-acceptance.mjs --self-test",
    );
    expect(manifest.scripts["test:stage-4-2:caldav-profiles"]).toBe(
      "pnpm --filter @reserbase/testing build && "
        + "pnpm --filter @reserbase/reference-next build && "
        + "node tests/stage-4-2-caldav-profile-acceptance.mjs",
    );
    expect(manifest.scripts["verify:stage-4-2"]).toBe(
      "node scripts/verify-stage-4-2.mjs",
    );
    expect(manifest.scripts["verify:stage-4-2:minimum"]).toBe(
      "node scripts/verify-stage-4-2.mjs --minimum",
    );
    expect(profileHarness).toMatchObject({
      arguments: [
        "tests/stage-4-2-caldav-profile-acceptance.mjs",
        "--evidence-dir",
        "/temporary/reports/caldav-profiles",
      ],
      command: process.execPath,
    });

    const runtimePaths = [
      "scripts/verify-stage-4-2.mjs",
      "tests/stage-4-1-caldav-client-acceptance.mjs",
      "tests/stage-4-2-caldav-profile-acceptance.mjs",
      "packages/testing/src/stage-4-2/caldav-client-profiles.ts",
      "packages/testing/src/stage-4-2/stage-5-readiness-matrix.ts",
      "packages/testing/src/index.ts",
      "package.json",
    ];
    const sources = await Promise.all(runtimePaths.map(async (path) => ({
      path,
      source: await readFile(resolve(repositoryRoot, path), "utf8"),
    })));
    const forbidden = [
      "RESERBASE_STAGE4_2_" + "CLIENT_EVIDENCE",
      "--" + "adb-serial",
      "--" + "profile",
      "--" + "output-dir",
      "/" + "Applications",
      "graphical " + "automation",
      "emula" + "tor",
      "." + "apk",
    ];
    for (const { path, source } of sources) {
      for (const value of forbidden) {
        expect(source, `${path} contains forbidden runtime boundary ${value}`)
          .not.toContain(value);
      }
      expect(source, `${path} invokes the Android bridge command`)
        .not.toMatch(new RegExp(`\\b${"a" + "db"}\\b`, "iu"));
    }
  });

  test("retains only the hermetic Stage 4.1 runner self-test mode", async () => {
    const runner = await import("./stage-4-1-caldav-client-acceptance.mjs") as {
      parseCalDavAcceptanceArguments: (
        arguments_: readonly string[],
      ) => ReadonlyMap<string, string>;
    };
    expect([...runner.parseCalDavAcceptanceArguments(["--self-test"])])
      .toEqual([["self-test", "1"]]);
    expect(() => runner.parseCalDavAcceptanceArguments([]))
      .toThrow(/self-test|required|mode/iu);
    expect(() => runner.parseCalDavAcceptanceArguments([
      "--self-test", "--profile", "apple-calendar",
    ])).toThrow(/unknown argument/iu);
  });

  test("supports script-owned no-argument evidence and verifier-owned explicit evidence", async () => {
    const runner = await import("./stage-4-2-caldav-profile-acceptance.mjs") as {
      parseCalDavProfileArguments(arguments_: readonly string[]): Readonly<{
        evidenceDirectory?: string;
        mode: "explicit" | "script-owned";
      }>;
    };
    expect(runner.parseCalDavProfileArguments([])).toEqual({
      mode: "script-owned",
    });
    expect(runner.parseCalDavProfileArguments([
      "--evidence-dir",
      "/temporary/stage-4-2-evidence",
    ])).toEqual({
      evidenceDirectory: "/temporary/stage-4-2-evidence",
      mode: "explicit",
    });
    expect(() => runner.parseCalDavProfileArguments(["--evidence-dir"]))
      .toThrow(/evidence|usage|value/iu);
  });

  test("shifts reviewed CalDAV profile dates into the future and normalizes evidence", async () => {
    const runner = await import("./stage-4-2-caldav-profile-acceptance.mjs") as {
      createProfileRuntimeInstants(reference: Date): unknown;
      normalizeProfileRuntimeInstants(value: string, instants: unknown): string;
      renderProfileRuntimeInstants(value: string, instants: unknown): string;
    };
    const instants = runner.createProfileRuntimeInstants(
      new Date("2026-08-04T00:00:00.000Z"),
    );
    const reviewed = [
      "DTSTART:20260801T090000Z",
      "DTEND:20260801T100000Z",
      "2026-08-01T11:00:00.000Z",
    ].join("\n");
    const runtime = runner.renderProfileRuntimeInstants(reviewed, instants);

    expect(runtime).toBe([
      "DTSTART:20270801T090000Z",
      "DTEND:20270801T100000Z",
      "2027-08-01T11:00:00.000Z",
    ].join("\n"));
    expect(runner.normalizeProfileRuntimeInstants(runtime, instants))
      .toBe(reviewed);
  });

  test("preserves a caller-owned explicit evidence directory on preflight failure", async () => {
    const runner = await import("./stage-4-2-caldav-profile-acceptance.mjs");
    const fixtureRoot = await mkdtemp(join(
      tmpdir(),
      "reserbase-stage-4-2-explicit-owner-",
    ));
    const evidenceDirectory = join(fixtureRoot, "caller-evidence");
    const sentinel = join(evidenceDirectory, "caller-owned.txt");
    try {
      await mkdir(evidenceDirectory);
      await writeFile(sentinel, "preserve\n");
      await expect(runner.runCalDavProfileAcceptance({
        evidenceDirectory,
        environment: { RESERBASE_STAGE4_2_COMMIT: "invalid" },
      })).rejects.toThrow(/commit/iu);
      await expect(readFile(sentinel, "utf8")).resolves.toBe("preserve\n");
    } finally {
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("removes a profile directory when setup fails before host ownership", async () => {
    const [{ usingCleanup }, runner] = await Promise.all([
      import("../packages/testing/src/index.js"),
      import("./stage-4-2-caldav-profile-acceptance.mjs"),
    ]);
    const fixtureRoot = await mkdtemp(join(
      tmpdir(),
      "reserbase-stage-4-2-setup-cleanup-",
    ));
    const primary = new Error("profile seed setup failed");
    let profileDirectory: string | undefined;
    try {
      const failure = await runner.runCalDavProfileLifecycle({
        dependencies: {
          async assertTemporaryDirectoryRemoved(directory: string) {
            await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
          },
          async createTemporaryDirectory() {
            profileDirectory = await mkdtemp(join(fixtureRoot, "profile-"));
            return profileDirectory;
          },
          async prepare() {
            throw primary;
          },
          async removeTemporaryDirectory(directory: string) {
            await rm(directory, { force: true, recursive: true });
          },
          async run() {
            throw new Error("operation must not run");
          },
          async startHost() {
            throw new Error("host must not start");
          },
        },
        usingCleanup,
      }).catch((error: unknown) => error);

      expect(failure).toBe(primary);
      expect(profileDirectory).toBeDefined();
      await expect(stat(profileDirectory!)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test.each(["SIGINT", "SIGTERM"] as const)(
    "removes the real profile directory when %s interrupts held preparation",
    async (signal) => {
      const fixtureRoot = await mkdtemp(join(
        tmpdir(),
        "reserbase-stage-4-2-profile-signal-",
      ));
      const runnerUrl = pathToFileURL(resolve(
        repositoryRoot,
        "tests/stage-4-2-caldav-profile-acceptance.mjs",
      )).href;
      const child = spawn(process.execPath, [
        "--input-type=module",
        "--eval",
        [
          `import { runCalDavProfileLifecycle } from ${JSON.stringify(runnerUrl)}`,
          "import { lstat, mkdtemp, rm } from 'node:fs/promises'",
          "import { join } from 'node:path'",
          "const root = process.argv[1]",
          "const usingCleanup = async (run, cleanups) => {",
          "  let result; let primary",
          "  try { result = await run() } catch (error) { primary = error }",
          "  for (const cleanup of cleanups) { await cleanup() }",
          "  if (primary !== undefined) throw primary",
          "  return result",
          "}",
          "await runCalDavProfileLifecycle({",
          "  dependencies: {",
          "    async assertTemporaryDirectoryRemoved(directory) {",
          "      await lstat(directory).then(() => { throw new Error('retained') }, (error) => {",
          "        if (error?.code !== 'ENOENT') throw error",
          "      })",
          "    },",
          "    createTemporaryDirectory: () => mkdtemp(join(root, 'profile-')),",
          "    prepare: () => new Promise(() => { setInterval(() => {}, 1_000) }),",
          "    removeTemporaryDirectory: (directory) => rm(directory, { force: true, recursive: true }),",
          "    run: () => { throw new Error('operation must not run') },",
          "    startHost: () => { throw new Error('host must not start') },",
          "  },",
          "  usingCleanup,",
          "})",
        ].join("\n"),
        fixtureRoot,
      ], {
        cwd: repositoryRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stderr = [] as Buffer[];
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      const exit = once(child, "exit") as Promise<[
        number | null,
        NodeJS.Signals | null,
      ]>;
      let exited = false;
      child.once("exit", () => { exited = true; });
      try {
        const deadline = Date.now() + 5_000;
        let entries: string[] = [];
        while (entries.length === 0 && Date.now() < deadline) {
          entries = await readdir(fixtureRoot);
          if (entries.length === 0) {
            await new Promise((resolveWait) => setTimeout(resolveWait, 10));
          }
        }
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatch(/^profile-/u);
        expect(child.kill(signal)).toBe(true);

        const [code, observedSignal] = await Promise.race([
          exit,
          new Promise<never>((_resolve, reject) => {
            setTimeout(
              () => reject(new Error("profile signal fixture did not exit")),
              5_000,
            ).unref();
          }),
        ]);
        expect({ code, signal: observedSignal }).toEqual({ code: null, signal });
        expect(await readdir(fixtureRoot)).toEqual([]);
      } catch (error) {
        const diagnostic = Buffer.concat(stderr).toString("utf8");
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\n${diagnostic}`,
          { cause: error },
        );
      } finally {
        if (!exited) child.kill("SIGKILL");
        await rm(fixtureRoot, { force: true, recursive: true });
      }
    },
    15_000,
  );

  test.each(["SIGINT", "SIGTERM"] as const)(
    "removes the no-argument script-owned root when %s interrupts a real profile",
    async (signal) => {
      const fixtureRoot = await mkdtemp(join(
        tmpdir(),
        "reserbase-stage-4-2-script-signal-",
      ));
      const child = spawn(process.execPath, [
        resolve(repositoryRoot, "tests/stage-4-2-caldav-profile-acceptance.mjs"),
      ], {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          RESERBASE_STAGE4_2_COMMIT: "a".repeat(40),
          TEMP: fixtureRoot,
          TMP: fixtureRoot,
          TMPDIR: fixtureRoot,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdout = [] as Buffer[];
      const stderr = [] as Buffer[];
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      const exit = once(child, "exit") as Promise<[
        number | null,
        NodeJS.Signals | null,
      ]>;
      let exited = false;
      child.once("exit", () => { exited = true; });
      let outerRoot: string | undefined;
      try {
        const deadline = Date.now() + 10_000;
        let profileDirectoryObserved = false;
        while (!profileDirectoryObserved && Date.now() < deadline && !exited) {
          const entries = await readdir(fixtureRoot);
          const outerName = entries.find((name) => (
            name.startsWith("reserbase-stage-4-2-profile-script-")
          ));
          if (outerName !== undefined) outerRoot = join(fixtureRoot, outerName);
          profileDirectoryObserved = entries.some((name) => (
            name.startsWith("reserbase-stage-4-2-apple-calendar-")
          ));
          if (outerRoot === undefined || !profileDirectoryObserved) {
            await new Promise((resolveWait) => setTimeout(resolveWait, 10));
          }
        }
        expect(outerRoot).toBeDefined();
        expect(profileDirectoryObserved).toBe(true);
        expect(child.kill(signal)).toBe(true);

        const [code, observedSignal] = await Promise.race([
          exit,
          new Promise<never>((_resolve, reject) => {
            setTimeout(
              () => reject(new Error("no-argument signal fixture did not exit")),
              10_000,
            ).unref();
          }),
        ]);
        expect({ code, signal: observedSignal }).toEqual({ code: null, signal });
        await expect(stat(outerRoot!)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readdir(fixtureRoot)).toEqual([]);
      } catch (error) {
        throw new Error([
          error instanceof Error ? error.message : String(error),
          Buffer.concat(stdout).toString("utf8"),
          Buffer.concat(stderr).toString("utf8"),
        ].filter(Boolean).join("\n"), { cause: error });
      } finally {
        if (!exited) {
          child.kill("SIGTERM");
          await Promise.race([
            exit,
            new Promise<void>((resolveWait) => {
              setTimeout(resolveWait, 2_000).unref();
            }),
          ]).catch(() => undefined);
        }
        if (!exited) child.kill("SIGKILL");
        await rm(fixtureRoot, { force: true, recursive: true });
      }
    },
    20_000,
  );

  test("preserves an operational failure and host cleanup diagnostics while removing its directory", async () => {
    const [{ usingCleanup }, runner] = await Promise.all([
      import("../packages/testing/src/index.js"),
      import("./stage-4-2-caldav-profile-acceptance.mjs"),
    ]);
    const fixtureRoot = await mkdtemp(join(
      tmpdir(),
      "reserbase-stage-4-2-operation-cleanup-",
    ));
    const primary = new Error("profile operation failed") as Error & {
      cleanupDiagnostics?: readonly string[];
    };
    let profileDirectory: string | undefined;
    let hostTemporaryDirectory: string | undefined;
    try {
      const failure = await runner.runCalDavProfileLifecycle({
        dependencies: {
          async assertTemporaryDirectoryRemoved(directory: string) {
            await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
          },
          async createTemporaryDirectory() {
            profileDirectory = await mkdtemp(join(fixtureRoot, "profile-"));
            return profileDirectory;
          },
          async prepare() {
            return { prepared: true };
          },
          async removeTemporaryDirectory(directory: string) {
            await rm(directory, { force: true, recursive: true });
          },
          async run() {
            throw primary;
          },
          async startHost(_setup: unknown, directory: string) {
            hostTemporaryDirectory = directory;
            return {
              async close() {
                throw new Error("profile host cleanup failed");
              },
            };
          },
        },
        usingCleanup,
      }).catch((error: unknown) => error);

      expect(failure).toBe(primary);
      expect(primary.cleanupDiagnostics).toEqual([
        "profile host cleanup failed",
      ]);
      expect(hostTemporaryDirectory).toBe(profileDirectory);
      await expect(stat(profileDirectory!)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  });

  test("binds harness output to the exact source commit and result IDs", () => {
    const expectedCommit = "a".repeat(40);
    const expectedIds = [
      "caldav-profile:apple-calendar:pass",
      "caldav-profile:thunderbird:pass",
      "caldav-profile:davx5:pass",
    ];
    const output = `${JSON.stringify({
      caseId: "M4.2-T04-CALDAV-CLIENT-PROFILES",
      profileResultIds: expectedIds,
      sourceCommit: expectedCommit,
      status: "pass",
    })}\n`;
    expect(assertStage42CalDavProfileOutput(
      output,
      expectedCommit,
      expectedIds,
    )).toEqual(expectedIds);
    expect(() => assertStage42CalDavProfileOutput(
      output,
      "b".repeat(40),
      expectedIds,
    )).toThrow(/commit/iu);
    expect(() => assertStage42CalDavProfileOutput(
      output.replace("davx5", "renamed"),
      expectedCommit,
      expectedIds,
    )).toThrow(/identifier|profile/iu);
  });

  test("derives and retains one secret-safe CalDAV gate summary from validated evidence", async () => {
    const verifier = await import("../scripts/verify-stage-4-2.mjs") as unknown as {
      assertStage42CalDavGateSummary(
        input: unknown,
        options: Readonly<{
          expectedCommit: string;
          expectedProfiles: readonly Readonly<{
            profileDigest: string;
            profileId: string;
          }>[];
        }>,
      ): unknown;
      summarizeStage42CalDavProfileEvidence(input: unknown): unknown;
    };
    const expectedCommit = "a".repeat(40);
    const profileIds = ["apple-calendar", "thunderbird", "davx5"];
    const resultIds = profileIds.map((profileId) => (
      `caldav-profile:${profileId}:pass`
    ));
    const profileResults = profileIds.map((profileId, index) => ({
      applicationPassword: {
        applicationPasswordId:
          `00000000-0000-4000-8000-00000000000${String(index + 1)}`,
        scopes: ["calendar:read", "calendar:write"],
        secretFingerprint: String(index + 10).repeat(64).slice(0, 64),
      },
      cleanup: { hostClosed: true, temporaryDirectoryRemoved: true },
      profileDigest: String(index + 1).repeat(64),
      profileId,
      requests: Array.from({ length: 13 }, () => ({})),
      resultId: resultIds[index],
      traceDigest: String(index + 4).repeat(64),
    }));
    const evidence = { profileResults, schemaVersion: 1, sourceCommit: expectedCommit };
    const expectedProfiles = profileResults.map(({ profileDigest, profileId }) => ({
      profileDigest,
      profileId,
    }));
    const summary = verifier.summarizeStage42CalDavProfileEvidence(evidence);
    expect(verifier.assertStage42CalDavGateSummary(summary, {
      expectedCommit,
      expectedProfiles,
    })).toEqual({
      aggregateResultId: "M4.2-T04-CALDAV-CLIENT-PROFILES",
      credentialUniqueness: {
        credentialFingerprintCount: 3,
        issuedCredentialCount: 3,
      },
      profiles: profileResults.map((profile) => ({
        cleanup: profile.cleanup,
        profileDigest: profile.profileDigest,
        profileId: profile.profileId,
        requestCount: 13,
        traceDigest: profile.traceDigest,
      })),
      scenario: "stage-4-2-caldav-profile-summary",
      sourceCommit: expectedCommit,
    });
    expect(JSON.stringify(summary)).not.toMatch(
      /applicationPasswordId|secretFingerprint|rb_cal_|credential secret/iu,
    );

    const changed = structuredClone(summary) as {
      profiles: Array<{ profileDigest: string }>;
    };
    changed.profiles[0]!.profileDigest = "f".repeat(64);
    expect(() => verifier.assertStage42CalDavGateSummary(changed, {
      expectedCommit,
      expectedProfiles,
    })).toThrow(/profile|digest/iu);
    const secret = structuredClone(summary) as Record<string, unknown>;
    secret.rawSecret = "rb_cal_forbidden";
    expect(() => verifier.assertStage42CalDavGateSummary(secret, {
      expectedCommit,
      expectedProfiles,
    })).toThrow(/field|secret|summary/iu);
  });

  test("returns and emits the CalDAV summary from the same validated gate run", async () => {
    const expectedCommit = "a".repeat(40);
    const profileIds = ["apple-calendar", "thunderbird", "davx5"];
    const resultIds = profileIds.map((profileId) => (
      `caldav-profile:${profileId}:pass`
    ));
    const profileResults = profileIds.map((profileId, index) => ({
      applicationPassword: {
        applicationPasswordId:
          `00000000-0000-4000-8000-00000000000${String(index + 1)}`,
        scopes: ["calendar:read", "calendar:write"],
        secretFingerprint: String(index + 10).repeat(64).slice(0, 64),
      },
      cleanup: { hostClosed: true, temporaryDirectoryRemoved: true },
      profileDigest: String(index + 1).repeat(64),
      profileId,
      requests: Array.from({ length: 13 }, () => ({})),
      resultId: resultIds[index],
      traceDigest: String(index + 4).repeat(64),
    }));
    const evidence = { profileResults, schemaVersion: 1, sourceCommit: expectedCommit };
    const writes: string[] = [];
    const state = {
      trackedDiff: Buffer.from("same"),
      trackedObjectIds: Buffer.from("same"),
      untrackedPaths: Buffer.from("same"),
    };
    const result = await runStage42Commands([{
      arguments: [],
      command: "profile-fixture",
      evidence: {
        evidencePath: "/temporary/profile-evidence.json",
        type: "caldav-profiles",
      },
      label: "profile summary fixture",
    }], {
      dependencies: {
        captureState: async () => state,
        execute: async () => ({
          cleanupDiagnostics: [],
          exitCode: 0,
          signal: null,
          stderr: "",
          stdout: `${JSON.stringify({
            caseId: "M4.2-T04-CALDAV-CLIENT-PROFILES",
            profileResultIds: resultIds,
            sourceCommit: expectedCommit,
            status: "pass",
          })}\n`,
        }),
        loadExpectedEvidence: async () => ({
          caldavClientProfileResultIds: resultIds,
        }),
        signals: { subscribe: () => () => undefined },
        validateCalDavProfileEvidence: async () => ({
          evidence,
          profiles: profileResults.map(({ profileDigest, profileId }) => ({
            profileDigest,
            profileId,
          })),
        }),
        writeStderr: () => undefined,
        writeStdout: (value: string) => writes.push(value),
      },
      environment: { RESERBASE_STAGE4_2_COMMIT: expectedCommit },
      repositoryRoot,
    });
    expect(result.caldavProfileSummary).toMatchObject({
      aggregateResultId: "M4.2-T04-CALDAV-CLIENT-PROFILES",
      sourceCommit: expectedCommit,
    });
    const summaries = writes.flatMap((value) => value.split("\n")).flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as { scenario?: string };
        return parsed.scenario === "stage-4-2-caldav-profile-summary"
          ? [parsed]
          : [];
      } catch {
        return [];
      }
    });
    expect(summaries).toEqual([result.caldavProfileSummary]);
    expect(writes.join("")).not.toMatch(/rb_cal_|applicationPasswordId|secretFingerprint/iu);
  });

  test("runs the standalone profile package command from generated-artifact-free source", async () => {
    const fixtureRoot = await mkdtemp(join(
      tmpdir(),
      "reserbase-stage-4-2-standalone-clean-",
    ));
    const archive = join(fixtureRoot, "source.tar");
    const source = join(fixtureRoot, "source");
    try {
      const minimumSourceRoot = process.env.RESERBASE_STAGE4_2_SOURCE_ROOT;
      if (minimumSourceRoot !== undefined) {
        if (!isAbsolute(minimumSourceRoot)) {
          throw new TypeError(
            "RESERBASE_STAGE4_2_SOURCE_ROOT must be an absolute path",
          );
        }
        await cp(minimumSourceRoot, source, { recursive: true });
      } else {
        await mkdir(source);
        await executeFile("git", [
          "archive", "--format=tar", "--output", archive, "HEAD",
        ], { cwd: repositoryRoot });
        await executeFile("tar", ["-xf", archive, "-C", source]);
      }
      await cp(
        resolve(repositoryRoot, "package.json"),
        resolve(source, "package.json"),
      );
      await expect(stat(resolve(source, "packages/testing/dist")))
        .rejects.toMatchObject({ code: "ENOENT" });
      await expect(stat(resolve(source, "apps/reference-next/.next")))
        .rejects.toMatchObject({ code: "ENOENT" });
      await executeFile("pnpm", ["install", "--offline", "--frozen-lockfile"], {
        cwd: source,
        env: { ...process.env, CI: "1" },
        maxBuffer: 10 * 1024 * 1024,
      });
      const execution = await executeFile(
        "pnpm",
        ["test:stage-4-2:caldav-profiles"],
        {
          cwd: source,
          env: {
            ...process.env,
            RESERBASE_STAGE4_2_COMMIT: "a".repeat(40),
          },
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      expect(execution.stdout).toContain("M4.2-T04-CALDAV-CLIENT-PROFILES");
      await expect(stat(resolve(source, "packages/testing/dist/index.js")))
        .resolves.toBeDefined();
      await expect(stat(resolve(source, "apps/reference-next/.next")))
        .resolves.toBeDefined();
    } finally {
      await rm(fixtureRoot, { force: true, recursive: true });
    }
  }, 120_000);

  test.each([
    { arguments: [] as string[], mode: "no-argument" },
    { arguments: ["--evidence-dir"] as string[], mode: "explicit" },
  ])("executes validation through a repository symlink in $mode mode", async ({
    arguments: prefix,
  }) => {
    const fixtureRoot = await mkdtemp(join(
      tmpdir(),
      "reserbase-stage-4-2-symlink-entry-",
    ));
    const runtimeRoot = join(fixtureRoot, "runtime");
    const link = join(fixtureRoot, "profile-runner.mjs");
    const evidenceDirectory = join(fixtureRoot, "caller-evidence");
    try {
      await mkdir(runtimeRoot);
      await symlink(
        resolve(repositoryRoot, "tests/stage-4-2-caldav-profile-acceptance.mjs"),
        link,
      );
      const arguments_ = prefix.length === 0
        ? []
        : [...prefix, evidenceDirectory];
      const outcome = await executeFile(process.execPath, [link, ...arguments_], {
        cwd: repositoryRoot,
        env: {
          ...process.env,
          RESERBASE_STAGE4_2_COMMIT: "invalid",
          TEMP: runtimeRoot,
          TMP: runtimeRoot,
          TMPDIR: runtimeRoot,
        },
      }).then(
        (value) => ({ code: 0, ...value }),
        (error: { code?: number; stderr?: string; stdout?: string }) => ({
          code: error.code,
          stderr: error.stderr ?? "",
          stdout: error.stdout ?? "",
        }),
      );
      expect(outcome.code).toBe(1);
      expect(outcome.stderr).toMatch(/source commit|commit is invalid/iu);
      expect(outcome.stdout).toBe("");
      expect(await readdir(runtimeRoot)).toEqual([]);
      await expect(stat(evidenceDirectory)).rejects.toMatchObject({ code: "ENOENT" });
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
    const priorClosure = {
      commit: "92a6f5f80cad180ade918e968dd6060de4eb6315",
      subject: "test: close stage 4.2 acceptance",
    };
    const clientProfile = {
      commit: "a92b74f4435d6f1c06af364c5107e090e980f46f",
      subject: "test(caldav): add hermetic client profile acceptance",
    };
    const correction = {
      commit: "0123456789abcdef0123456789abcdef01234567",
      subject: "test: diagnose resource-constrained stage 4.2 gates",
    };
    const valid = [
      ...STAGE42_RELIABILITY_TASK_COMMITS,
      priorClosure,
      clientProfile,
      correction,
    ];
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
    expect(STAGE42_CHANGED_PATHS).toEqual(expect.arrayContaining([
      "compose.compatibility.yaml",
      "packages/testing/src/process/owned-process.ts",
      "packages/testing/src/stage-4-2/caldav-client-profiles.ts",
      "packages/testing/test/owned-process.test.ts",
      "packages/testing/test/stage-4-2-caldav-client-profiles.test.ts",
      "tests/stage-4-2-caldav-profile-acceptance.mjs",
    ]));
    expect(() => assertStage42ChangedPaths([
      ...STAGE42_CHANGED_PATHS,
      "packages/notifications/src/outbox.ts",
    ])).toThrow(/Stage 5|unknown path/iu);
    expect(() => assertStage42ChangedPaths(
      STAGE42_CHANGED_PATHS.filter((path) => !path.includes("stage-5-readiness-matrix")),
    )).toThrow(/required path/iu);
  });

  test("rejects dirty state, operation drift, and migration 18", () => {
    const expected = {
      changedPaths: STAGE42_CHANGED_PATHS,
      commitHistory: [
        ...STAGE42_RELIABILITY_TASK_COMMITS,
        {
          commit: "92a6f5f80cad180ade918e968dd6060de4eb6315",
          subject: "test: close stage 4.2 acceptance",
        },
        {
          commit: "a92b74f4435d6f1c06af364c5107e090e980f46f",
          subject: "test(caldav): add hermetic client profile acceptance",
        },
        {
          commit: "0123456789abcdef0123456789abcdef01234567",
          subject: "test: diagnose resource-constrained stage 4.2 gates",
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

  test("declares the minimum clean-archive command without external evidence mounts", () => {
    const minimum = minimumStage42Command(
      "/temporary/source",
      "stage-4-2-minimum-test",
      "0123456789abcdef0123456789abcdef01234567",
      {
        RESERBASE_MYSQL_PASSWORD: "mysql-secret-value",
        RESERBASE_POSTGRES_PASSWORD: "postgres-secret-value",
      },
    );
    expect(minimum.arguments).toEqual(expect.arrayContaining([
      "/temporary/source:/source:ro",
      "RESERBASE_STAGE4_2_COMMIT=0123456789abcdef0123456789abcdef01234567",
      "RESERBASE_STAGE4_2_REPOSITORY_BOUNDARY=/workspace",
      "RESERBASE_STAGE4_2_SOURCE_ROOT=/source",
      "RESERBASE_MYSQL_PASSWORD",
      "RESERBASE_POSTGRES_PASSWORD",
      "node:22.24.0-bookworm",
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
      expect.stringMatching(/hermetic CalDAV client-profile acceptance/iu),
    ]));
    expect(minimum.arguments.join("\n")).not.toMatch(
      /client-evidence|RESERBASE_STAGE4_2_CLIENT_EVIDENCE/iu,
    );
    expect(minimum.arguments).not.toContain("--rm");
  });

  test.each([
    ["v22.13.0", false],
    ["v22.24.0", true],
    ["v23.12.0", false],
    ["v24.11.0", true],
  ])("validates Node.js %s runtime evidence with supported=%s", async (version, supported) => {
    const state = {
      trackedDiff: Buffer.alloc(0),
      trackedObjectIds: Buffer.alloc(0),
      untrackedPaths: Buffer.alloc(0),
    };
    const result = runStage42Commands([{
      arguments: ["--version"],
      command: "node",
      evidence: { name: "node", type: "version" },
      label: "Record Node.js version",
    }], {
      dependencies: {
        captureState: async () => state,
        execute: async () => ({ exitCode: 0, signal: null, stderr: "", stdout: version }),
        signals: { subscribe: () => () => undefined },
        writeStderr: () => undefined,
        writeStdout: () => undefined,
      },
      repositoryRoot,
    });
    if (supported) {
      await expect(result).resolves.toMatchObject({ runtimeVersions: { node: version } });
    } else {
      await expect(result).rejects.toThrow("outside the supported range");
    }
  });

  test("inspects minimum OOM state before proving exact container absence", async () => {
    const command = {
      arguments: ["run"],
      command: "docker",
      label: "minimum container fixture",
    };
    const successfulGate = Object.freeze({ gate: "pass" });
    const result = (
      exitCode: number,
      stderr: string,
      stdout = "",
      cleanupDiagnostics: readonly string[] = [],
    ) => ({
      cleanupDiagnostics,
      exitCode,
      signal: null,
      stderr,
      stdout,
    });

    const successfulCalls: string[][] = [];
    await expect(runStage42MinimumContainer(command, "stage42-test", {
      dependencies: {
        execute: async ({ arguments: arguments_ }: { arguments: string[] }) => {
          successfulCalls.push(arguments_);
          if (arguments_.includes("{{.State.OOMKilled}}")) {
            return result(0, "", "false\n");
          }
          if (arguments_[0] === "rm") return result(0, "");
          return result(1, "Error: No such object: stage42-test");
        },
        runCommands: async () => successfulGate,
      },
      environment: {},
      repositoryRoot,
    })).resolves.toBe(successfulGate);
    expect(successfulCalls).toEqual([
      ["inspect", "--format", "{{.State.OOMKilled}}", "stage42-test"],
      ["rm", "--force", "stage42-test"],
      ["container", "inspect", "stage42-test"],
    ]);

    const cleanupCalls: string[][] = [];
    const cleanupFailure = await runStage42MinimumContainer(command, "stage42-test", {
      dependencies: {
        execute: async ({ arguments: arguments_ }: { arguments: string[] }) => {
          cleanupCalls.push(arguments_);
          if (arguments_.includes("{{.State.OOMKilled}}")) {
            return result(0, "", "false\n");
          }
          if (arguments_[0] === "rm") {
            return result(1, "permission denied by Docker daemon");
          }
          return result(0, "");
        },
        runCommands: async () => {
          throw Object.assign(new Error("primary minimum gate failure"), {
            exitCode: 9,
          });
        },
      },
      environment: {},
      repositoryRoot,
    }).catch((error: unknown) => error);
    expect(cleanupFailure).toMatchObject({
      exitCode: 9,
      message: expect.stringMatching(
        /primary minimum gate failure[\s\S]*(?:permission denied|remained)/iu,
      ),
    });
    expect((cleanupFailure as Error).message).not.toMatch(/OOM-killed/iu);
    expect(cleanupCalls[0]).toEqual([
      "inspect", "--format", "{{.State.OOMKilled}}", "stage42-test",
    ]);

    const oomCalls: string[][] = [];
    await expect(runStage42MinimumContainer(command, "stage42-test", {
      dependencies: {
        execute: async ({ arguments: arguments_ }: { arguments: string[] }) => {
          oomCalls.push(arguments_);
          if (arguments_.includes("{{.State.OOMKilled}}")) {
            return result(0, "", "true\n");
          }
          if (arguments_[0] === "rm") return result(0, "");
          return result(1, "Error: No such object: stage42-test");
        },
        runCommands: async () => {
          throw Object.assign(new Error("minimum command exited with code 137"), {
            exitCode: 137,
          });
        },
      },
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 137,
      message: expect.stringMatching(
        /minimum command exited with code 137[\s\S]*OOM-killed[\s\S]*two-gigabyte environment/iu,
      ),
    });
    expect(oomCalls).toEqual([
      ["inspect", "--format", "{{.State.OOMKilled}}", "stage42-test"],
      ["rm", "--force", "stage42-test"],
      ["container", "inspect", "stage42-test"],
    ]);

    const absentCalls: string[][] = [];
    await expect(runStage42MinimumContainer(command, "stage42-test", {
      dependencies: {
        execute: async ({ arguments: arguments_ }: { arguments: string[] }) => {
          absentCalls.push(arguments_);
          return result(1, "Error: No such object: stage42-test");
        },
        runCommands: async () => {
          throw Object.assign(new Error("minimum container launch failed"), {
            exitCode: 125,
          });
        },
      },
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 125,
      message: "minimum container launch failed",
    });
    expect(absentCalls).toEqual([
      ["inspect", "--format", "{{.State.OOMKilled}}", "stage42-test"],
      ["rm", "--force", "stage42-test"],
      ["container", "inspect", "stage42-test"],
    ]);

    await expect(runStage42MinimumContainer(command, "stage42-test", {
      dependencies: {
        execute: async ({ arguments: arguments_ }: { arguments: string[] }) => {
          if (arguments_.includes("{{.State.OOMKilled}}")) {
            return result(1, "permission denied while inspecting OOM state");
          }
          if (arguments_[0] === "rm") return result(0, "");
          return result(1, "Error: No such object: stage42-test");
        },
        runCommands: async () => {
          throw Object.assign(new Error("minimum gate failed first"), {
            exitCode: 17,
          });
        },
      },
      environment: {},
      repositoryRoot,
    })).rejects.toMatchObject({
      exitCode: 17,
      message: expect.stringMatching(
        /minimum gate failed first[\s\S]*OOM state could not be inspected[\s\S]*permission denied/iu,
      ),
    });
  });

  test("validates the exact gate scope before minimum source preparation", async () => {
    const source = await readFile(
      resolve(repositoryRoot, "scripts/verify-stage-4-2.mjs"),
      "utf8",
    );
    const minimum = source.slice(
      source.indexOf("async function verifyMinimum()"),
      source.indexOf("const isMain"),
    );
    const scopeValidation = minimum.indexOf("await validateRepositoryScope");
    const sourcePreparation = minimum.indexOf("prepareStage42MinimumSource");

    expect(scopeValidation).toBeGreaterThanOrEqual(0);
    expect(sourcePreparation).toBeGreaterThan(scopeValidation);
    expect(minimum).not.toMatch(
      /requireStage42ClientEvidencePath|prepareStage42ClientEvidence/iu,
    );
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

  test("reports secret-safe Vitest failure classes and durations before cleanup", async () => {
    const fixtureRoot = await mkdtemp(join(
      tmpdir(),
      "reserbase-stage-4-2-vitest-failure-",
    ));
    const reportPath = join(fixtureRoot, "unit.json");
    const state = {
      trackedDiff: Buffer.from("same"),
      trackedObjectIds: Buffer.from("same"),
      untrackedPaths: Buffer.from("same"),
    };
    await writeFile(reportPath, JSON.stringify({
      success: false,
      testResults: [{
        assertionResults: [
          {
            ancestorTitles: ["owned process lifecycle"],
            duration: 60_000.6,
            failureMessages: ["Test timed out in 60000ms. credential-marker"],
            status: "failed",
            title: "times out",
          },
          {
            ancestorTitles: ["owned process lifecycle"],
            duration: 13.1,
            failureMessages: ["connect ECONNREFUSED 127.0.0.1:1 credential-marker"],
            status: "failed",
            title: "loses a database connection",
          },
          {
            ancestorTitles: ["owned process lifecycle"],
            duration: 20_001,
            failureMessages: ["OAuth live-provider worker command timed out credential-marker"],
            status: "failed",
            title: "loses a worker",
          },
          {
            ancestorTitles: ["owned process lifecycle"],
            duration: 42,
            failureMessages: ["JavaScript heap out of memory credential-marker"],
            status: "failed",
            title: "exhausts memory",
          },
          {
            ancestorTitles: ["owned process lifecycle"],
            duration: 7,
            failureMessages: ["expected true to be false credential-marker"],
            status: "failed",
            title: "fails an assertion",
          },
        ],
        name: resolve(
          repositoryRoot,
          "packages/testing/test/owned-process.test.ts",
        ),
      }],
    }));

    try {
      const failure = await runStage42Commands([{
        arguments: [],
        command: "fixture",
        evidence: { project: "unit", reportPath, type: "vitest" },
        label: "unit diagnostic contract",
      }], {
        dependencies: {
          captureState: async () => state,
          execute: async () => ({
            cleanupDiagnostics: [],
            exitCode: 1,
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
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toMatch(/Command duration: [0-9]+ ms\./u);
      expect(message).toMatch(/owned process lifecycle > times out \[class=timeout, duration=60001ms\]/u);
      expect(message).toMatch(/loses a database connection \[class=network, duration=13ms\]/u);
      expect(message).toMatch(/loses a worker \[class=worker, duration=20001ms\]/u);
      expect(message).toMatch(/exhausts memory \[class=oom, duration=42ms\]/u);
      expect(message).toMatch(/fails an assertion \[class=assertion, duration=7ms\]/u);
      expect(message).not.toContain("credential-marker");
      expect(message).not.toContain("ECONNREFUSED");
      expect(message).not.toContain("heap out of memory");
    } finally {
      await rm(fixtureRoot, { force: true, recursive: true });
    }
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
