import {
  StableError,
  createStoredIdempotencyOutcome,
  requireIdentifier,
  requireTrustedOrganizationId,
  type IdempotencyClaim,
  type IdempotencyCompletionInput,
  type IdempotencyStore,
  type IdempotencyStoreClaimInput,
  type StoredIdempotencyOutcome,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  idempotencyRecordEntityName,
  type IdempotencyRecordRow,
} from "../entities/idempotency-record.js";
import { readDatabaseTime } from "./database-time.js";
import {
  requireActiveTransactionManager,
  runInTransaction,
} from "./transaction.js";

const SHA256_DIGEST = /^[a-f0-9]{64}$/;

function requireActor(context: TrustedOrganizationContext): Readonly<{
  organizationId: string;
  principalId: string;
}> {
  const organizationId = requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw new StableError(
      "AUTHENTICATED_PRINCIPAL_REQUIRED",
      "An authenticated principal is required.",
    );
  }
  return Object.freeze({
    organizationId,
    principalId: requireIdentifier(context.principal.principalId),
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
    || !Number.isSafeInteger(input.retentionSeconds)
    || input.retentionSeconds < 1
    || input.retentionSeconds > 86_400
  ) {
    throw new TypeError("Idempotency persistence input is invalid.");
  }
  return Object.freeze({
    claimId: requireIdentifier(input.claimId),
    operation: requireText(input.operation, "Idempotency operation", 128),
    route: requireText(input.route, "Idempotency route", 255),
    keyDigest: input.keyDigest,
    requestFingerprint: input.requestFingerprint,
    retentionSeconds: input.retentionSeconds,
  });
}

function parseOutcome(value: string | null): StoredIdempotencyOutcome {
  if (typeof value !== "string") {
    throw new TypeError("Completed idempotency record must contain an outcome.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new TypeError("Stored idempotency outcome must contain valid JSON.", {
      cause: error,
    });
  }
  return createStoredIdempotencyOutcome(parsed as never);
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

function existingClaim(
  row: IdempotencyRecordRow,
  input: IdempotencyStoreClaimInput,
): IdempotencyClaim {
  if (row.requestFingerprint !== input.requestFingerprint) {
    throw conflict();
  }
  if (row.status === "PENDING") {
    throw inProgress();
  }
  if (row.status !== "COMPLETED") {
    throw new TypeError("Stored idempotency status is invalid.");
  }
  return Object.freeze({ state: "REPLAY", outcome: parseOutcome(row.outcome) });
}

function scopeWhere(
  actor: Readonly<{ organizationId: string; principalId: string }>,
  input: IdempotencyStoreClaimInput,
) {
  return Object.freeze({
    organizationId: actor.organizationId,
    principalId: actor.principalId,
    operation: input.operation,
    route: input.route,
    keyDigest: input.keyDigest,
  });
}

async function findClaimRow(
  manager: EntityManager,
  where: ReturnType<typeof scopeWhere>,
  lockingRead: boolean,
) {
  const repository = manager.getRepository(idempotencyRecordEntityName);
  return lockingRead && (
    manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql"
  )
    ? repository.createQueryBuilder("record")
        .setLock("pessimistic_write")
        .where(where)
        .getOne()
    : repository.findOneBy(where);
}

function completionWhere(
  actor: Readonly<{ organizationId: string; principalId: string }>,
  claimId: string,
) {
  return Object.freeze({
    organizationId: actor.organizationId,
    principalId: actor.principalId,
    claimId,
  });
}

async function findCompletionRow(
  manager: EntityManager,
  where: ReturnType<typeof completionWhere>,
) {
  const repository = manager.getRepository(idempotencyRecordEntityName);
  return manager.connection.options.type === "postgres"
    || manager.connection.options.type === "mysql"
    ? repository.createQueryBuilder("record")
        .setLock("pessimistic_write")
        .where(where)
        .getOne()
    : repository.findOneBy(where);
}

export function createTypeOrmIdempotencyRepository(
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
    actor: Readonly<{ organizationId: string; principalId: string }>,
    input: IdempotencyStoreClaimInput,
    lockingRead: boolean,
  ): Promise<IdempotencyClaim> => {
    const repository = activeManager.getRepository(idempotencyRecordEntityName);
    const now = await readDatabaseTime(activeManager);
    const where = scopeWhere(actor, input);
    const existing = await findClaimRow(activeManager, where, lockingRead);
    if (existing !== null) {
      const row = existing as unknown as IdempotencyRecordRow;
      if (row.expiresAt.getTime() > now.getTime()) {
        return existingClaim(row, input);
      }
      await repository.delete({ claimId: row.claimId, ...where });
    }
    const expiresAt = new Date(
      now.getTime() + input.retentionSeconds * 1_000,
    );
    await repository.insert({
      claimId: input.claimId,
      ...where,
      requestFingerprint: input.requestFingerprint,
      status: "PENDING",
      createdAt: now,
      expiresAt,
      outcome: null,
    } satisfies IdempotencyRecordRow);
    return Object.freeze({ state: "STARTED", claimId: input.claimId });
  };

  const claimWithCollisionRecovery = async (
    operation: (attempt: number) => Promise<IdempotencyClaim>,
  ): Promise<IdempotencyClaim> => {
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
    async claim(context, suppliedInput) {
      const actor = requireActor(context);
      const input = validateClaimInput(suppliedInput);
      if (manager !== undefined) {
        const activeManager = requireActiveTransactionManager(
          dataSource,
          manager,
        );
        return claimWithCollisionRecovery((attempt) => activeManager.transaction(
          (nestedManager) => claimInManager(
            nestedManager,
            actor,
            input,
            attempt > 0,
          ),
        ));
      }
      return claimWithCollisionRecovery((attempt) => runInTransaction(
        dataSource,
        (activeManager) => claimInManager(
          activeManager,
          actor,
          input,
          attempt > 0,
        ),
      ));
    },

    async complete(context, suppliedInput: IdempotencyCompletionInput) {
      const actor = requireActor(context);
      const claimId = requireIdentifier(suppliedInput.claimId);
      const outcome = createStoredIdempotencyOutcome(suppliedInput.outcome);
      const operation = async (activeManager: EntityManager) => {
        const repository = activeManager.getRepository(idempotencyRecordEntityName);
        const where = completionWhere(actor, claimId);
        const row = await findCompletionRow(activeManager, where);
        if (row === null) {
          throw conflict();
        }
        const record = row as unknown as IdempotencyRecordRow;
        const now = await readDatabaseTime(activeManager);
        if (record.expiresAt.getTime() <= now.getTime()) {
          throw conflict();
        }
        if (record.status === "COMPLETED") {
          return parseOutcome(record.outcome);
        }
        if (record.status !== "PENDING") {
          throw new TypeError("Stored idempotency status is invalid.");
        }
        await repository.update({ ...where, status: "PENDING" }, {
          status: "COMPLETED",
          outcome: JSON.stringify(outcome),
        });
        const stored = await findCompletionRow(activeManager, where);
        if (stored === null || stored.status !== "COMPLETED") {
          throw conflict();
        }
        return parseOutcome(stored.outcome as string | null);
      };
      return manager === undefined
        ? runInTransaction(dataSource, operation)
        : operation(requireActiveTransactionManager(dataSource, manager));
    },
  });
}
