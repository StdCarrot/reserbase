import { JobTransientError } from "./job-errors.js";

export const MAX_JOB_DEADLINE_MILLISECONDS = 60_000;
export const absoluteJobDeadline = Symbol("reserbase.absoluteJobDeadline");

function deadlineMilliseconds(value: unknown) {
  if (
    !Number.isSafeInteger(value)
    || (value as number) < 1
    || (value as number) > MAX_JOB_DEADLINE_MILLISECONDS
  ) {
    throw new TypeError(
      `Job execution deadline must be an integer from 1 through ${MAX_JOB_DEADLINE_MILLISECONDS}.`,
    );
  }
  return value as number;
}

export function createAbsoluteJobDeadline(value: unknown, startedAt = Date.now()) {
  return startedAt + deadlineMilliseconds(value);
}

export function requireAbsoluteJobDeadline(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError("Absolute job execution deadline is invalid.");
  }
  return value as number;
}

export function jobDeadlineExceeded() {
  return new JobTransientError(
    "JOB_DEADLINE_EXCEEDED",
    "The total job execution deadline was exceeded.",
  );
}

export async function raceWithAbsoluteJobDeadline<T>(
  operation: () => T | PromiseLike<T>,
  deadlineAtMilliseconds: number,
  onTimeout?: () => void,
): Promise<T> {
  const deadlineAt = requireAbsoluteJobDeadline(deadlineAtMilliseconds);
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    onTimeout?.();
    throw jobDeadlineExceeded();
  }
  const execution = Promise.resolve().then(operation);
  void execution.catch(() => undefined);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      onTimeout?.();
      reject(jobDeadlineExceeded());
    }, remaining);
  });
  try {
    return await Promise.race([execution, deadline]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
