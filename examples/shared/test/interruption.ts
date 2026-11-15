import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

type Boundary = "BEFORE_COMMIT" | "AFTER_COMMIT";
type Checkpoint = Readonly<{ phase: Boundary; keyDigest: string; pid: number }>;
type ReservationReply = Readonly<{ status: number; body: unknown }>;

interface InterruptionOptions<State> {
  readonly phase: Boundary;
  readonly directory: string;
  readonly idempotencyKey: string;
  readonly request: () => Promise<ReservationReply>;
  readonly snapshot: () => Promise<State>;
  readonly assertCommitted: (before: State, after: State, response: ReservationReply) => void;
  readonly processId: () => number;
  readonly interruptHost: () => Promise<void>;
  readonly replaceHost: () => Promise<void>;
}

type Completion =
  | Readonly<{ kind: "response"; response: ReservationReply }>
  | Readonly<{ kind: "disconnected"; error: unknown }>;

async function waitForCheckpoint(
  reached: string,
  phase: Boundary,
  keyDigest: string,
  completed: () => Completion | undefined,
): Promise<Checkpoint> {
  const timeout = AbortSignal.timeout(15_000);
  while (true) {
    if (completed() !== undefined) {
      throw new Error("Booking HTTP request ended before the commit checkpoint");
    }
    try {
      const checkpoint = JSON.parse(await readFile(reached, "utf8")) as Checkpoint;
      assert.equal(checkpoint.phase, phase);
      assert.equal(checkpoint.keyDigest, keyDigest);
      assert(Number.isSafeInteger(checkpoint.pid) && checkpoint.pid > 1);
      return checkpoint;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await delay(25, undefined, { signal: timeout });
  }
}

export async function runBookingInterruption<State>(
  options: InterruptionOptions<State>,
) {
  const { directory, phase, idempotencyKey } = options;
  const arm = join(directory, "commit-arm.json");
  const pendingArm = join(directory, "commit-arm.tmp");
  const reached = join(directory, "commit-reached.json");
  const keyDigest = createHash("sha256").update(idempotencyKey, "utf8").digest("hex");
  const before = await options.snapshot();
  await writeFile(pendingArm, JSON.stringify({ phase, keyDigest }), { flag: "wx" });
  await rename(pendingArm, arm);
  const exchange: { completion?: Completion } = {};
  const request = options.request().then(
    (response) => { exchange.completion = { kind: "response", response }; },
    (error: unknown) => { exchange.completion = { kind: "disconnected", error }; },
  );
  let interrupted = false;
  try {
    const checkpoint = await waitForCheckpoint(reached, phase, keyDigest, () => exchange.completion);
    assert.equal(checkpoint.pid, options.processId(), "checkpoint did not come from the owned host process");
    await options.interruptHost();
    interrupted = true;
    await request;
    assert.equal(exchange.completion?.kind, "disconnected", "the interrupted host sent an HTTP response");
    const atRestart = await options.snapshot();
    if (phase === "BEFORE_COMMIT") {
      assert.deepEqual(atRestart, before, "pre-commit termination left a persisted fragment");
    }
    await options.replaceHost();
    const replacementProcessId = options.processId();
    assert.notEqual(replacementProcessId, checkpoint.pid, "the replaced host must have a new process");
    const response = await options.request();
    const after = await options.snapshot();
    options.assertCommitted(before, after, response);
    if (phase === "AFTER_COMMIT") {
      assert.deepEqual(after, atRestart, "idempotent replay after commit changed inventory or records");
    }
    return Object.freeze({ phase, keyDigest, workerProcessId: checkpoint.pid, replacementProcessId, response, before, atRestart, after });
  } finally {
    if (!interrupted && exchange.completion === undefined) await options.interruptHost();
    await rm(arm, { force: true });
    await rm(pendingArm, { force: true });
    await rm(reached, { force: true });
    await rm(join(directory, "commit-reached.tmp"), { force: true });
  }
}
