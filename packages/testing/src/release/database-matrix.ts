import assert from "node:assert/strict";

import {
  assertReleaseScenarioExecutions,
  REQUIRED_RELEASE_SCENARIOS,
  RELEASE_SCENARIO_DEFERRALS,
} from "./scenario-manifest.js";

export const RELEASE_DATABASE_TARGETS = [
  { key: "postgres-schema", dialect: "postgres", namespaceStrategy: "schema" },
  { key: "mysql-database", dialect: "mysql", namespaceStrategy: "database" },
  { key: "mysql-prefix", dialect: "mysql", namespaceStrategy: "prefix" },
  { key: "sqlite-prefix", dialect: "sqlite", namespaceStrategy: "prefix" },
] as const;

export type ReleaseDatabaseTarget = typeof RELEASE_DATABASE_TARGETS[number];

export const RELEASE_DATABASE_PHASES = ["migration", "functional", "contention", "runtime"] as const;

export type ReleaseDatabasePhase = typeof RELEASE_DATABASE_PHASES[number];

type ScopedPhase = Exclude<ReleaseDatabasePhase, "runtime">;

export type DatabaseMatrixEvidence = Readonly<{
  phase: ReleaseDatabasePhase;
  target?: ReleaseDatabaseTarget["key"];
  startedAt: string;
  completedAt?: string;
  state: "started" | "passed" | "failed";
  proof?: unknown;
}>;

export interface RunDatabaseMatrixOptions {
  readonly phases?: readonly ReleaseDatabasePhase[];
  readonly targets?: readonly ReleaseDatabaseTarget[];
  readonly migration: (target: ReleaseDatabaseTarget) => Promise<unknown>;
  readonly functional: (target: ReleaseDatabaseTarget) => Promise<unknown>;
  readonly contention: (target: ReleaseDatabaseTarget) => Promise<unknown>;
  readonly runtime: () => Promise<unknown>;
  readonly observe: (evidence: DatabaseMatrixEvidence) => Promise<void>;
}

export async function runDatabaseMatrix(options: RunDatabaseMatrixOptions) {
  const phases = options.phases ?? RELEASE_DATABASE_PHASES;
  const targets = options.targets ?? RELEASE_DATABASE_TARGETS;
  assert(phases.length > 0 && new Set(phases).size === phases.length);
  assert(targets.length > 0 && new Set(targets.map(({ key }) => key)).size === targets.length);
  const executed: string[] = [];

  async function run(
    phase: ReleaseDatabasePhase,
    target: ReleaseDatabaseTarget | undefined,
    verify: () => Promise<unknown>,
  ) {
    const startedAt = new Date().toISOString();
    const identity = { phase, target: target?.key, startedAt };
    await options.observe({ ...identity, state: "started" });
    try {
      const proof = await verify();
      assert(proof !== undefined, `Missing ${phase} evidence`);
      await options.observe({
        ...identity, state: "passed", completedAt: new Date().toISOString(), proof,
      });
      executed.push(target === undefined ? phase : `${phase}/${target.key}`);
    } catch (cause) {
      await options.observe({ ...identity, state: "failed", completedAt: new Date().toISOString() });
      throw new Error(`Database release verification failed in ${phase}${target ? `/${target.key}` : ""}`, { cause });
    }
  }

  for (const phase of phases) {
    if (phase === "runtime") {
      await run(phase, undefined, options.runtime);
    } else {
      const verify: RunDatabaseMatrixOptions[ScopedPhase] = options[phase];
      for (const target of targets) await run(phase, target, () => verify(target));
    }
  }
  return Object.freeze(executed);
}

type HistoricalRecord = Record<string, unknown>;

function parseHistoricalRecord(line: string): HistoricalRecord {
  const record: unknown = JSON.parse(line);
  assert(record !== null && typeof record === "object" && !Array.isArray(record), "Invalid representative receipt record");
  return record as HistoricalRecord;
}

function keys(records: readonly HistoricalRecord[]): string[] {
  return records.map(({ key }) => {
    assert(typeof key === "string");
    return key;
  });
}

export function validateHistoricalRepresentativeReceipt(contents: string) {
  const records = contents.trim().split("\n").map(parseHistoricalRecord);
  const manifest = records[0];
  const complete = records.at(-1);
  assert(manifest?.type === "manifest" && manifest.scope === "full", "A full representative manifest is required");
  assert(complete?.type === "complete" && complete.fullMatrix === true, "Representative receipt is incomplete");
  const commit = manifest.commit;
  const digest = manifest.digest;
  assert(typeof commit === "string" && /^[0-9a-f]{40}$/u.test(commit), "Invalid representative base commit");
  assert(typeof digest === "string" && /^[0-9a-f]{64}$/u.test(digest), "Invalid representative source digest");
  assert(complete.commit === commit && complete.digest === digest, "Representative source changed");
  assert(Array.isArray(manifest.expected) && manifest.expected.every((key) => typeof key === "string"));
  assertReleaseScenarioExecutions(REQUIRED_RELEASE_SCENARIOS, manifest.expected);
  assert.deepEqual(manifest.deferred, RELEASE_SCENARIO_DEFERRALS, "Unexpected representative deferrals");
  assert(!records.some(({ type }) => ["failed", "lane-incomplete"].includes(String(type))), "Representative receipt contains failures");
  const passed = records.filter(({ type }) => type === "passed");
  assertReleaseScenarioExecutions(REQUIRED_RELEASE_SCENARIOS, keys(passed));
  assert.deepEqual(keys(records.filter(({ type }) => type === "started")), manifest.expected);
  assert.deepEqual(keys(passed), manifest.expected);
  assert.equal(complete.executed, passed.length);
  for (const record of passed) {
    const [, target, surface, scenario] = String(record.key).split("/");
    const processCount = surface === "contention" && target !== "sqlite" ? 2 : 1;
    const restartCount = scenario === "CX-06" ? 2 : Number(scenario === "CC-07" || scenario === "CC-08");
    assert.equal(record.processCount, processCount, `Unexpected representative process count for ${record.key}`);
    assert(Array.isArray(record.processes) && record.processes.length === processCount + restartCount
      && new Set(record.processes).size === record.processes.length
      && record.processes.every((pid) => Number.isSafeInteger(pid) && pid > 1),
    `Missing representative process identities for ${record.key}`);
    assert(Array.isArray(record.origins) && record.origins.length === processCount
      && new Set(record.origins).size === processCount
      && record.origins.every((origin) => typeof origin === "string" && /^http:\/\/127\.0\.0\.1:\d{1,5}$/u.test(origin)),
    `Missing representative process origins for ${record.key}`);
    const namespace = target === "postgres" ? "schema" : target === "mysql-database" ? "database" : "prefix";
    assert.equal(record.namespaceStrategy, namespace, `Unexpected representative namespace for ${record.key}`);
    assert(record.evidence !== null && typeof record.evidence === "object"
      && "publicState" in record.evidence && "persistedState" in record.evidence,
    `Missing representative evidence for ${record.key}`);
  }
  return { commit, digest, executed: passed.length };
}
