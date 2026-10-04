import { describe, expect, test } from "vitest";

import * as testingPackage from "../src/index.js";
import {
  STAGE_4_EXPECTED_EVIDENCE_MANIFEST,
} from "../src/stage-4/identity-calendar-matrix.js";
import {
  STAGE_4_1_CLOSURE_TASK_IDS,
  STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE,
  STAGE_4_1_TASK_COMMITS,
  assertStage41ExpectedClosureEvidence,
} from "../src/stage-4-1/identity-calendar-closure-matrix.js";

type MutableClosureEvidence = {
  actualClientResultIds: string[];
  browserFlowResultIds: string[];
  clientProfileFixtureIds: string[];
  databaseTargets: string[];
  migrationIds: string[];
  operationBaselineCommit: string;
  operationIds: string[];
  productionChecks: Array<{ command: string; id: string }>;
  rows: Array<Record<string, unknown>>;
  schemaVersion: number;
  taskCommits: Array<{ subject: string; taskId: string }>;
  vitestCases: Array<{
    file: string;
    id: string;
    project: string;
    testName: string;
  }>;
};

function mutableClosureEvidence(): MutableClosureEvidence {
  return structuredClone(
    STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE,
  ) as unknown as MutableClosureEvidence;
}

describe("Stage 4.1 identity and calendar closure matrix", () => {
  test("encodes the exact five implementation task commit subjects", () => {
    expect(STAGE_4_1_CLOSURE_TASK_IDS).toEqual([
      "M4.1-T01",
      "M4.1-T02",
      "M4.1-T03",
      "M4.1-T04",
      "M4.1-T05",
    ]);
    expect(STAGE_4_1_TASK_COMMITS).toEqual([
      {
        subject: "feat(server): complete reference operation composition",
        taskId: "M4.1-T01",
      },
      {
        subject: "fix(auth): apply live oauth configuration",
        taskId: "M4.1-T02",
      },
      {
        subject: "test(auth): verify interaction browser flows",
        taskId: "M4.1-T03",
      },
      {
        subject: "test(caldav): verify client and database matrix",
        taskId: "M4.1-T04",
      },
      {
        subject: "test: stabilize stage 4 evidence",
        taskId: "M4.1-T05",
      },
    ]);
  });

  test("reuses every concrete Stage 4 evidence category without drift", () => {
    const closure = STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE;
    const stage4 = STAGE_4_EXPECTED_EVIDENCE_MANIFEST;

    expect(closure.actualClientResultIds).toBe(stage4.actualClientResultIds);
    expect(closure.browserFlowResultIds).toBe(stage4.browserFlowResultIds);
    expect(closure.clientProfileFixtureIds).toBe(stage4.clientProfileFixtureIds);
    expect(closure.databaseTargets).toBe(stage4.databaseTargets);
    expect(closure.migrationIds).toBe(stage4.migrationIds);
    expect(closure.operationBaselineCommit).toBe(stage4.operationBaselineCommit);
    expect(closure.operationIds).toBe(stage4.operationIds);
    expect(closure.productionChecks).toBe(stage4.productionChecks);
    expect(closure.rows).toBe(stage4.rows);
    expect(closure.vitestCases).toBe(stage4.vitestCases);
    expect(closure.taskCommits).toBe(STAGE_4_1_TASK_COMMITS);
    expect(Object.isFrozen(closure)).toBe(true);
    expect(assertStage41ExpectedClosureEvidence(closure)).toBe(closure);
    expect((testingPackage as Record<string, unknown>)[
      "STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE"
    ]).toBe(closure);
  });

  test("rejects missing, extra, duplicate, or changed task commitments", () => {
    const missing = mutableClosureEvidence();
    missing.taskCommits.pop();
    expect(() => assertStage41ExpectedClosureEvidence(missing))
      .toThrow("task commit coverage");

    const extra = mutableClosureEvidence();
    extra.taskCommits.push({
      subject: "feat(delivery): add webhook outbox",
      taskId: "M4.1-T06",
    });
    expect(() => assertStage41ExpectedClosureEvidence(extra))
      .toThrow("task commit coverage");

    const duplicate = mutableClosureEvidence();
    duplicate.taskCommits[1] = { ...duplicate.taskCommits[0]! };
    expect(() => assertStage41ExpectedClosureEvidence(duplicate))
      .toThrow("duplicate task commit");

    const changed = mutableClosureEvidence();
    changed.taskCommits[0]!.subject = "feat(server): almost complete composition";
    expect(() => assertStage41ExpectedClosureEvidence(changed))
      .toThrow("task commit subject");
  });

  test("rejects missing, extra, duplicated, or changed concrete evidence", () => {
    const missing = mutableClosureEvidence();
    missing.browserFlowResultIds.pop();
    expect(() => assertStage41ExpectedClosureEvidence(missing))
      .toThrow("browser flow result coverage");

    const extra = mutableClosureEvidence();
    extra.actualClientResultIds.push("actual-client:other:pass");
    expect(() => assertStage41ExpectedClosureEvidence(extra))
      .toThrow("actual-client result coverage");

    const duplicate = mutableClosureEvidence();
    duplicate.vitestCases[1]!.id = duplicate.vitestCases[0]!.id;
    expect(() => assertStage41ExpectedClosureEvidence(duplicate))
      .toThrow("duplicated evidence identifier");

    const changedTuple = mutableClosureEvidence();
    changedTuple.vitestCases[0]!.testName =
      "default credentials and sessions > renamed assertion";
    expect(() => assertStage41ExpectedClosureEvidence(changedTuple))
      .toThrow("test evidence identifier does not match its target");
  });

  test("rejects Stage 5 claims and fields outside the closure schema", () => {
    const stage5Operation = mutableClosureEvidence();
    stage5Operation.operationIds.push("notification.deliver");
    expect(() => assertStage41ExpectedClosureEvidence(stage5Operation))
      .toThrow("Stage 5 or unknown operation identifier");

    const migration18 = mutableClosureEvidence();
    migration18.migrationIds.push("0000000000018-delivery-outbox");
    expect(() => assertStage41ExpectedClosureEvidence(migration18))
      .toThrow("migration 18 or later");

    const stage5Field = mutableClosureEvidence() as MutableClosureEvidence & {
      stage5Delivery?: object;
    };
    stage5Field.stage5Delivery = {};
    expect(() => assertStage41ExpectedClosureEvidence(stage5Field))
      .toThrow("closure evidence fields");
  });
});
