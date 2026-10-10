import {
  STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE,
  assertStage41ExpectedClosureEvidence,
  type Stage41ExpectedClosureEvidence,
} from "../stage-4-1/identity-calendar-closure-matrix.js";
import {
  STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS,
  STAGE_4_2_CALDAV_CLIENT_RESULT_IDS,
} from "./caldav-client-profiles.js";

export type Stage42ReliabilityTaskId = "M4.2-T01" | "M4.2-T02";

export interface Stage42ReliabilityTaskCommit {
  readonly commit: string;
  readonly subject: string;
  readonly taskId: Stage42ReliabilityTaskId;
}

export const STAGE_4_2_RELIABILITY_TASK_COMMITS = Object.freeze([
  Object.freeze({
    commit: "fd1be952b62fb74e928fc0d561a17c5ba5842a5e",
    subject: "test(auth): stabilize protocol race workers",
    taskId: "M4.2-T01",
  }),
  Object.freeze({
    commit: "a2c84bf9b951e404ecd2561f452b7056a4f187f3",
    subject: "test: close verification process trees",
    taskId: "M4.2-T02",
  }),
] as const satisfies readonly Stage42ReliabilityTaskCommit[]);

export interface Stage42ReliabilityCase {
  readonly file: string;
  readonly id: string;
  readonly project: "unit";
  readonly taskId: Stage42ReliabilityTaskId;
  readonly testName: string;
}

function reliabilityCase(
  id: string,
  taskId: Stage42ReliabilityTaskId,
  file: string,
  testName: string,
): Stage42ReliabilityCase {
  return Object.freeze({ file, id, project: "unit" as const, taskId, testName });
}

const adapterFile = "packages/auth/test/typeorm-oidc-adapter.test.ts";

export const STAGE_4_2_RACE_WORKER_CASES = Object.freeze([
  reliabilityCase(
    "reliability:M4.2-T01:race-early-exit",
    "M4.2-T01",
    adapterFile,
    "protocol race worker orchestration > reports exit before readiness with the worker exit code",
  ),
  reliabilityCase(
    "reliability:M4.2-T01:race-bounded-diagnostics",
    "M4.2-T01",
    adapterFile,
    "protocol race worker orchestration > retains bounded output when a worker exits before readiness",
  ),
  reliabilityCase(
    "reliability:M4.2-T01:race-delayed-readiness",
    "M4.2-T01",
    adapterFile,
    "protocol race worker orchestration > accepts readiness after the former five-second boundary",
  ),
  reliabilityCase(
    "reliability:M4.2-T01:race-readiness-timeout",
    "M4.2-T01",
    adapterFile,
    "protocol race worker orchestration > terminates a worker at its named readiness deadline",
  ),
  reliabilityCase(
    "reliability:M4.2-T01:race-primary-failure-cleanup",
    "M4.2-T01",
    adapterFile,
    "protocol race worker orchestration > cleans a blocked worker without replacing an assertion failure",
  ),
  reliabilityCase(
    "reliability:M4.2-T01:race-parent-cancellation",
    "M4.2-T01",
    adapterFile,
    "protocol race worker orchestration > terminates readiness when the parent cancels",
  ),
  reliabilityCase(
    "reliability:M4.2-T01:wrong-key-atomicity",
    "M4.2-T01",
    adapterFile,
    "oidc-provider TypeORM adapter contract > keeps a wrong-key revokeByGrantId atomic with its guard check during first write",
  ),
  reliabilityCase(
    "reliability:M4.2-T01:non-atomic-detector",
    "M4.2-T01",
    adapterFile,
    "oidc-provider TypeORM adapter contract > detects an intentionally non-atomic wrong-key mutation fixture",
  ),
] satisfies readonly Stage42ReliabilityCase[]);

export const STAGE_4_2_PROCESS_TREE_CASES = Object.freeze([
  reliabilityCase(
    "reliability:M4.2-T02:normal-close",
    "M4.2-T02",
    "tests/verification-process.test.ts",
    "closes registered descendants after a successful direct command",
  ),
  reliabilityCase(
    "reliability:M4.2-T02:caller-failure",
    "M4.2-T02",
    "packages/testing/test/production-browser-host.test.ts",
    "production host harness > tears down the server and temporary directory when the caller fails",
  ),
  reliabilityCase(
    "reliability:M4.2-T02:readiness-timeout",
    "M4.2-T02",
    "packages/testing/test/production-browser-host.test.ts",
    "production host harness > closes a nested detached listener when readiness times out",
  ),
  reliabilityCase(
    "reliability:M4.2-T02:sigint",
    "M4.2-T02",
    "tests/verification-process.test.ts",
    "preserves SIGINT while closing nested registered groups",
  ),
  reliabilityCase(
    "reliability:M4.2-T02:sigterm",
    "M4.2-T02",
    "tests/verification-process.test.ts",
    "preserves SIGTERM while closing nested registered groups",
  ),
  reliabilityCase(
    "reliability:M4.2-T02:command-timeout",
    "M4.2-T02",
    "tests/verification-process.test.ts",
    "preserves command timeout metadata while closing nested registered groups",
  ),
  reliabilityCase(
    "reliability:M4.2-T02:primary-failure-cleanup",
    "M4.2-T02",
    "packages/testing/test/owned-process.test.ts",
    "owned process lifecycle > preserves a primary failure and attaches retained cleanup diagnostics",
  ),
  reliabilityCase(
    "reliability:M4.2-T02:production-host-sigint",
    "M4.2-T02",
    "tests/verification-process.test.ts",
    "closes a nested production host on verifier interruption 130",
  ),
  reliabilityCase(
    "reliability:M4.2-T02:production-host-sigterm",
    "M4.2-T02",
    "tests/verification-process.test.ts",
    "closes a nested production host on verifier interruption 143",
  ),
  reliabilityCase(
    "reliability:M4.2-T02:production-host-timeout",
    "M4.2-T02",
    "tests/verification-process.test.ts",
    "closes a nested production host on verifier interruption 124",
  ),
] satisfies readonly Stage42ReliabilityCase[]);

