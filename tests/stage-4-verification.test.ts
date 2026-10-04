import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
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
