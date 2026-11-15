import type { DataSource, EntityManager } from "typeorm";

import {
  rateLimitBucketEntityName,
  type RateLimitBucketRow,
} from "../entities/rate-limit-bucket.js";
import { readDatabaseTime } from "./database-time.js";
import { isTransientInventoryError } from "./inventory-retry.js";
import { runInTransaction } from "./transaction.js";

const DIGEST = /^[a-f0-9]{64}$/;

interface RateLimitConsumeInput {
  readonly bucketKey: string;
  readonly limit: number;
  readonly windowSeconds: number;
}

interface RateLimitResult {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAt: string;
}

interface RateLimitStore {
  consume(input: RateLimitConsumeInput): Promise<RateLimitResult>;
}

function validate(input: Readonly<{
  bucketKey: string;
  limit: number;
  windowSeconds: number;
}>) {
  if (
    !DIGEST.test(input.bucketKey)
    || !Number.isSafeInteger(input.limit)
    || input.limit < 1
    || input.limit > 1_000_000
    || !Number.isSafeInteger(input.windowSeconds)
    || input.windowSeconds < 1
    || input.windowSeconds > 86_400
  ) {
    throw new TypeError("Rate limit persistence input is invalid.");
  }
  return input;
}

function uniqueFailure(error: unknown) {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    code?: unknown;
    errno?: unknown;
    driverError?: { code?: unknown; errno?: unknown };
  };
  const code = candidate.code ?? candidate.driverError?.code;
  const errno = candidate.errno ?? candidate.driverError?.errno;
  return code === "23505"
    || code === "SQLITE_CONSTRAINT_UNIQUE"
    || code === "SQLITE_CONSTRAINT_PRIMARYKEY"
    || errno === 1062;
}

function locksRows(manager: EntityManager) {
  return manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
}

async function consume(
  manager: EntityManager,
  supplied: RateLimitConsumeInput,
): Promise<RateLimitResult> {
  const input = validate(supplied);
  const repository = manager.getRepository<RateLimitBucketRow>(
    rateLimitBucketEntityName,
  );
  const now = await readDatabaseTime(manager);
  let row = locksRows(manager)
    ? await repository.createQueryBuilder("bucket")
        .setLock("pessimistic_write")
        .where({ bucketKey: input.bucketKey })
        .getOne()
    : await repository.findOneBy({ bucketKey: input.bucketKey });

  if (row === null || row.expiresAt.getTime() <= now.getTime()) {
    const expiresAt = new Date(now.getTime() + input.windowSeconds * 1_000);
    const replacement: RateLimitBucketRow = {
      bucketKey: input.bucketKey,
      windowStartedAt: now,
      requestCount: 1,
      expiresAt,
    };
    if (row === null) {
      await repository.insert(replacement);
    } else {
      await repository.update({ bucketKey: input.bucketKey }, replacement);
    }
    row = replacement;
    return Object.freeze({
      allowed: true,
      limit: input.limit,
      remaining: Math.max(0, input.limit - 1),
      resetAt: expiresAt.toISOString(),
    });
  }

  if (row.requestCount >= input.limit) {
    return Object.freeze({
      allowed: false,
      limit: input.limit,
      remaining: 0,
      resetAt: row.expiresAt.toISOString(),
    });
  }
  const nextCount = row.requestCount + 1;
  await repository.update(
    { bucketKey: input.bucketKey },
    { requestCount: nextCount },
  );
  return Object.freeze({
    allowed: true,
    limit: input.limit,
    remaining: Math.max(0, input.limit - nextCount),
    resetAt: row.expiresAt.toISOString(),
  });
}

export function createTypeOrmRateLimitRepository(
  dataSource: DataSource,
): RateLimitStore {
  return Object.freeze<RateLimitStore>({
    async consume(input: RateLimitConsumeInput) {
      if (!dataSource.isInitialized) {
        throw new TypeError("The supplied DataSource must be initialized.");
      }
      const mysql = dataSource.options.type === "mysql";
      // InnoDB's default isolation can gap-lock a missing key when callers
      // initialize the same bucket. Existing buckets still use a write lock.
      const isolation = mysql ? "READ COMMITTED" : undefined;
      let retriedError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await runInTransaction(dataSource, (manager) => consume(manager, input), isolation);
        } catch (error) {
          if (!uniqueFailure(error) && !(mysql && isTransientInventoryError(error))) throw error;
          retriedError = error;
        }
      }
      throw retriedError;
    },
  });
}
