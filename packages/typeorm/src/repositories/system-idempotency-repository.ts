import {
  StableError,
  createStoredIdempotencyFailure,
  createStoredIdempotencyOutcome,
  requireCreatedOperationScope,
  requireIdentifier,
  restoreStoredIdempotencyFailure,
  type IdempotencyClaim,
  type IdempotencyCompletionInput,
  type IdempotencyFailureCompletionInput,
  type IdempotencyStore,
  type IdempotencyStoreClaimInput,
  type OperationScope,
  type StoredIdempotencyOutcome,
  type StoredIdempotencyFailure,
  type StoredIdempotencyRecordOutcome,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  MAX_SYSTEM_OPERATION_OUTCOME_LENGTH,
  systemIdempotencyRecordEntityName,
  type SystemIdempotencyRecordRow,
} from "../entities/system-idempotency-record.js";
import { readDatabaseTime } from "./database-time.js";
import { normalizeForeignKeyFailure } from "./repository-errors.js";
import {
  requireActiveTransactionManager,
  runInTransaction,
} from "./transaction.js";

const SHA256_DIGEST = /^[a-f0-9]{64}$/;

function requireSystemActor(scope: OperationScope) {
  const created = requireCreatedOperationScope(scope);
  if (created.kind !== "SYSTEM" || created.principal.kind !== "principal") {
    throw new TypeError(
      "System idempotency requires a created system operation scope.",
    );
  }
  return Object.freeze({
    principalId: requireIdentifier(created.principal.principalId),
  });
}