export interface Stage42ExpectedStage5Readiness {
  readonly caldavClientProfileDigests:
    typeof STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS;
  readonly caldavClientProfileResultIds:
    typeof STAGE_4_2_CALDAV_CLIENT_RESULT_IDS;
  readonly processTreeCases: readonly Stage42ReliabilityCase[];
  readonly raceWorkerCases: readonly Stage42ReliabilityCase[];
  readonly reliabilityTaskCommits: readonly Stage42ReliabilityTaskCommit[];
  readonly schemaVersion: 1;
  readonly stage41: Stage41ExpectedClosureEvidence;
}

export const STAGE_4_2_EXPECTED_STAGE_5_READINESS = Object.freeze({
  caldavClientProfileDigests: STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS,
  caldavClientProfileResultIds: STAGE_4_2_CALDAV_CLIENT_RESULT_IDS,
  processTreeCases: STAGE_4_2_PROCESS_TREE_CASES,
  raceWorkerCases: STAGE_4_2_RACE_WORKER_CASES,
  reliabilityTaskCommits: STAGE_4_2_RELIABILITY_TASK_COMMITS,
  schemaVersion: 1 as const,
  stage41: STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE,
}) satisfies Stage42ExpectedStage5Readiness;

function invalid(detail: string): never {
  throw new Error(`Stage 4.2 expected Stage 5 readiness is invalid: ${detail}`);
}

function exactObjectKeys(
  value: object,
  expectedKeys: readonly string[],
  detail: string,
) {
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  if (
    actual.length !== expected.length
    || actual.some((key, index) => key !== expected[index])
  ) invalid(detail);
}

function assertCaseArray(
  input: unknown,
  expected: readonly Stage42ReliabilityCase[],
  label: string,
) {
  if (!Array.isArray(input) || input.length !== expected.length) {
    return invalid(`${label} evidence coverage is incomplete or unknown`);
  }
  const cases = input as readonly Stage42ReliabilityCase[];
  if (new Set(cases.map((entry) => entry?.id)).size !== cases.length) {
    return invalid("duplicate reliability evidence identifier is present");
  }
  for (let index = 0; index < cases.length; index += 1) {
    const actual = cases[index];
    const target = expected[index];
    if (
      typeof actual !== "object"
      || actual === null
      || Array.isArray(actual)
      || target === undefined
    ) return invalid(`${label} evidence entry is invalid`);
    exactObjectKeys(
      actual,
      ["file", "id", "project", "taskId", "testName"],
      `${label} evidence fields are incomplete or unknown`,
    );
    if (JSON.stringify(actual) !== JSON.stringify(target)) {
      return invalid(`${label} evidence tuple changed`);
    }
  }
  return cases;
}

export function assertStage42ExpectedStage5Readiness(
  input: unknown,
): Stage42ExpectedStage5Readiness {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalid("readiness evidence must be a data object");
  }
  exactObjectKeys(input, [
    "caldavClientProfileDigests",
    "caldavClientProfileResultIds",
    "processTreeCases",
    "raceWorkerCases",
    "reliabilityTaskCommits",
    "schemaVersion",
    "stage41",
  ], "readiness evidence fields are incomplete or unknown");
  const candidate = input as Partial<Stage42ExpectedStage5Readiness>;
  if (candidate.schemaVersion !== 1) return invalid("schema version is unknown");

  if (
    JSON.stringify(candidate.caldavClientProfileDigests)
      !== JSON.stringify(STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS)
  ) return invalid("CalDAV client-profile digests changed");
  if (
    JSON.stringify(candidate.caldavClientProfileResultIds)
      !== JSON.stringify(STAGE_4_2_CALDAV_CLIENT_RESULT_IDS)
  ) return invalid("CalDAV client-profile result identifiers changed");

  assertStage41ExpectedClosureEvidence(candidate.stage41);
  const raceWorkerCases = assertCaseArray(
    candidate.raceWorkerCases,
    STAGE_4_2_RACE_WORKER_CASES,
    "race-worker",
  );
  const processTreeCases = assertCaseArray(
    candidate.processTreeCases,
    STAGE_4_2_PROCESS_TREE_CASES,
    "process-tree",
  );
  const ids = [...raceWorkerCases, ...processTreeCases].map(({ id }) => id);
  if (new Set(ids).size !== ids.length) {
    return invalid("duplicate reliability evidence identifier is present");
  }

  if (
    !Array.isArray(candidate.reliabilityTaskCommits)
    || candidate.reliabilityTaskCommits.length
      !== STAGE_4_2_RELIABILITY_TASK_COMMITS.length
  ) return invalid("reliability task commit coverage is incomplete");
  for (let index = 0; index < candidate.reliabilityTaskCommits.length; index += 1) {
    const actual = candidate.reliabilityTaskCommits[index];
    const expected = STAGE_4_2_RELIABILITY_TASK_COMMITS[index];
    if (
      typeof actual !== "object"
      || actual === null
      || Array.isArray(actual)
      || expected === undefined
    ) return invalid("reliability task commit is invalid");
    exactObjectKeys(
      actual,
      ["commit", "subject", "taskId"],
      "reliability task commit fields are incomplete or unknown",
    );
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      return invalid("reliability task commit changed");
    }
  }
  return input as Stage42ExpectedStage5Readiness;
}

assertStage42ExpectedStage5Readiness(STAGE_4_2_EXPECTED_STAGE_5_READINESS);
