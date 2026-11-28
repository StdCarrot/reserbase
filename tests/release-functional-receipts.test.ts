import { expect, test } from "vitest";

import { verifyFunctionalReceipt } from "../scripts/run-stage-6-database-functional.mjs";

const file = "/workspace/fixture.test.ts";
const collected = ["suite > runs", "suite > intentional"].map((name) => ({ file, name }));
const spec = { files: ["fixture.test.ts"], pattern: " runs$", selectedCount: 1 };
function report(results: [string, string][]) {
  const passed = results.filter(([, status]) => status === "passed").length;
  return {
    success: true,
    numFailedTests: 0,
    numFailedTestSuites: 0,
    numTodoTests: 0,
    numPassedTests: passed,
    numPendingTests: results.length - passed,
    numTotalTests: results.length,
    testResults: [{ name: file, assertionResults: results.map(([title, status]) => ({
      ancestorTitles: ["suite"], title, status, fullName: `suite ${title}`,
    })) }],
  };
}

test("release receipts compare each collected test and its expected disposition", () => {
  const valid = report([["intentional", "skipped"], ["runs", "passed"]]);
  expect(verifyFunctionalReceipt("/workspace", spec, collected, valid)).toEqual([
    { file: "fixture.test.ts", name: "suite > intentional", status: "skipped" },
    { file: "fixture.test.ts", name: "suite > runs", status: "passed" },
  ]);
  expect(() => verifyFunctionalReceipt("/workspace", spec, collected,
    report([["intentional", "passed"], ["runs", "skipped"]]))).toThrow();
  expect(() => verifyFunctionalReceipt("/workspace", spec, collected,
    report([["different", "skipped"], ["runs", "passed"]]))).toThrow();
  expect(() => verifyFunctionalReceipt("/workspace", { ...spec, files: ["missing.test.ts"] }, collected, valid)).toThrow();
});

test("an unfiltered suite accepts added cases but requires the declared behavior names", () => {
  const probeSpec = { files: [file.slice("/workspace/".length)], requiredNames: ["suite > runs"] };
  const valid = report([["intentional", "passed"], ["runs", "passed"]]);
  expect(verifyFunctionalReceipt("/workspace", probeSpec, collected, valid)).toHaveLength(2);
  expect(() => verifyFunctionalReceipt("/workspace", probeSpec,
    [{ file, name: "suite > intentional" }], report([["intentional", "passed"]]))).toThrow(/required release test/);
});
