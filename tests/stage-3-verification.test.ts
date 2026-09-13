import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import {
  STAGE3_MINIMUM_OVERLAY_PATHS,
} from "../scripts/verify-stage-3.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");

describe("Stage 3 source verification", () => {
  test("serializes recursive builds, typechecks, and test files", async () => {
    const manifest = JSON.parse(
      await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
    ) as {
      readonly scripts: Readonly<Record<string, string>>;
    };

    expect(manifest.scripts["build:verification"]).toBe(
      "pnpm --recursive --workspace-concurrency=1 --if-present run build",
    );
    expect(manifest.scripts["typecheck:verification"]).toBe(
      "pnpm --recursive --workspace-concurrency=1 --if-present run typecheck",
    );
    expect(manifest.scripts["test:verification"]).toBe(
      "pnpm exec vitest run --no-file-parallelism",
    );
    expect(manifest.scripts.verify).toBe(
      "pnpm build:verification && pnpm typecheck:verification && pnpm test:verification && pnpm check:boundaries",
    );
    expect(manifest.scripts["verify:stage-2-1:source"]).toMatch(
      /^pnpm build:verification && pnpm typecheck:verification && pnpm test:verification && /,
    );
    expect(manifest.scripts["verify:stage-3:source"]).toContain("pnpm verify");
    expect(STAGE3_MINIMUM_OVERLAY_PATHS).toContain(
      "tests/stage-3-verification.test.ts",
    );
  });
});