function requireText(value: unknown, label: string, maximumLength: number) {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > maximumLength
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function validateClaimInput(
  input: IdempotencyStoreClaimInput,
): IdempotencyStoreClaimInput {
  if (
    !SHA256_DIGEST.test(input.keyDigest)
    || !SHA256_DIGEST.test(input.requestFingerprint)
    || (input.legacyRequestFingerprints !== undefined && (
      !Array.isArray(input.legacyRequestFingerprints)
      || input.legacyRequestFingerprints.length > 3
      || input.legacyRequestFingerprints.some((digest) => !SHA256_DIGEST.test(digest))
    ))
    || !Number.isSafeInteger(input.retentionSeconds)
    || input.retentionSeconds < 1
    || input.retentionSeconds > 86_400
  ) {
    throw new TypeError("System idempotency persistence input is invalid.");
  }
  return Object.freeze({
    claimId: requireIdentifier(input.claimId),
    operationId: requireText(
      input.operationId,
      "System idempotency operation identifier",
      128,
    ),
    keyDigest: input.keyDigest,
    requestFingerprint: input.requestFingerprint,
    ...(input.legacyRequestFingerprints === undefined ? {} : {
      legacyRequestFingerprints: Object.freeze([...input.legacyRequestFingerprints]),
    }),
    retentionSeconds: input.retentionSeconds,
  });
}

function parseRecordOutcome(value: string | null): StoredIdempotencyRecordOutcome {
  if (typeof value !== "string") {
    throw new TypeError(
      "Completed system idempotency record must contain an outcome.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new TypeError(
      "Stored system idempotency outcome must contain valid JSON.",
      { cause: error },
    );
  }
  if (
    typeof parsed === "object"
    && parsed !== null
    && !Array.isArray(parsed)
    && (parsed as { category?: unknown }).category === "STABLE_ERROR"
  ) {
    return createStoredIdempotencyFailure(parsed as never);
  }
  return createStoredIdempotencyOutcome(parsed as never);
}

function replayOutcome(value: string | null): StoredIdempotencyOutcome {
  const outcome = parseRecordOutcome(value);
  if (outcome.category === "STABLE_ERROR") {
    throw restoreStoredIdempotencyFailure(outcome);
  }
  return outcome;
}

function serializeOutcome(value: StoredIdempotencyRecordOutcome) {
  const outcome = value.category === "STABLE_ERROR"
    ? createStoredIdempotencyFailure(value)
    : createStoredIdempotencyOutcome(value);
  const serialized = JSON.stringify(outcome);
  if (Array.from(serialized).length > MAX_SYSTEM_OPERATION_OUTCOME_LENGTH) {
    throw new TypeError("Stored system idempotency outcome is too large.");
  }
  return Object.freeze({ outcome, serialized });
}

function inProgress(): StableError {
  return new StableError(
    "IDEMPOTENCY_IN_PROGRESS",
    "An equivalent operation is already in progress.",
  );
}

function conflict(): StableError {
  return new StableError(
    "IDEMPOTENCY_CONFLICT",
    "The idempotency key cannot be used for this request.",
  );
}

function uniqueFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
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

function scopeWhere(
  principalId: string,
  input: IdempotencyStoreClaimInput,
) {
  return Object.freeze({
    principalId,
    operationId: input.operationId,
    keyDigest: input.keyDigest,
  });
}

function locksRows(manager: EntityManager) {
  return manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql";
}

async function findClaimRow(
  manager: EntityManager,
  where: ReturnType<typeof scopeWhere>,
  lockingRead: boolean,
) {
  const repository = manager.getRepository<SystemIdempotencyRecordRow>(
    systemIdempotencyRecordEntityName,
  );
  return lockingRead && locksRows(manager)
    ? repository.createQueryBuilder("record")
        .setLock("pessimistic_write")
        .where(where)
        .getOne()
    : repository.findOneBy(where);
}

function existingClaim(
  row: SystemIdempotencyRecordRow,
  input: IdempotencyStoreClaimInput,
): IdempotencyClaim {
  if (
    row.requestFingerprint !== input.requestFingerprint
    && !input.legacyRequestFingerprints?.includes(row.requestFingerprint)
  ) {
    throw conflict();
  }
  if (row.status === "PENDING") {
    throw inProgress();
  }
  if (row.status !== "COMPLETED") {
    throw new TypeError("Stored system idempotency status is invalid.");
  }
  return Object.freeze({ state: "REPLAY", outcome: replayOutcome(row.outcome) });
}

export function createTypeOrmSystemIdempotencyRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): IdempotencyStore {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const manager = suppliedManager === undefined
    ? undefined
    : requireActiveTransactionManager(dataSource, suppliedManager);

  const claimInManager = async (
    activeManager: EntityManager,
    principalId: string,
    input: IdempotencyStoreClaimInput,
    lockingRead: boolean,
  ): Promise<IdempotencyClaim> => {
    const repository = activeManager.getRepository<SystemIdempotencyRecordRow>(
      systemIdempotencyRecordEntityName,
    );
    const now = await readDatabaseTime(activeManager);
    const where = scopeWhere(principalId, input);
    const existing = await findClaimRow(activeManager, where, lockingRead);
    if (existing !== null) {
      if (existing.expiresAt.getTime() > now.getTime()) {
        return existingClaim(existing, input);
      }
      await repository.delete({ claimId: existing.claimId, ...where });
    }
    const row: SystemIdempotencyRecordRow = {
      claimId: input.claimId,
      ...where,
      requestFingerprint: input.requestFingerprint,
      status: "PENDING",
      createdAt: now,
      expiresAt: new Date(now.getTime() + input.retentionSeconds * 1_000),
      outcome: null,
    };
    try {
      await repository.insert(row);
    } catch (error) {
      if (!uniqueFailure(error)) {
        return normalizeForeignKeyFailure(error);
      }
      throw error;
    }
    return Object.freeze({ state: "STARTED", claimId: input.claimId });
  };

  const claimWithCollisionRecovery = async (
    operation: (attempt: number) => Promise<IdempotencyClaim>,
  ) => {
    let collision: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await operation(attempt);
      } catch (error) {
        if (!uniqueFailure(error)) {
          throw error;
        }
        collision = error;
      }
    }
    throw collision;
  };

  return Object.freeze<IdempotencyStore>({
    async claim(scope, suppliedInput) {
      const actor = requireSystemActor(scope);
      const input = validateClaimInput(suppliedInput);
      if (manager !== undefined) {
        const activeManager = requireActiveTransactionManager(
          dataSource,
          manager,
        );
        return claimWithCollisionRecovery((attempt) => activeManager.transaction(
          (nestedManager) => claimInManager(
            nestedManager,
            actor.principalId,
            input,
            attempt > 0,
          ),
        ));
      }
      return claimWithCollisionRecovery((attempt) => runInTransaction(
        dataSource,
        (activeManager) => claimInManager(
          activeManager,
          actor.principalId,
          input,
          attempt > 0,
        ),
      ));
    },

    async abandon(scope, suppliedClaimId) {
      const actor = requireSystemActor(scope);
      const claimId = requireIdentifier(suppliedClaimId);
      const operation = async (activeManager: EntityManager) => {
        await activeManager.getRepository<SystemIdempotencyRecordRow>(systemIdempotencyRecordEntityName)
          .delete({ principalId: actor.principalId, claimId, status: "PENDING" });
      };
      return manager === undefined
        ? runInTransaction(dataSource, operation)
        : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async complete(scope, suppliedInput: IdempotencyCompletionInput) {
      const actor = requireSystemActor(scope);
      const claimId = requireIdentifier(suppliedInput.claimId);
      const outcome = createStoredIdempotencyOutcome(suppliedInput.outcome);
      const { serialized } = serializeOutcome(outcome);
      const operation = async (activeManager: EntityManager) => {
        const repository = activeManager.getRepository<SystemIdempotencyRecordRow>(
          systemIdempotencyRecordEntityName,
        );
        const query = repository.createQueryBuilder("record").where({
          principalId: actor.principalId,
          claimId,
        });
        if (locksRows(activeManager)) {
          query.setLock("pessimistic_write");
        }
        const row = await query.getOne();
        if (row === null) {
          throw conflict();
        }
        const now = await readDatabaseTime(activeManager);
        if (row.expiresAt.getTime() <= now.getTime()) {
          throw conflict();
        }
        if (row.status === "COMPLETED") {
          return replayOutcome(row.outcome);
        }
        if (row.status !== "PENDING") {
          throw new TypeError("Stored system idempotency status is invalid.");
        }
        const updated = await repository.update({
          principalId: actor.principalId,
          claimId,
          status: "PENDING",
        }, {
          status: "COMPLETED",
          outcome: serialized,
        });
        if (updated.affected !== 1) {
          throw conflict();
        }
        return outcome;
      };
      return manager === undefined
        ? runInTransaction(dataSource, operation)
        : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async fail(scope, suppliedInput: IdempotencyFailureCompletionInput) {
      const actor = requireSystemActor(scope);
      const claimId = requireIdentifier(suppliedInput.claimId);
      const failure: StoredIdempotencyFailure = createStoredIdempotencyFailure(
        suppliedInput.failure,
      );
      const { serialized } = serializeOutcome(failure);
      const operation = async (activeManager: EntityManager) => {
        const repository = activeManager.getRepository<SystemIdempotencyRecordRow>(
          systemIdempotencyRecordEntityName,
        );
        const query = repository.createQueryBuilder("record").where({
          principalId: actor.principalId,
          claimId,
        });
        if (locksRows(activeManager)) {
          query.setLock("pessimistic_write");
        }
        const row = await query.getOne();
        if (row === null) {
          throw conflict();
        }
        const now = await readDatabaseTime(activeManager);
        if (row.expiresAt.getTime() <= now.getTime()) {
          throw conflict();
        }
        if (row.status === "COMPLETED") {
          const completed = parseRecordOutcome(row.outcome);
          if (completed.category !== "STABLE_ERROR") throw conflict();
          return completed;
        }
        if (row.status !== "PENDING") {
          throw new TypeError("Stored system idempotency status is invalid.");
        }
        const updated = await repository.update({
          principalId: actor.principalId,
          claimId,
          status: "PENDING",
        }, {
          status: "COMPLETED",
          outcome: serialized,
        });
        if (updated.affected !== 1) {
          throw conflict();
        }
        return failure;
      };
      return manager === undefined
        ? runInTransaction(dataSource, operation)
        : operation(requireActiveTransactionManager(dataSource, manager));
    },
  });
}
