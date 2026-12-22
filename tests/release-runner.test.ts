import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { assertReleaseCoverage, packageProof, releaseSteps, requireEvidenceKeys, verifyRetainedArchives } from "../scripts/verify-release.mjs";

test("the release plan names every current and historical delivery gate", () => {
  const steps = releaseSteps("/tmp/release-evidence");
  expect(() => assertReleaseCoverage(steps)).not.toThrow();
  expect(() => assertReleaseCoverage(steps.filter(({ id }) => id !== "lambda-invocation"))).toThrow(/coverage/i);
  expect(() => assertReleaseCoverage([...steps, steps[0]])).toThrow(/duplicate/i);
});

test("accepts exact ordered evidence and rejects missing, duplicate and substituted cases", () => {
  expect(() => requireEvidenceKeys(["first", "second"], ["first", "second"])).not.toThrow();
  expect(() => requireEvidenceKeys(["first", "second"], ["first"])).toThrow(/evidence/i);
  expect(() => requireEvidenceKeys(["first", "second"], ["first", "first"])).toThrow(/evidence/i);
  expect(() => requireEvidenceKeys(["first", "second"], ["first", "substitute"])).toThrow(/evidence/i);
});

test("accepts only complete machine-readable archive and consumer evidence", () => {
  const version = "0.1.0";
  const report = {
    archives: ["admin", "auth", "caldav", "cli", "core", "next", "notifications",
      "payments", "sdk", "server", "testing", "typeorm"].map((name) => ({
      package: `@reserbase/${name}`, filename: `reserbase-${name}-${version}.tgz`, version, sha256: "a".repeat(64),
    })),
    consumer: { migrations: 26, repeat: 0, nextBuild: true, sdkImport: true },
    bookingDemo: { migrations: 26, repeat: 0, nextBuild: true, bookingFlow: true },
  };
  const output = JSON.stringify(report);
  expect(packageProof(output)).toEqual(report);
  expect(() => packageProof(JSON.stringify({ ...report, bookingDemo: undefined }))).toThrow(/booking demo/i);
  expect(() => packageProof(output.slice(0, -1))).toThrow();
  expect(() => packageProof(JSON.stringify({ ...report, archives: report.archives.slice(1) }))).toThrow(/archive/i);
  expect(() => packageProof(JSON.stringify({ ...report, consumer: { ...report.consumer, repeat: 1 } }))).toThrow(/consumer/i);
});

test("retained package bytes must match the verified archive", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reserbase-release-archives-"));
  try {
    const filename = "reserbase-test-0.1.0.tgz";
    const path = join(directory, filename);
    const sha256 = createHash("sha256").update("verified bytes").digest("hex");
    const proof = { archives: [{ filename, sha256 }] };
    await writeFile(path, "verified bytes");
    await expect(verifyRetainedArchives(directory, proof)).resolves.toBeUndefined();
    await writeFile(path, "repacked bytes");
    await expect(verifyRetainedArchives(directory, proof)).rejects.toThrow(/digest changed/i);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
