import { randomUUID } from "node:crypto";

import {
  StableError,
  createInheritedValue,
  createPublicCursorQuery,
  createPublicPage,
  requireCreatedOperationScope,
  requireCreatedOutboxFailureMetadata,
  requireIdentifier,
  rejectOutboxSensitivePayload,
  type JsonCompatibleValue,
  type OperationScope,
  type OutboxAppendInput,
  type OutboxAdministrationStore,
  type OutboxAttempt,
  type OutboxClaimedRecord,
  type OutboxLeaseIdentity,
  type OutboxRecord,
  type OutboxReplayAuthorizer,
  type OutboxRetryInput,
  type OutboxStore,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  outboxAttemptEntityName,
  type OutboxAttemptRow,
} from "../entities/outbox-attempt.js";
import {
  MAX_OUTBOX_PAYLOAD_BYTES,
  outboxRecordEntityName,
  type OutboxRecordRow,
} from "../entities/outbox-record.js";
import { readDatabaseTime } from "./database-time.js";
import { readDeliveryDiagnostics } from "./delivery-diagnostics.js";
import {
  requireActiveTransactionManager,
  runDatabaseOperation,
  runInTransaction,
  runSqliteImmediateTransaction,
} from "./transaction.js";

const MAX_BATCH_SIZE = 100;
const MAX_LEASE_SECONDS = 3_600;
const MAX_DELAY_SECONDS = 7 * 24 * 3_600;
const ATTEMPT_START_DEADLINE = Symbol("outbox attempt start deadline");

type TypeOrmOutboxRepository = OutboxStore & OutboxAdministrationStore
  & Required<Pick<OutboxStore, "claimWithResult">>;

function boundedText(value: unknown, label: string, maximum: number) {
  if (typeof value !== "string" || value.trim().length === 0 || Array.from(value).length > maximum) {
    throw new TypeError(`${label} must contain 1 through ${maximum} characters.`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string, maximum: number) {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new TypeError(`${label} must be an integer from 1 through ${maximum}.`);
  }
  return value as number;
}

function nonnegativeInteger(value: unknown, label: string, maximum: number) {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) {
    throw new TypeError(`${label} must be an integer from 0 through ${maximum}.`);
  }
  return value as number;
}

function storedPayload(value: unknown) {
  const validate = createInheritedValue as (input: object) => Readonly<{
    state: "VALUE";
    value: JsonCompatibleValue;
  }>;
  const validated = validate({ state: "VALUE", value }).value;
  rejectOutboxSensitivePayload(validated);
  const serialized = JSON.stringify(validated);
  if (Buffer.byteLength(serialized, "utf8") > MAX_OUTBOX_PAYLOAD_BYTES) {
    throw new TypeError("Outbox payload must not exceed 16 KiB.");
  }
  return Object.freeze({ serialized, value: validated });
}

function appendInput(input: OutboxAppendInput) {
  if (typeof input !== "object" || input === null) throw new TypeError("Outbox append input is invalid.");
  const scope = input.scope;
  if (
    typeof scope !== "object" || scope === null
    || (scope.kind !== "SYSTEM" && scope.kind !== "ORGANIZATION")
  ) throw new TypeError("Outbox scope is invalid.");
  const organizationId = scope.kind === "ORGANIZATION"
    ? requireIdentifier(scope.organizationId)
    : null;
  if (scope.kind === "SYSTEM" && scope.organizationId !== null) {
    throw new TypeError("System outbox scope cannot identify an organization.");
  }
  const payload = storedPayload(input.payload);
  return Object.freeze({
    schemaVersion: positiveInteger(input.schemaVersion, "Outbox schema version", 1_000),
    eventId: requireIdentifier(input.eventId),
    eventType: boundedText(input.eventType, "Outbox event type", 128),
    scope: Object.freeze({ kind: scope.kind, organizationId }),
    aggregate: Object.freeze({
      type: boundedText(input.aggregate?.type, "Outbox aggregate type", 128),
      id: requireIdentifier(input.aggregate?.id),
    }),
    payload,
    jobId: boundedText(input.jobId, "Outbox job identifier", 128),
    availableDelaySeconds: nonnegativeInteger(input.availableDelaySeconds ?? 0, "Outbox delay", MAX_DELAY_SECONDS),
    attemptLimit: positiveInteger(input.attemptLimit, "Outbox attempt limit", 100),
  });
}

function date(value: Date | string, label: string) {
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new TypeError(`Stored ${label} is invalid.`);
  return parsed.toISOString();
}

