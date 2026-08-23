import {
  createAuditAppendInput,
  requireCreatedOperationScope,
  requireIdentifier,
  type AuditAppendInput,
  type SystemOperationScope,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  systemAuditEntryEntityName,
  type SystemAuditEntryRecord,
} from "../entities/system-audit-entry.js";
import { readDatabaseTime } from "./database-time.js";
import { normalizeForeignKeyFailure } from "./repository-errors.js";
import {
  requireActiveTransactionManager,
  runDatabaseOperation,
  runInTransaction,
} from "./transaction.js";

export interface SystemAuditEntry extends AuditAppendInput {
  readonly actorPrincipalId: string;
  readonly requestId: string;
  readonly timestamp: string;
}

export interface SystemAuditListInput {
  readonly limit: number;
  readonly after?: Readonly<{
    readonly timestamp: string;
    readonly auditEntryId: string;
  }>;
}

export interface SystemAuditRepository {
  append(
    scope: SystemOperationScope,
    input: AuditAppendInput,
  ): Promise<SystemAuditEntry>;
  findById(auditEntryId: string): Promise<SystemAuditEntry | null>;
  list(input: SystemAuditListInput): Promise<readonly SystemAuditEntry[]>;
}

function requireSystemActor(scope: SystemOperationScope) {
  const created = requireCreatedOperationScope(scope);
  if (created.kind !== "SYSTEM" || created.principal.kind !== "principal") {
    throw new TypeError("System audit requires a created system operation scope.");
  }
  if (
    typeof created.requestId !== "string"
    || created.requestId.trim().length === 0
    || Array.from(created.requestId).length > 255
  ) {
    throw new TypeError("System audit request identifier is invalid.");
  }
  return Object.freeze({
    principalId: requireIdentifier(created.principal.principalId),
    requestId: created.requestId,
  });
}

function systemAuditEntryFromRow(row: SystemAuditEntryRecord): SystemAuditEntry {
  let summary: unknown;
  try {
    summary = JSON.parse(row.changeSummary) as unknown;
  } catch (error) {
    throw new TypeError("Stored system audit summary must contain valid JSON.", {
      cause: error,
    });
  }
  const input = createAuditAppendInput({
    auditEntryId: row.auditEntryId,
    action: row.action,
    target: { type: row.targetType, id: row.targetId },
    changeSummary: summary as Readonly<Record<string, unknown>>,
  });
  const timestamp = row.timestamp instanceof Date
    ? row.timestamp
    : new Date(row.timestamp as unknown as string);
  if (Number.isNaN(timestamp.getTime())) {
    throw new TypeError("Stored system audit timestamp is invalid.");
  }
  return Object.freeze({
    ...input,
    actorPrincipalId: requireIdentifier(row.actorPrincipalId),
    requestId: row.requestId,
    timestamp: timestamp.toISOString(),
  });
}

type ValidatedSystemAuditListInput = Readonly<{
  limit: number;
  after?: Readonly<{ timestamp: Date; auditEntryId: string }>;
}>;

function validateListInput(
  input: SystemAuditListInput,
): ValidatedSystemAuditListInput {
  if (
    typeof input !== "object"
    || input === null
    || !Number.isSafeInteger(input.limit)
    || input.limit < 1
    || input.limit > 100
  ) {
    throw new TypeError("System audit list limit must be 1 through 100.");
  }
  if (input.after === undefined) {
    return Object.freeze({ limit: input.limit });
  }
  const timestamp = new Date(input.after.timestamp);
  if (Number.isNaN(timestamp.getTime())) {
    throw new TypeError("System audit list cursor timestamp is invalid.");
  }
  return Object.freeze({
    limit: input.limit,
    after: Object.freeze({
      timestamp,
      auditEntryId: requireIdentifier(input.after.auditEntryId),
    }),
  });
}

export function createTypeOrmSystemAuditRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): SystemAuditRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const manager = suppliedManager === undefined
    ? undefined
    : requireActiveTransactionManager(dataSource, suppliedManager);
  const read = <T>(operation: (activeManager: EntityManager) => Promise<T>) => (
    manager === undefined
      ? runDatabaseOperation(dataSource, () => operation(dataSource.manager))
      : operation(requireActiveTransactionManager(dataSource, manager))
  );

  return Object.freeze<SystemAuditRepository>({
    async append(scope, suppliedInput) {
      const actor = requireSystemActor(scope);
      const input = createAuditAppendInput(suppliedInput);
      const operation = async (activeManager: EntityManager) => {
        const timestamp = await readDatabaseTime(activeManager);
        const row: SystemAuditEntryRecord = {
          auditEntryId: input.auditEntryId,
          actorPrincipalId: actor.principalId,
          requestId: actor.requestId,
          action: input.action,
          targetType: input.target.type,
          targetId: input.target.id,
          changeSummary: JSON.stringify(input.changeSummary),
          timestamp,
        };
        try {
          await activeManager.getRepository(systemAuditEntryEntityName)
            .insert(row);
        } catch (error) {
          return normalizeForeignKeyFailure(error);
        }
        return systemAuditEntryFromRow(row);
      };
      return manager === undefined
        ? runInTransaction(dataSource, operation)
        : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async findById(auditEntryId) {
      const id = requireIdentifier(auditEntryId);
      return read(async (activeManager) => {
        const row = await activeManager.getRepository<SystemAuditEntryRecord>(
          systemAuditEntryEntityName,
        ).findOneBy({ auditEntryId: id });
        return row === null ? null : systemAuditEntryFromRow(row);
      });
    },

    async list(suppliedInput) {
      const input = validateListInput(suppliedInput);
      return read(async (activeManager) => {
        const query = activeManager.getRepository<SystemAuditEntryRecord>(
          systemAuditEntryEntityName,
        ).createQueryBuilder("entry")
          .orderBy("entry.timestamp", "ASC")
          .addOrderBy("entry.auditEntryId", "ASC")
          .take(input.limit);
        if (input.after !== undefined) {
          query.where(
            "(entry.timestamp > :timestamp OR (entry.timestamp = :timestamp "
              + "AND entry.auditEntryId > :auditEntryId))",
            input.after,
          );
        }
        const rows = await query.getMany();
        return Object.freeze(rows.map((row) => systemAuditEntryFromRow(row)));
      });
    },
  });
}
