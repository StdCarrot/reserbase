import type { OutboxClaimedRecord } from "@reserbase/core";

export interface JobExecutionContext {
  readonly deadlineAt: string;
  readonly signal: AbortSignal;
}

export interface RegisteredJob {
  readonly jobId: string;
  run(event: OutboxClaimedRecord, context: JobExecutionContext): Promise<void>;
}

export interface JobRegistry {
  resolve(jobId: string): RegisteredJob | null;
  list(): readonly RegisteredJob[];
}

function jobId(value: unknown) {
  if (typeof value !== "string" || value.trim().length === 0 || Array.from(value).length > 128) {
    throw new TypeError("Registered job identifier is invalid.");
  }
  return value;
}

export function createJobRegistry(jobs: readonly RegisteredJob[]): JobRegistry {
  if (!Array.isArray(jobs)) throw new TypeError("Registered jobs must be an array.");
  const byId = new Map<string, RegisteredJob>();
  for (const supplied of jobs) {
    if (typeof supplied !== "object" || supplied === null || typeof supplied.run !== "function") {
      throw new TypeError("Registered job is invalid.");
    }
    const identifier = jobId(supplied.jobId);
    if (byId.has(identifier)) throw new TypeError(`Job ${identifier} is registered more than once.`);
    byId.set(identifier, Object.freeze({ jobId: identifier, run: supplied.run }));
  }
  const snapshot = Object.freeze([...byId.values()]);
  return Object.freeze({
    resolve(identifier: string) { return byId.get(jobId(identifier)) ?? null; },
    list() { return snapshot; },
  });
}