function recordFromRow(row: OutboxRecordRow): OutboxRecord {
  const payload = storedPayload(JSON.parse(row.payload) as unknown).value;
  return Object.freeze({
    schemaVersion: Number(row.schemaVersion),
    eventId: row.eventId,
    eventType: row.eventType,
    scope: row.scopeKind === "SYSTEM"
      ? Object.freeze({ kind: "SYSTEM" as const, organizationId: null })
      : Object.freeze({ kind: "ORGANIZATION" as const, organizationId: requireIdentifier(row.organizationId) }),
    aggregate: Object.freeze({ type: row.aggregateType, id: row.aggregateId }),
    payload: payload as JsonCompatibleValue,
    jobId: row.jobId,
    occurredAt: date(row.occurredAt, "outbox occurrence time"),
    availableAt: date(row.availableAt, "outbox availability time"),
    createdAt: date(row.createdAt, "outbox creation time"),
    state: row.state,
    attemptLimit: Number(row.attemptLimit),
    attemptCount: Number(row.attemptCount),
    cycleAttemptCount: Number(row.cycleAttemptCount),
    leaseOwner: row.leaseOwner,
    leaseToken: row.leaseToken,
    leaseExpiresAt: row.leaseExpiresAt === null ? null : date(row.leaseExpiresAt, "outbox lease expiry"),
    completedAt: row.completedAt === null ? null : date(row.completedAt, "outbox completion time"),
  });
}

function attemptFromRow(row: OutboxAttemptRow): OutboxAttempt {
  return Object.freeze({
    eventId: row.eventId,
    attemptNumber: Number(row.attemptNumber),
    leaseOwner: row.leaseOwner,
    leaseToken: row.leaseToken,
    startedAt: date(row.startedAt, "outbox attempt start"),
    completedAt: row.completedAt === null ? null : date(row.completedAt, "outbox attempt completion"),
    outcome: row.outcome,
    classification: row.classification,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
  });
}

function deadLetterCursor(value: string | null) {
  if (value === null) return null;
  const decoded = Buffer.from(value, "base64url").toString("utf8");
  if (Buffer.from(decoded, "utf8").toString("base64url") !== value) {
    throw new TypeError("Outbox dead-letter cursor is invalid.");
  }
  return requireIdentifier(decoded);
}

function nextDeadLetterCursor(rows: readonly OutboxRecordRow[], limit: number) {
  return rows.length > limit
    ? Buffer.from(rows[limit - 1]!.eventId, "utf8").toString("base64url")
    : null;
}

function leaseLost(): StableError {
  return new StableError("OUTBOX_LEASE_LOST", "The outbox lease is no longer owned by this worker.");
}

function writeTransaction<T>(
  dataSource: DataSource,
  operation: (manager: EntityManager) => Promise<T>,
  isolation: "READ COMMITTED" | "SERIALIZABLE" = "SERIALIZABLE",
) {
  return dataSource.options.type === "better-sqlite3"
    ? runSqliteImmediateTransaction(dataSource, operation)
    : runInTransaction(dataSource, operation, isolation);
}

async function leasedRow(manager: EntityManager, input: OutboxLeaseIdentity) {
  const row = await manager.getRepository<OutboxRecordRow>(outboxRecordEntityName).findOneBy({
    eventId: requireIdentifier(input.eventId),
  });
  if (row === null || row.state !== "LEASED" || row.leaseOwner !== input.leaseOwner || row.leaseToken !== input.leaseToken) {
    throw leaseLost();
  }
  return row;
}

async function recordAttemptStart(
  manager: EntityManager,
  row: OutboxRecordRow,
  leaseOwner: string,
  leaseToken: string,
  startedAt: Date,
) {
  await manager.getRepository<OutboxAttemptRow>(outboxAttemptEntityName).insert({
    eventId: row.eventId,
    attemptNumber: Number(row.attemptCount),
    leaseOwner,
    leaseToken,
    startedAt,
    completedAt: null,
    outcome: "STARTED",
    classification: null,
    errorCode: null,
    errorMessage: null,
  });
}

