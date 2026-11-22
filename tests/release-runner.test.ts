import { expect, test } from "vitest";

import { assertReleaseCoverage, packageProof, releaseSteps, requireEvidenceKeys } from "../scripts/verify-release.mjs";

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
  const report = {
    archives: Array.from({ length: 12 }, (_, index) => ({ package: `test-${index}`, version: "0.0.0", sha256: "a".repeat(64) })),
    consumer: { migrations: 23, repeat: 0, nextBuild: true, sdkImport: true },
    bookingDemo: { migrations: 23, repeat: 0, nextBuild: true, bookingFlow: true },
  };
  const output = JSON.stringify(report);
  expect(packageProof(output)).toEqual(report);
  expect(() => packageProof(JSON.stringify({ ...report, bookingDemo: undefined }))).toThrow(/booking demo/i);
  expect(() => packageProof(output.slice(0, -1))).toThrow();
  expect(() => packageProof(JSON.stringify({ ...report, archives: report.archives.slice(1) }))).toThrow(/archive/i);
  expect(() => packageProof(JSON.stringify({ ...report, consumer: { ...report.consumer, repeat: 1 } }))).toThrow(/consumer/i);
});
