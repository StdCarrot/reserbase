import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { describe, expect, test } from "vitest";

import {
  STAGE4_MINIMUM_OVERLAY_PATHS,
  currentStage4Commands,
  runStage4Commands,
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
    expect(STAGE4_MINIMUM_OVERLAY_PATHS).toContain(
      "tests/stage-4-verification.test.ts",
    );
    expect(STAGE4_MINIMUM_OVERLAY_PATHS).toContain("pnpm-lock.yaml");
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
});