export function createTypeOrmOutboxRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): TypeOrmOutboxRepository {
  if (!dataSource.isInitialized) throw new TypeError("The supplied DataSource must be initialized.");
  const manager = suppliedManager === undefined
    ? undefined
    : requireActiveTransactionManager(dataSource, suppliedManager);

  const outbox: TypeOrmOutboxRepository = {
    readDiagnostics(signal) {
      return manager === undefined
        ? runDatabaseOperation(dataSource, () => readDeliveryDiagnostics(dataSource.manager, signal))
        : readDeliveryDiagnostics(requireActiveTransactionManager(dataSource, manager), signal);
    },

    async append(suppliedInput) {
      const input = appendInput(suppliedInput);
      const operation = async (activeManager: EntityManager) => {
        const repository = activeManager.getRepository<OutboxRecordRow>(outboxRecordEntityName);
        const existing = await repository.findOneBy({ eventId: input.eventId });
        if (existing !== null) {
          const same = Number(existing.schemaVersion) === input.schemaVersion
            && existing.eventType === input.eventType
            && existing.scopeKind === input.scope.kind
            && existing.organizationId === input.scope.organizationId
            && existing.aggregateType === input.aggregate.type
            && existing.aggregateId === input.aggregate.id
            && existing.payload === input.payload.serialized
            && existing.jobId === input.jobId
            // Retried legacy rows have no recoverable original delay.
            && (existing.originalDelaySeconds === null
              || existing.originalDelaySeconds === input.availableDelaySeconds)
            && Number(existing.attemptLimit) === input.attemptLimit;
          if (!same) throw new StableError("OUTBOX_EVENT_CONFLICT", "The outbox event identifier is already used by a different event.");
          return recordFromRow(existing);
        }
        const now = await readDatabaseTime(activeManager);
        const row: OutboxRecordRow = {
          eventId: input.eventId,
          schemaVersion: input.schemaVersion,
          eventType: input.eventType,
          scopeKind: input.scope.kind,
          organizationId: input.scope.organizationId,
          aggregateType: input.aggregate.type,
          aggregateId: input.aggregate.id,
          payload: input.payload.serialized,
          jobId: input.jobId,
          occurredAt: now,
          availableAt: new Date(now.getTime() + input.availableDelaySeconds * 1_000),
          originalDelaySeconds: input.availableDelaySeconds,
          createdAt: now,
          state: "AVAILABLE",
          attemptLimit: input.attemptLimit,
          attemptCount: 0,
          cycleAttemptCount: 0,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          completedAt: null,
        };
        await repository.insert(row);
        return recordFromRow(row);
      };
      return manager === undefined
        ? writeTransaction(dataSource, operation)
        : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async claim(suppliedInput) {
      const result = await outbox.claimWithResult(suppliedInput);
      return result.claimed;
    },

    async claimWithResult(suppliedInput) {
      const batchSize = positiveInteger(suppliedInput.batchSize, "Outbox claim batch size", MAX_BATCH_SIZE);
      const jobId = boundedText(suppliedInput.jobId, "Outbox claim job identifier", 128);
      const hostAttemptLimit = positiveInteger(suppliedInput.attemptLimit, "Outbox host attempt limit", 100);
      const leaseOwner = boundedText(suppliedInput.leaseOwner, "Outbox lease owner", 128);
      const leaseDurationSeconds = positiveInteger(suppliedInput.leaseDurationSeconds, "Outbox lease duration", MAX_LEASE_SECONDS);
      const deferAttempt = suppliedInput.deferAttempt === true;
      const operation = async (activeManager: EntityManager) => {
        const now = await readDatabaseTime(activeManager);
        const eligibleQuery = (
          state: "AVAILABLE" | "LEASED",
          deadlineColumn: "availableAt" | "leaseExpiresAt",
        ) => {
          let query = activeManager.getRepository<OutboxRecordRow>(
            outboxRecordEntityName,
          ).createQueryBuilder("outbox")
            .where(
              `outbox.jobId = :jobId AND outbox.state = :state AND outbox.${deadlineColumn} <= :now`,
              { jobId, now, state },
            )
          .orderBy("outbox.availableAt", "ASC")
          .addOrderBy("outbox.createdAt", "ASC")
          .addOrderBy("outbox.eventId", "ASC")
          .take(batchSize);
          if (dataSource.options.type !== "better-sqlite3") {
            query = query.setLock("pessimistic_write").setOnLocked("skip_locked");
          }
          return query;
        };
        const available = await eligibleQuery(
          "AVAILABLE",
          "availableAt",
        ).getMany();
        const expiredLeases = await eligibleQuery(
          "LEASED",
          "leaseExpiresAt",
        ).getMany();
        const eligible = [...available, ...expiredLeases].sort((left, right) => (
          left.availableAt.getTime() - right.availableAt.getTime()
          || left.createdAt.getTime() - right.createdAt.getTime()
          || (left.eventId < right.eventId
            ? -1
            : left.eventId > right.eventId
              ? 1
              : 0)
        )).slice(0, batchSize);
        const claimed: OutboxClaimedRecord[] = [];
        let deadLettered = 0;
        for (const row of eligible) {
          const effectiveAttemptLimit = Math.min(
            Number(row.attemptLimit),
            hostAttemptLimit,
          );
          if (
            row.state === "AVAILABLE"
            && Number(row.cycleAttemptCount) >= effectiveAttemptLimit
          ) {
            const transition = await activeManager.getRepository<OutboxRecordRow>(
              outboxRecordEntityName,
            ).update(
              { eventId: row.eventId, state: "AVAILABLE" },
              { state: "DEAD_LETTER" },
            );
            deadLettered += transition.affected ?? 0;
            continue;
          }
          if (row.state === "LEASED") {
            if (row.leaseOwner === null || row.leaseToken === null) {
              throw new TypeError("Stored leased outbox row lacks lease identity.");
            }
            const exhausted = Number(row.cycleAttemptCount)
              >= effectiveAttemptLimit;
            await activeManager.getRepository<OutboxAttemptRow>(
              outboxAttemptEntityName,
            ).update(
              {
                eventId: row.eventId,
                attemptNumber: Number(row.attemptCount),
                // An expired reservation has no attempt with its lease token.
                leaseToken: row.leaseToken,
                outcome: "STARTED",
              },
              {
                completedAt: now,
                outcome: exhausted ? "DEAD_LETTER" : "RETRY",
                classification: "TRANSIENT",
                errorCode: "LEASE_EXPIRED",
                errorMessage: "The worker lease expired before completion.",
              },
            );
            if (exhausted) {
              const transition = await activeManager.getRepository<OutboxRecordRow>(
                outboxRecordEntityName,
              ).update(
                {
                  eventId: row.eventId,
                  state: "LEASED",
                  leaseOwner: row.leaseOwner,
                  leaseToken: row.leaseToken,
                },
                {
                  state: "DEAD_LETTER",
                  leaseOwner: null,
                  leaseToken: null,
                  leaseExpiresAt: null,
                },
              );
              deadLettered += transition.affected ?? 0;
              continue;
            }
          }
          const leaseToken = randomUUID();
          const attemptIncrement = deferAttempt ? 0 : 1;
          const attemptNumber = Number(row.attemptCount) + attemptIncrement;
          const cycleAttemptCount = Number(row.cycleAttemptCount) + attemptIncrement;
          const leaseExpiresAt = new Date(now.getTime() + leaseDurationSeconds * 1_000);
          const lease = { state: "LEASED" as const, attemptCount: attemptNumber, cycleAttemptCount, leaseOwner, leaseToken, leaseExpiresAt };
          await activeManager.getRepository<OutboxRecordRow>(outboxRecordEntityName)
            .update({ eventId: row.eventId }, lease);
          if (!deferAttempt) {
            await recordAttemptStart(activeManager, { ...row, ...lease }, leaseOwner, leaseToken, now);
          }
          claimed.push(Object.freeze({
            ...recordFromRow({ ...row, ...lease, attemptLimit: effectiveAttemptLimit }),
            ...lease,
            leaseExpiresAt: leaseExpiresAt.toISOString(),
            attemptNumber: deferAttempt ? attemptNumber + 1 : attemptNumber,
          }));
        }
        return Object.freeze({ claimed: Object.freeze(claimed), deadLettered });
      };
      return manager === undefined
        ? writeTransaction(dataSource, operation, "READ COMMITTED")
        : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async startAttempt(claim, deadlineAt) {
      if (!Number.isSafeInteger(deadlineAt) || deadlineAt < 0) {
        throw new TypeError("Outbox attempt start deadline is invalid.");
      }
      const operation = async (activeManager: EntityManager) => {
        if (Date.now() >= deadlineAt) return null;
        const row = await leasedRow(activeManager, claim);
        const now = await readDatabaseTime(activeManager);
        if (row.leaseExpiresAt === null || row.leaseExpiresAt.getTime() <= now.getTime()) throw leaseLost();
        if (Date.now() >= deadlineAt) return null;
        const attemptNumber = Number(row.attemptCount) + 1;
        const cycleAttemptCount = Number(row.cycleAttemptCount) + 1;
        if (attemptNumber !== claim.attemptNumber || cycleAttemptCount > claim.attemptLimit) throw leaseLost();
        const counts = { attemptCount: attemptNumber, cycleAttemptCount };
        const fenced = await activeManager.getRepository<OutboxRecordRow>(outboxRecordEntityName).update({
          eventId: row.eventId,
          state: "LEASED",
          leaseOwner: claim.leaseOwner,
          leaseToken: claim.leaseToken,
          attemptCount: row.attemptCount,
        }, counts);
        if ((fenced.affected ?? 0) !== 1) throw leaseLost();
        await recordAttemptStart(activeManager, { ...row, ...counts }, claim.leaseOwner, claim.leaseToken, now);
        if (Date.now() >= deadlineAt) throw ATTEMPT_START_DEADLINE;
        return Object.freeze({ ...claim, ...counts });
      };
      if (manager !== undefined) return operation(requireActiveTransactionManager(dataSource, manager));
      try {
        return await writeTransaction(dataSource, operation, "READ COMMITTED");
      } catch (error) {
        if (error === ATTEMPT_START_DEADLINE) return null;
        throw error;
      }
    },

    async complete(input) {
      const operation = async (activeManager: EntityManager) => {
        const row = await leasedRow(activeManager, input);
        const now = await readDatabaseTime(activeManager);
        const completed: OutboxRecordRow = { ...row, state: "COMPLETED", completedAt: now, leaseOwner: null, leaseToken: null, leaseExpiresAt: null };
        const fenced = await activeManager.getRepository<OutboxRecordRow>(outboxRecordEntityName).update({
          eventId: row.eventId,
          state: "LEASED",
          leaseOwner: input.leaseOwner,
          leaseToken: input.leaseToken,
        }, completed);
        if ((fenced.affected ?? 0) !== 1) throw leaseLost();
        const attempt = await activeManager.getRepository<OutboxAttemptRow>(outboxAttemptEntityName).update(
          { eventId: row.eventId, attemptNumber: Number(row.attemptCount), leaseToken: input.leaseToken, outcome: "STARTED" },
          { completedAt: now, outcome: "SUCCEEDED" },
        );
        if ((attempt.affected ?? 0) !== 1) throw leaseLost();
        return recordFromRow(completed);
      };
      return manager === undefined ? writeTransaction(dataSource, operation) : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async retry(suppliedInput: OutboxRetryInput) {
      const failure = requireCreatedOutboxFailureMetadata(
        suppliedInput.failure,
      );
      const input = {
        ...suppliedInput,
        leaseOwner: boundedText(suppliedInput.leaseOwner, "Outbox lease owner", 128),
        leaseToken: boundedText(suppliedInput.leaseToken, "Outbox lease token", 64),
        failure,
        retryDelaySeconds: nonnegativeInteger(suppliedInput.retryDelaySeconds, "Outbox retry delay", MAX_DELAY_SECONDS),
        attemptLimit: suppliedInput.attemptLimit === undefined
          ? undefined
          : positiveInteger(suppliedInput.attemptLimit, "Outbox host attempt limit", 100),
      };
      const operation = async (activeManager: EntityManager) => {
        const row = await leasedRow(activeManager, input);
        const now = await readDatabaseTime(activeManager);
        const effectiveAttemptLimit = Math.min(Number(row.attemptLimit), input.attemptLimit ?? Number(row.attemptLimit));
        const dead = input.failure.classification === "PERMANENT" || Number(row.cycleAttemptCount) >= effectiveAttemptLimit;
        const updated: OutboxRecordRow = {
          ...row,
          state: dead ? "DEAD_LETTER" : "AVAILABLE",
          availableAt: dead ? row.availableAt : new Date(now.getTime() + input.retryDelaySeconds * 1_000),
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
        };
        const fenced = await activeManager.getRepository<OutboxRecordRow>(outboxRecordEntityName).update({
          eventId: row.eventId,
          state: "LEASED",
          leaseOwner: input.leaseOwner,
          leaseToken: input.leaseToken,
        }, updated);
        if ((fenced.affected ?? 0) !== 1) throw leaseLost();
        const attempt = await activeManager.getRepository<OutboxAttemptRow>(outboxAttemptEntityName).update(
          { eventId: row.eventId, attemptNumber: Number(row.attemptCount), leaseToken: input.leaseToken, outcome: "STARTED" },
          { completedAt: now, outcome: dead ? "DEAD_LETTER" : "RETRY", classification: input.failure.classification, errorCode: input.failure.code, errorMessage: input.failure.message },
        );
        if ((attempt.affected ?? 0) !== 1) throw leaseLost();
        return recordFromRow(updated);
      };
      return manager === undefined ? writeTransaction(dataSource, operation) : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async replayDeadLetter(scope: OperationScope, eventId: string, authorize: OutboxReplayAuthorizer) {
      requireCreatedOperationScope(scope);
      if (typeof authorize !== "function") throw new TypeError("Outbox replay requires an authorizer.");
      const identifier = requireIdentifier(eventId);
      const operation = async (activeManager: EntityManager) => {
        const repository = activeManager.getRepository<OutboxRecordRow>(outboxRecordEntityName);
        const where = {
          eventId: identifier,
          state: "DEAD_LETTER" as const,
          ...(scope.kind === "ORGANIZATION"
            ? { scopeKind: "ORGANIZATION" as const, organizationId: scope.organizationId }
            : {}),
        };
        const row = await repository.findOneBy(where);
        if (row === null) throw new StableError("OUTBOX_DEAD_LETTER_NOT_FOUND", "The dead-letter outbox event was not found.");
        const record = recordFromRow(row);
        if (!await authorize(scope, record)) throw new StableError("OUTBOX_REPLAY_FORBIDDEN", "Outbox dead-letter replay is not authorized.");
        const now = await readDatabaseTime(activeManager);
        const updated: OutboxRecordRow = { ...row, state: "AVAILABLE", availableAt: now, cycleAttemptCount: 0, leaseOwner: null, leaseToken: null, leaseExpiresAt: null, completedAt: null };
        const result = await repository.update(where, updated);
        if ((result.affected ?? 0) !== 1) throw new StableError("OUTBOX_DEAD_LETTER_NOT_FOUND", "The dead-letter outbox event was not found.");
        return recordFromRow(updated);
      };
      return manager === undefined ? writeTransaction(dataSource, operation) : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async listAttempts(eventId) {
      const identifier = requireIdentifier(eventId);
      const operation = async (activeManager: EntityManager) => {
        const rows = await activeManager.getRepository<OutboxAttemptRow>(outboxAttemptEntityName).find({
          where: { eventId: identifier },
          order: { attemptNumber: "ASC" },
        });
        return Object.freeze(rows.map(attemptFromRow));
      };
      return manager === undefined
        ? runDatabaseOperation(dataSource, () => operation(dataSource.manager))
        : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async listDeadLetters(suppliedScope, suppliedQuery) {
      const scope = requireCreatedOperationScope(suppliedScope);
      const query = createPublicCursorQuery(suppliedQuery);
      const cursor = deadLetterCursor(query.cursor);
      const operation = async (activeManager: EntityManager) => {
        const builder = activeManager.getRepository<OutboxRecordRow>(
          outboxRecordEntityName,
        ).createQueryBuilder("outbox")
          .where("outbox.state = :state", { state: "DEAD_LETTER" })
          .orderBy("outbox.eventId", "ASC")
          .take(query.limit + 1);
        if (scope.kind === "ORGANIZATION") {
          builder.andWhere(
            "outbox.scopeKind = :scopeKind AND outbox.organizationId = :organizationId",
            {
              scopeKind: "ORGANIZATION",
              organizationId: scope.organizationId,
            },
          );
        }
        if (cursor !== null) {
          builder.andWhere("outbox.eventId > :cursor", { cursor });
        }
        const rows = await builder.getMany();
        return createPublicPage({
          items: rows.slice(0, query.limit).map(recordFromRow),
          nextCursor: nextDeadLetterCursor(rows, query.limit),
        });
      };
      return manager === undefined
        ? runDatabaseOperation(dataSource, () => operation(dataSource.manager))
        : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async findDeadLetter(suppliedScope, eventId) {
      const scope = requireCreatedOperationScope(suppliedScope);
      const identifier = requireIdentifier(eventId);
      const operation = async (activeManager: EntityManager) => {
        const row = await activeManager.getRepository<OutboxRecordRow>(
          outboxRecordEntityName,
        ).findOneBy({ eventId: identifier, state: "DEAD_LETTER" });
        if (
          row === null
          || (
            scope.kind === "ORGANIZATION"
            && (
              row.scopeKind !== "ORGANIZATION"
              || row.organizationId !== scope.organizationId
            )
          )
        ) return null;
        return recordFromRow(row);
      };
      return manager === undefined
        ? runDatabaseOperation(dataSource, () => operation(dataSource.manager))
        : operation(requireActiveTransactionManager(dataSource, manager));
    },
  };
  return Object.freeze(outbox);
}
