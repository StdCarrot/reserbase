import { expect, test } from "vitest";

import {
  assertReleaseScenarioExecutions,
  assertReleaseScenarioRegistry,
  createObservedReleaseEvidence,
  releaseScenarioKey,
  REQUIRED_RELEASE_SCENARIOS,
  RELEASE_SCENARIO_DEFERRALS,
  type ReleaseScenarioCase,
} from "../src/release/scenario-manifest.js";

test("requires the full catalog, retains cross-owner obligations, and defers the benchmark explicitly", () => {
  expect(new Set(REQUIRED_RELEASE_SCENARIOS.map(({ id }) => id)).size).toBe(59);
  expect(REQUIRED_RELEASE_SCENARIOS).toHaveLength(392);
  const surfaceCounts = { headless: 123, browser: 23, protocol: 15, contention: 231 };
  for (const [surface, count] of Object.entries(surfaceCounts)) {
    expect(REQUIRED_RELEASE_SCENARIOS.filter((row) => row.surface === surface)).toHaveLength(count);
  }
  expect(REQUIRED_RELEASE_SCENARIOS.filter(({ id }) => id === "CX-13").map(releaseScenarioKey))
    .toEqual([
      "auto-service/postgres/headless/CX-13",
      "auto-service/mysql/headless/CX-13",
      "auto-service/mysql-database/headless/CX-13",
      "auto-service/sqlite/headless/CX-13",
    ]);
  expect(RELEASE_SCENARIO_DEFERRALS.map(({ implementation, id }) => [implementation, id]))
    .toEqual([["meeting-room", "CX-12"], ["museum", "CX-12"]]);
  const clinicContention = REQUIRED_RELEASE_SCENARIOS.filter(({ implementation, target, id }) => (
    implementation === "clinic" && target === "sqlite" && id.startsWith("CC-")
  ));
  expect(clinicContention).toHaveLength(11);
  expect(clinicContention.map(({ id }) => id)).toContain("CC-02");
  const academyContention = REQUIRED_RELEASE_SCENARIOS.filter(({ implementation, target, id }) => (
    implementation === "academy" && target === "mysql" && id.startsWith("CC-")
  ));
  expect(academyContention).toHaveLength(11);
  expect(academyContention.map(({ id }) => id)).not.toContain("CC-02");
  expect(academyContention.map(({ id }) => id)).toContain("CC-11");
  expect(REQUIRED_RELEASE_SCENARIOS.filter(({ id }) => id === "CX-03")
    .map(({ implementation }) => implementation)).toEqual(
    ["meeting-room", "meeting-room", "meeting-room", "academy", "academy", "academy"],
  );
});

test("retains browser only on PostgreSQL and requires headless equivalents on the other targets", () => {
  expect(REQUIRED_RELEASE_SCENARIOS.filter(({ id }) => id === "SA-01").map(({ target, surface }) => (
    [target, surface]
  ))).toEqual([["postgres", "browser"], ["mysql", "headless"], ["sqlite", "headless"]]);
  expect(REQUIRED_RELEASE_SCENARIOS.filter(({ id }) => id === "SA-03")).toHaveLength(4);
  expect(REQUIRED_RELEASE_SCENARIOS.filter(({ id }) => id === "AC-05")).toHaveLength(6);
  expect(REQUIRED_RELEASE_SCENARIOS.every(({ surface, target }) => surface !== "browser" || target === "postgres")).toBe(true);
});

test("rejects registrations with missing, unsupported, duplicate, or non-callable cases", () => {
  const cases = Array.from(new Map(REQUIRED_RELEASE_SCENARIOS
    .filter(({ implementation }) => implementation === "clinic")
    .map(({ id, surface }) => [id + surface, { id, surface, run() {} }])).values());
  expect(assertReleaseScenarioRegistry("clinic", cases).size).toBe(cases.length);
  expect(() => assertReleaseScenarioRegistry("clinic", cases.slice(1))).toThrow(/missing/i);
  const selected = REQUIRED_RELEASE_SCENARIOS.filter(({ implementation, id }) => implementation === "clinic" && id === "CL-01");
  expect(assertReleaseScenarioRegistry("clinic", cases.slice(0, 1), selected).size).toBe(1);
  expect(() => assertReleaseScenarioRegistry("clinic", [...cases.slice(0, 1), { id: "fake", surface: "headless", run() {} }], selected)).toThrow(/unsupported/i);
  expect(() => assertReleaseScenarioRegistry("clinic", [...cases, cases[0]!])).toThrow(/duplicate/i);
  expect(() => assertReleaseScenarioRegistry("clinic", [...cases, { id: "CX-12", surface: "headless", run() {} }])).toThrow(/unsupported/i);
  expect(() => assertReleaseScenarioRegistry("clinic", [...cases.slice(1), { ...cases[0]!, run: null } as unknown as ReleaseScenarioCase])).toThrow(/function/i);
});

test("requires exact executed keys and refuses partial or fabricated acceptance", () => {
  const keys = REQUIRED_RELEASE_SCENARIOS.map(releaseScenarioKey);
  expect(new Set(keys).size).toBe(keys.length);
  expect(() => assertReleaseScenarioExecutions(REQUIRED_RELEASE_SCENARIOS, keys)).not.toThrow();
  expect(() => assertReleaseScenarioExecutions(REQUIRED_RELEASE_SCENARIOS, keys.slice(1))).toThrow(/missing/i);
  expect(() => assertReleaseScenarioExecutions(REQUIRED_RELEASE_SCENARIOS, [...keys, keys[0]!])).toThrow(/duplicate/i);
  expect(() => assertReleaseScenarioExecutions(REQUIRED_RELEASE_SCENARIOS, [...keys, "museum/postgres/contention/CX-12"])).toThrow(/unsupported/i);
});

test("requires both public and committed evidence and rejects credentials", () => {
  expect(createObservedReleaseEvidence({ publicState: { status: 201 }, persistedState: { count: 1 } }))
    .toEqual({ publicState: { status: 201 }, persistedState: { count: 1 }, locale: "en", timeZone: "UTC" });
  expect(() => createObservedReleaseEvidence({ publicState: {}, persistedState: undefined })).toThrow(/persisted/i);
  expect(() => createObservedReleaseEvidence({ publicState: { token: "private" }, persistedState: { count: 1 } })).toThrow(/credential/i);
});
