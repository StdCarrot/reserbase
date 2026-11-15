import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ContentionControls } from "../../../packages/testing/src/release/contention.js";
import type { ReleaseScenarioContext } from "../../../packages/testing/src/release/scenario-manifest.js";

function digest(key: string) {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeJson(path: string, value: unknown) {
  const pending = `${path}.${randomUUID()}.tmp`;
  await writeFile(pending, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  await rename(pending, path);
}

interface JournalRecord {
  readonly keyDigest: string;
  readonly attempt?: number;
  readonly transient?: boolean;
  readonly acquisitions?: readonly string[];
}

export function contentionControls(context: ReleaseScenarioContext) {
  const armed = new Map<number, string>();
  function directory(index: number) {
    const path = context.interruptionDirectories[index];
    assert(path !== undefined, "The contention origin has no owned control directory");
    return path;
  }
  async function journal(index: number) {
    const value = await readOptional(join(directory(index), "contention-journal.jsonl"));
    return value === undefined ? [] : value.trim().split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as JournalRecord);
  }
  async function arm(input: Parameters<ContentionControls["arm"]>[0]) {
    assert.equal(input.phase, "BEFORE_COMMIT");
    const keyDigest = digest(input.idempotencyKey);
    armed.set(input.originIndex, keyDigest);
    await writeJson(join(directory(input.originIndex), "contention-control.json"), [{
      kind: "COMMIT",
      keyDigest,
      behavior: input.behavior,
      failures: input.failures,
    }]);
  }
  return {
    arm,
    async waitForCheckpoint(originIndex) {
      const keyDigest = armed.get(originIndex);
      const path = join(directory(originIndex), "contention-checkpoint.json");
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const value = await readOptional(path);
        if (value !== undefined) {
          const checkpoint = JSON.parse(value);
          if (checkpoint.keyDigest === keyDigest) {
            assert.equal(checkpoint.pid, context.originProcessId(originIndex), "Checkpoint came from a different application process");
            return;
          }
        }
        await delay(15);
      }
      throw new Error("Public booking did not reach its contention checkpoint");
    },
    async release(originIndex) {
      const keyDigest = armed.get(originIndex);
      assert(keyDigest, "There is no armed contention request");
      await writeJson(join(directory(originIndex), "contention-resume.json"), { keyDigest });
    },
    async attempts(originIndex) {
      const keyDigest = armed.get(originIndex);
      return (await journal(originIndex)).flatMap((record) => (
        record.keyDigest === keyDigest
        && record.attempt !== undefined
        && record.transient !== undefined
          ? [{ attempt: record.attempt, transient: record.transient }]
          : []
      ));
    },
    async armCanonicalGuards(idempotencyKeys: readonly string[]) {
      await Promise.all(context.origins.map((_, index) => writeJson(
        join(directory(index), "contention-control.json"),
        idempotencyKeys.filter((__, commandIndex) => (
          commandIndex % context.origins.length === index
        )).map((key) => ({ kind: "GUARDS", keyDigest: digest(key) })),
      )));
    },
    async guardAcquisitions(idempotencyKeys: readonly string[]) {
      const byOrigin = await Promise.all(context.origins.map((_, index) => journal(index)));
      return idempotencyKeys.map((key, index) => byOrigin[index % context.origins.length]!
        .find((record) => record.keyDigest === digest(key))?.acquisitions ?? []);
    },
    async runExpiredHoldCleanup() {
      const id = randomUUID();
      await writeJson(join(directory(0), "contention-maintenance-command.json"), { id });
      const path = join(directory(0), "contention-maintenance-result.json");
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        const value = await readOptional(path);
        if (value !== undefined) {
          const receipt = JSON.parse(value);
          if (receipt.id === id) {
            assert.equal(receipt.pid, context.originProcessId(0), "Cleanup ran outside the owned public host");
            assert(receipt.result?.kind === "MAINTENANCE"
              && receipt.result.jobId === "maintenance.expired-hold-cleanup"
              && Number.isSafeInteger(receipt.result.affected)
              && typeof receipt.result.hasMore === "boolean", "Expired-hold maintenance failed");
            return { affected: Number(receipt.result.affected), hasMore: Boolean(receipt.result.hasMore) };
          }
        }
        await delay(20);
      }
      throw new Error("The public host did not finish expired-hold maintenance");
    },
  } satisfies ContentionControls & {
    armCanonicalGuards(idempotencyKeys: readonly string[]): Promise<void>;
    guardAcquisitions(idempotencyKeys: readonly string[]): Promise<readonly (readonly string[])[]>;
    runExpiredHoldCleanup(): Promise<Readonly<{ affected: number; hasMore: boolean }>>;
  };
}
