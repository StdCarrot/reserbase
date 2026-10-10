import { describe, expect, test } from "vitest";

import * as testingPackage from "../src/index.js";
import {
  STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS,
  STAGE_4_2_CALDAV_CLIENT_RESULT_IDS,
} from "../src/stage-4-2/caldav-client-profiles.js";
import {
  STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE,
} from "../src/stage-4-1/identity-calendar-closure-matrix.js";
import {
  STAGE_4_2_EXPECTED_STAGE_5_READINESS,
  STAGE_4_2_PROCESS_TREE_CASES,
  STAGE_4_2_RACE_WORKER_CASES,
  STAGE_4_2_RELIABILITY_TASK_COMMITS,
  assertStage42ExpectedStage5Readiness,
} from "../src/stage-4-2/stage-5-readiness-matrix.js";

type MutableReadiness = {
  caldavClientProfileDigests: Record<string, string>;
  caldavClientProfileResultIds: string[];
  processTreeCases: Array<Record<string, unknown>>;
  raceWorkerCases: Array<Record<string, unknown>>;
  reliabilityTaskCommits: Array<Record<string, unknown>>;
  schemaVersion: number;
  stage41: unknown;
};

function mutableReadiness(): MutableReadiness {
  return structuredClone(
    STAGE_4_2_EXPECTED_STAGE_5_READINESS,
  ) as unknown as MutableReadiness;
}

