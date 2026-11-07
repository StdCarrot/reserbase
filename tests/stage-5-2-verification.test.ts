import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, test } from "vitest";

import {
  STAGE_5_1_REQUIRED_REFERENCE_TEST_FILES,
  STAGE_5_2_REQUIRED_REFERENCE_TEST_FILES,
} from "../scripts/verify-stage-5.mjs";
import { executeVerificationCommand } from "../scripts/verification-process.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
const requiredReferenceFiles = [
  "test/operation-composition.test.ts",
  "test/delivery-administration.test.ts",
  "test/payment-callback-route.test.ts",
  "test/administration.test.ts",
  "test/booking-test-window.test.ts",
  "test/public-api.test.ts",
  "test/production-server.test.ts",
  "test/oauth-endpoints.test.ts",
  "test/auth-browser.test.ts",
  "test/shared-auth-persistence.test.ts",
];

describe("Stage 5.2 restored exit verification", () => {
  test("retains the inherited reference suite and binds both exit paths", async () => {
    expect(STAGE_5_2_REQUIRED_REFERENCE_TEST_FILES).toEqual(requiredReferenceFiles);
    expect(STAGE_5_2_REQUIRED_REFERENCE_TEST_FILES)
      .toEqual(expect.arrayContaining(STAGE_5_1_REQUIRED_REFERENCE_TEST_FILES));
    const source = await readFile(join(repositoryRoot, "scripts/verify-stage-5.mjs"), "utf8");
    expect(source).toContain("...STAGE_5_2_REQUIRED_REFERENCE_TEST_FILES");
    expect(source.match(/\breferenceTests\(\);/gu)).toHaveLength(2);
  });

  test("exposes current and minimum aliases without replacing earlier gates", async () => {
    const { scripts } = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));
    expect(scripts["verify:stage-5-2"]).toBe("node scripts/verify-stage-5.mjs");
    expect(scripts["verify:stage-5-2:minimum"])
      .toBe("node scripts/verify-stage-5.mjs --minimum");
    expect(scripts["verify:stage-5"]).toBe("node scripts/verify-stage-5.mjs");
    expect(scripts["verify:stage-5:minimum"])
      .toBe("node scripts/verify-stage-5.mjs --minimum");
  });

  test("propagates a reference failure through the actual minimum-source gate", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "reserbase-stage52-gate-"));
    const binDirectory = join(fixtureRoot, "bin");
    const commandLog = join(fixtureRoot, "commands.jsonl");
    try {
      await mkdir(binDirectory);
      await writeFile(join(binDirectory, "pnpm"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.RESERBASE_TEST_COMMAND_LOG, JSON.stringify(args) + "\\n");
if (args.length === 1 && args[0] === "verify") process.exit(0);
if (args[0] === "--dir" && args[1] === "apps/reference-next") process.exit(17);
process.exit(99);
`, { mode: 0o755 });
      const result = await executeVerificationCommand({
        command: process.execPath,
        arguments: [join(repositoryRoot, "scripts/verify-stage-5.mjs"), "--minimum-source"],
        cwd: repositoryRoot,
        environment: {
          ...process.env,
          PATH: `${binDirectory}:${process.env.PATH ?? ""}`,
          RESERBASE_TEST_COMMAND_LOG: commandLog,
        },
        timeoutMs: 10_000,
      });
      expect(result.exitCode).toBe(1);
      expect(result.timedOut).toBe(false);
      expect(result.cleanupDiagnostics).toEqual([]);
      expect(result.registryDiagnostics).toBeNull();
      const commands = (await readFile(commandLog, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line));
      expect(commands).toEqual([
        ["verify"],
        [
          "--dir", "apps/reference-next", "exec", "vitest", "run",
          "--config", "vitest.config.ts", ...requiredReferenceFiles,
          "--no-file-parallelism",
        ],
      ]);
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  }, 20_000);
});
