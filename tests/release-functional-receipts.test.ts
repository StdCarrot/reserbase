import { expect, test } from "vitest";

import { databaseFunctionalCommands, verifyFunctionalReceipt } from "../scripts/run-stage-6-database-functional.mjs";

const file = "/workspace/fixture.test.ts";
const collected = ["suite > runs", "suite > intentional"].map((name) => ({ file, name }));
const spec = { files: ["fixture.test.ts"], pattern: " runs$", selectedCount: 1 };
function report(results: [string, string][], testFile = file, ancestorTitles = ["suite"]) {
  const passed = results.filter(([, status]) => status === "passed").length;
  return {
    success: true,
    numFailedTests: 0,
    numFailedTestSuites: 0,
    numTodoTests: 0,
    numPassedTests: passed,
    numPendingTests: results.length - passed,
    numTotalTests: results.length,
    testResults: [{ name: testFile, assertionResults: results.map(([title, status]) => ({
      ancestorTitles, title, status, fullName: [...ancestorTitles, title].join(" "),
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

test("the PostgreSQL payment expiry receipt requires both exact lock-wait test names", () => {
  const paymentSpec = databaseFunctionalCommands({
    key: "postgres-schema", dialect: "postgres", namespaceStrategy: "schema",
  }).find(({ id }) => id === "payment-capture-expiry");
  expect(paymentSpec).toBeDefined();
  const paymentFile = "/workspace/packages/server/test/payment-capture-postgres.integration.test.ts";
  const suffix = "a hold that expires while inventory is locked";
  const descriptions = ["retains a capture without advancing", "rejects a fresh payment intent on"];
  const exactTitles = descriptions.map((description) => `${description} ${suffix}`);
  const verify = (titles: string[]) => verifyFunctionalReceipt("/workspace", paymentSpec,
    titles.map((name) => ({ file: paymentFile, name })),
    report(titles.map((title) => [title, "passed"]), paymentFile, []));

  expect(verify(exactTitles)).toHaveLength(2);
  descriptions.forEach((description, index) => {
    const quotedTitles = exactTitles.map((title, titleIndex) =>
      titleIndex === index ? `'${description}' ${suffix}` : title);
    expect(() => verify(quotedTitles)).toThrow(/required release test/);
  });
});