describe("Stage 4.2 Stage 5 readiness matrix", () => {
  test("extends the immutable Stage 4.1 evidence with exact reliability tasks", () => {
    const readiness = STAGE_4_2_EXPECTED_STAGE_5_READINESS;

    expect(readiness.stage41).toBe(STAGE_4_1_EXPECTED_CLOSURE_EVIDENCE);
    expect(readiness.raceWorkerCases).toBe(STAGE_4_2_RACE_WORKER_CASES);
    expect(readiness.processTreeCases).toBe(STAGE_4_2_PROCESS_TREE_CASES);
    expect(readiness.reliabilityTaskCommits).toBe(
      STAGE_4_2_RELIABILITY_TASK_COMMITS,
    );
    expect(readiness.caldavClientProfileDigests).toBe(
      STAGE_4_2_CALDAV_CLIENT_PROFILE_DIGESTS,
    );
    expect(readiness.caldavClientProfileResultIds).toBe(
      STAGE_4_2_CALDAV_CLIENT_RESULT_IDS,
    );
    expect(readiness.schemaVersion).toBe(1);
    expect(Object.isFrozen(readiness)).toBe(true);
    expect(assertStage42ExpectedStage5Readiness(readiness)).toBe(readiness);
    expect((testingPackage as Record<string, unknown>)[
      "STAGE_4_2_EXPECTED_STAGE_5_READINESS"
    ]).toBe(readiness);

    expect(STAGE_4_2_RELIABILITY_TASK_COMMITS).toEqual([
      {
        commit: "fd1be952b62fb74e928fc0d561a17c5ba5842a5e",
        subject: "test(auth): stabilize protocol race workers",
        taskId: "M4.2-T01",
      },
      {
        commit: "a2c84bf9b951e404ecd2561f452b7056a4f187f3",
        subject: "test: close verification process trees",
        taskId: "M4.2-T02",
      },
    ]);
  });

  test("binds race diagnostics and atomicity to exact executable tuples", () => {
    expect(STAGE_4_2_RACE_WORKER_CASES.map(({ id }) => id)).toEqual([
      "reliability:M4.2-T01:race-early-exit",
      "reliability:M4.2-T01:race-bounded-diagnostics",
      "reliability:M4.2-T01:race-delayed-readiness",
      "reliability:M4.2-T01:race-readiness-timeout",
      "reliability:M4.2-T01:race-primary-failure-cleanup",
      "reliability:M4.2-T01:race-parent-cancellation",
      "reliability:M4.2-T01:wrong-key-atomicity",
      "reliability:M4.2-T01:non-atomic-detector",
    ]);
    expect(STAGE_4_2_RACE_WORKER_CASES).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "packages/auth/test/typeorm-oidc-adapter.test.ts",
          project: "unit",
          testName: "protocol race worker orchestration > reports exit before readiness with the worker exit code",
        }),
        expect.objectContaining({
          testName: "oidc-provider TypeORM adapter contract > keeps a wrong-key revokeByGrantId atomic with its guard check during first write",
        }),
        expect.objectContaining({
          testName: "oidc-provider TypeORM adapter contract > detects an intentionally non-atomic wrong-key mutation fixture",
        }),
      ]),
    );
  });

  test("binds every required process outcome to exact executable tuples", () => {
    expect(STAGE_4_2_PROCESS_TREE_CASES.map(({ id }) => id)).toEqual([
      "reliability:M4.2-T02:normal-close",
      "reliability:M4.2-T02:caller-failure",
      "reliability:M4.2-T02:readiness-timeout",
      "reliability:M4.2-T02:sigint",
      "reliability:M4.2-T02:sigterm",
      "reliability:M4.2-T02:command-timeout",
      "reliability:M4.2-T02:primary-failure-cleanup",
      "reliability:M4.2-T02:production-host-sigint",
      "reliability:M4.2-T02:production-host-sigterm",
      "reliability:M4.2-T02:production-host-timeout",
    ]);
    expect(STAGE_4_2_PROCESS_TREE_CASES).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          testName: "closes registered descendants after a successful direct command",
        }),
        expect.objectContaining({
          testName: "preserves SIGINT while closing nested registered groups",
        }),
        expect.objectContaining({
          testName: "preserves SIGTERM while closing nested registered groups",
        }),
        expect.objectContaining({
          testName: "closes a nested production host on verifier interruption 130",
        }),
        expect.objectContaining({
          testName: "closes a nested production host on verifier interruption 143",
        }),
        expect.objectContaining({
          testName: "closes a nested production host on verifier interruption 124",
        }),
      ]),
    );
  });

  test("rejects missing, renamed, duplicated, or changed reliability evidence", () => {
    const missing = mutableReadiness();
    missing.raceWorkerCases.pop();
    expect(() => assertStage42ExpectedStage5Readiness(missing))
      .toThrow(/race-worker evidence coverage/iu);

    const renamed = mutableReadiness();
    renamed.processTreeCases[0]!.testName = "renamed process test";
    expect(() => assertStage42ExpectedStage5Readiness(renamed))
      .toThrow(/process-tree evidence tuple changed/iu);

    const duplicated = mutableReadiness();
    duplicated.processTreeCases[1] = {
      ...duplicated.processTreeCases[0]!,
    };
    expect(() => assertStage42ExpectedStage5Readiness(duplicated))
      .toThrow(/duplicate reliability evidence/iu);

    const changedCommit = mutableReadiness();
    changedCommit.reliabilityTaskCommits[0]!.commit = "f".repeat(40);
    expect(() => assertStage42ExpectedStage5Readiness(changedCommit))
      .toThrow(/reliability task commit changed/iu);
  });

  test("rejects drift in Stage 4.1 evidence and Stage 5-shaped fields", () => {
    const changedStage41 = mutableReadiness();
    (changedStage41.stage41 as { operationIds: string[] }).operationIds.push(
      "notification.deliver",
    );
    expect(() => assertStage42ExpectedStage5Readiness(changedStage41))
      .toThrow(/Stage 5|operation/iu);

    const stage5 = mutableReadiness() as MutableReadiness & {
      stage5Delivery?: object;
    };
    stage5.stage5Delivery = {};
    expect(() => assertStage42ExpectedStage5Readiness(stage5))
      .toThrow(/fields are incomplete or unknown/iu);
  });

  test("rejects missing, reordered, or altered client-profile evidence", () => {
    const missing = mutableReadiness();
    missing.caldavClientProfileResultIds.pop();
    expect(() => assertStage42ExpectedStage5Readiness(missing))
      .toThrow(/CalDAV|profile|result/iu);

    const reordered = mutableReadiness();
    reordered.caldavClientProfileResultIds.reverse();
    expect(() => assertStage42ExpectedStage5Readiness(reordered))
      .toThrow(/CalDAV|profile|result/iu);

    const changedDigest = mutableReadiness();
    changedDigest.caldavClientProfileDigests.davx5 = "f".repeat(64);
    expect(() => assertStage42ExpectedStage5Readiness(changedDigest))
      .toThrow(/CalDAV|profile|digest/iu);
  });
});
