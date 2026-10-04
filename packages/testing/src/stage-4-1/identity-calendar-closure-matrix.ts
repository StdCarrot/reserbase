import {
  STAGE_4_EXPECTED_EVIDENCE_MANIFEST,
  assertStage4ExpectedEvidenceManifest,
  type Stage4ExpectedEvidenceManifest,
} from "../stage-4/identity-calendar-matrix.js";

export const STAGE_4_1_CLOSURE_TASK_IDS = Object.freeze([
  "M4.1-T01",
  "M4.1-T02",
  "M4.1-T03",
  "M4.1-T04",
  "M4.1-T05",
] as const);

export type Stage41ClosureTaskId =
  typeof STAGE_4_1_CLOSURE_TASK_IDS[number];

export interface Stage41TaskCommitExpectation {
  readonly subject: string;
  readonly taskId: Stage41ClosureTaskId;
}

export const STAGE_4_1_TASK_COMMITS = Object.freeze([
  Object.freeze({
    subject: "feat(server): complete reference operation composition",
    taskId: "M4.1-T01",
  }),
  Object.freeze({
    subject: "fix(auth): apply live oauth configuration",
    taskId: "M4.1-T02",
  }),
  Object.freeze({
    subject: "test(auth): verify interaction browser flows",
    taskId: "M4.1-T03",
  }),
  Object.freeze({
    subject: "test(caldav): verify client and database matrix",
    taskId: "M4.1-T04",
  }),
  Object.freeze({
    subject: "test: stabilize stage 4 evidence",
    taskId: "M4.1-T05",
  }),
] as const satisfies readonly Stage41TaskCommitExpectation[]);

export interface Stage41ExpectedClosureEvidence
  extends Stage4ExpectedEvidenceManifest {
  readonly taskCommits: readonly Stage41TaskCommitExpectation[];
}

export const STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE = Object.freeze({
  actualClientResultIds:
    STAGE_4_EXPECTED_EVIDENCE_MANIFEST.actualClientResultIds,
  browserFlowResultIds:
    STAGE_4_EXPECTED_EVIDENCE_MANIFEST.browserFlowResultIds,
  clientProfileFixtureIds:
    STAGE_4_EXPECTED_EVIDENCE_MANIFEST.clientProfileFixtureIds,
  databaseTargets: STAGE_4_EXPECTED_EVIDENCE_MANIFEST.databaseTargets,
  migrationIds: STAGE_4_EXPECTED_EVIDENCE_MANIFEST.migrationIds,
  operationBaselineCommit:
    STAGE_4_EXPECTED_EVIDENCE_MANIFEST.operationBaselineCommit,
  operationIds: STAGE_4_EXPECTED_EVIDENCE_MANIFEST.operationIds,
  productionChecks: STAGE_4_EXPECTED_EVIDENCE_MANIFEST.productionChecks,
  rows: STAGE_4_EXPECTED_EVIDENCE_MANIFEST.rows,
  schemaVersion: 1 as const,
  taskCommits: STAGE_4_1_TASK_COMMITS,
  vitestCases: STAGE_4_EXPECTED_EVIDENCE_MANIFEST.vitestCases,
}) satisfies Stage41ExpectedClosureEvidence;

function invalid(detail: string): never {
  throw new Error(`Stage 4.1 expected closure evidence is invalid: ${detail}`);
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

export function assertStage41ExpectedClosureEvidence(
  input: unknown,
): Stage41ExpectedClosureEvidence {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalid("closure evidence must be a data object");
  }
  exactObjectKeys(input, [
    "actualClientResultIds",
    "browserFlowResultIds",
    "clientProfileFixtureIds",
    "databaseTargets",
    "migrationIds",
    "operationBaselineCommit",
    "operationIds",
    "productionChecks",
    "rows",
    "schemaVersion",
    "taskCommits",
    "vitestCases",
  ], "closure evidence fields are incomplete or unknown");

  const candidate = input as Partial<Stage41ExpectedClosureEvidence>;
  if (!Array.isArray(candidate.taskCommits)) {
    return invalid("task commit coverage is incomplete");
  }
  const taskCommits = candidate.taskCommits as readonly unknown[];
  for (const taskCommit of taskCommits) {
    if (
      typeof taskCommit !== "object"
      || taskCommit === null
      || Array.isArray(taskCommit)
    ) return invalid("task commit must be a data object");
    exactObjectKeys(
      taskCommit,
      ["subject", "taskId"],
      "task commit fields are incomplete or unknown",
    );
  }
  if (taskCommits.length !== STAGE_4_1_TASK_COMMITS.length) {
    return invalid("task commit coverage is incomplete or unknown");
  }
  const typedTaskCommits = taskCommits as readonly Stage41TaskCommitExpectation[];
  if (
    new Set(typedTaskCommits.map(({ taskId }) => taskId)).size
      !== typedTaskCommits.length
    || new Set(typedTaskCommits.map(({ subject }) => subject)).size
      !== typedTaskCommits.length
  ) return invalid("duplicate task commit is present");
  for (let index = 0; index < typedTaskCommits.length; index += 1) {
    const actual = typedTaskCommits[index]!;
    const expected = STAGE_4_1_TASK_COMMITS[index]!;
    if (actual.taskId !== expected.taskId) {
      return invalid("task commit coverage is incomplete or unknown");
    }
    if (actual.subject !== expected.subject) {
      return invalid(`task commit subject changed for ${actual.taskId}`);
    }
  }

  assertStage4ExpectedEvidenceManifest({
    actualClientResultIds: candidate.actualClientResultIds,
    browserFlowResultIds: candidate.browserFlowResultIds,
    clientProfileFixtureIds: candidate.clientProfileFixtureIds,
    databaseTargets: candidate.databaseTargets,
    migrationIds: candidate.migrationIds,
    operationBaselineCommit: candidate.operationBaselineCommit,
    operationIds: candidate.operationIds,
    productionChecks: candidate.productionChecks,
    rows: candidate.rows,
    schemaVersion: candidate.schemaVersion,
    vitestCases: candidate.vitestCases,
  });

  return input as Stage41ExpectedClosureEvidence;
}

assertStage41ExpectedClosureEvidence(STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE);
