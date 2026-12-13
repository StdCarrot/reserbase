import { inventoryCapacityConflict, inventoryContention } from "@reserbase/core";

import { observeInventoryRetry } from "../diagnostics.js";

export interface InventoryRetryOptions {
  readonly baseDelayMilliseconds?: number;
  readonly delay?: (milliseconds: number) => Promise<void>;
  readonly random?: () => number;
}

export class FixedHoldReclamationRace extends Error {
  constructor() {
    super("Expired fixed holds can cover the occurrence capacity shortage.");
  }
}

function errorProperties(error: unknown) {
  if (typeof error !== "object" || error === null) {
    return { code: undefined, errno: undefined };
  }
  const candidate = error as {
    code?: unknown;
    errno?: unknown;
    driverError?: { code?: unknown; errno?: unknown };
  };
  return {
    code: candidate.code ?? candidate.driverError?.code,
    errno: candidate.errno ?? candidate.driverError?.errno,
  };
}

export function isTransientInventoryError(error: unknown): boolean {
  const { code, errno } = errorProperties(error);
  return code === "40001"
    || code === "40P01"
    || code === "55P03"
    || code === "ER_LOCK_DEADLOCK"
    || code === "ER_LOCK_WAIT_TIMEOUT"
    || (typeof code === "string" && (
      code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")
    ))
    || errno === 1_205
    || errno === 1_213;
}

function defaultDelay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function retryInventoryTransaction<T>(
  operation: () => Promise<T>,
  options: InventoryRetryOptions = {},
): Promise<T> {
  const baseDelayMilliseconds = options.baseDelayMilliseconds ?? 10;
  if (
    !Number.isSafeInteger(baseDelayMilliseconds)
    || baseDelayMilliseconds < 0
  ) {
    throw new TypeError("Inventory retry delay must be nonnegative milliseconds.");
  }
  const delay = options.delay ?? defaultDelay;
  const random = options.random ?? Math.random;
  let lastTransientFailure: unknown;
  let retriedFixedHoldReclamation = false;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof FixedHoldReclamationRace) {
        if (retriedFixedHoldReclamation || attempt === 3) {
          throw inventoryCapacityConflict();
        }
        retriedFixedHoldReclamation = true;
      } else if (!isTransientInventoryError(error)) {
        throw error;
      }
      lastTransientFailure = error;
      if (attempt === 3) {
        break;
      }
      const jitter = random();
      if (!Number.isFinite(jitter) || jitter < 0 || jitter >= 1) {
        throw new TypeError("Inventory retry jitter must be between zero and one.");
      }
      const exponentialDelay = baseDelayMilliseconds * 2 ** (attempt - 1);
      await delay(exponentialDelay + Math.floor(jitter * baseDelayMilliseconds));
      observeInventoryRetry();
    }
  }
  throw inventoryContention(lastTransientFailure);
}
