import {
  createAuditAppendInput,
  createPublicCursorQuery,
  createPublicPage,
  requireCreatedOperationScope,
  requireIdentifier,
  type AuditEntry,
  type OperationScope,
  type PublicAuditQueryRepository,
  type PublicCursorQuery,
  type SystemAuditEntry,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  auditEntryEntityName,
  type AuditEntryRecord,
} from "../entities/audit-entry.js";
import {
  systemAuditEntryEntityName,
  type SystemAuditEntryRecord,
} from "../entities/system-audit-entry.js";
import { runDatabaseOperation } from "./transaction.js";

function parseSummary(value: string) {
  try {
    return JSON.parse(value) as Readonly<Record<string, unknown>>;
  } catch (error) {
    throw new TypeError("Stored audit summary must contain valid JSON.", {
      cause: error,
    });
  }
}

function organizationEntry(record: AuditEntryRecord): AuditEntry {
  const input = createAuditAppendInput({
    auditEntryId: record.auditEntryId,
    action: record.action,
    target: { type: record.targetType, id: record.targetId },
    changeSummary: parseSummary(record.changeSummary),
  });
  return Object.freeze({
    ...input,
    organizationId: record.organizationId,
    actorPrincipalId: record.actorPrincipalId,
    requestId: record.requestId,
    timestamp: record.timestamp.toISOString(),
  });
}

function systemEntry(record: SystemAuditEntryRecord): SystemAuditEntry {
  const input = createAuditAppendInput({
    auditEntryId: record.auditEntryId,
    action: record.action,
    target: { type: record.targetType, id: record.targetId },
    changeSummary: parseSummary(record.changeSummary),
  });
  return Object.freeze({
    ...input,
    actorPrincipalId: record.actorPrincipalId,
    requestId: record.requestId,
    timestamp: record.timestamp.toISOString(),
  });
}

function cursorIdentifier(query: PublicCursorQuery) {
  if (query.cursor === null) {
    return null;
  }
  const value = Buffer.from(query.cursor, "base64url").toString("utf8");
  if (Buffer.from(value, "utf8").toString("base64url") !== query.cursor) {
    throw new TypeError("Public audit cursor is invalid.");
  }
  return requireIdentifier(value);
}

function nextCursor(values: readonly { auditEntryId: string }[], limit: number) {
  return values.length > limit
    ? Buffer.from(values[limit - 1]!.auditEntryId, "utf8").toString("base64url")
    : null;
}

async function listOrganization(
  manager: EntityManager,
  organizationId: string,
  query: PublicCursorQuery,
) {
  const cursor = cursorIdentifier(query);
  const builder = manager.getRepository<AuditEntryRecord>(auditEntryEntityName)
    .createQueryBuilder("entry")
    .where({ organizationId })
    .orderBy("entry.auditEntryId", "ASC")
    .take(query.limit + 1);
  if (cursor !== null) {
    builder.andWhere("entry.auditEntryId > :cursor", { cursor });
  }
  const rows = await builder.getMany();
  const items = rows.map(organizationEntry);
  return createPublicPage({
    items: items.slice(0, query.limit),
    nextCursor: nextCursor(items, query.limit),
  });
}

async function listSystem(manager: EntityManager, query: PublicCursorQuery) {
  const cursor = cursorIdentifier(query);
  const builder = manager.getRepository<SystemAuditEntryRecord>(
    systemAuditEntryEntityName,
  ).createQueryBuilder("entry")
    .orderBy("entry.auditEntryId", "ASC")
    .take(query.limit + 1);
  if (cursor !== null) {
    builder.where("entry.auditEntryId > :cursor", { cursor });
  }
  const rows = await builder.getMany();
  const items = rows.map(systemEntry);
  return createPublicPage({
    items: items.slice(0, query.limit),
    nextCursor: nextCursor(items, query.limit),
  });
}

function createdScope(scope: OperationScope) {
  return requireCreatedOperationScope(scope);
}

export function createTypeOrmPublicAuditQueryRepository(
  dataSource: DataSource,
): PublicAuditQueryRepository {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  return Object.freeze<PublicAuditQueryRepository>({
    async list(scope: OperationScope, query: PublicCursorQuery) {
      const activeScope = createdScope(scope);
      const validatedQuery = createPublicCursorQuery(query);
      return runDatabaseOperation(dataSource, () => (
        activeScope.kind === "SYSTEM"
          ? listSystem(dataSource.manager, validatedQuery)
          : listOrganization(
              dataSource.manager,
              activeScope.organizationId,
              validatedQuery,
            )
      ));
    },
    async findById(scope: OperationScope, auditEntryId: string) {
      const activeScope = createdScope(scope);
      const id = requireIdentifier(auditEntryId);
      return runDatabaseOperation(dataSource, async () => {
        if (activeScope.kind === "SYSTEM") {
          const row = await dataSource.manager.getRepository<SystemAuditEntryRecord>(
            systemAuditEntryEntityName,
          ).findOneBy({ auditEntryId: id });
          return row === null ? null : systemEntry(row);
        }
        const row = await dataSource.manager.getRepository<AuditEntryRecord>(
          auditEntryEntityName,
        ).findOneBy({
          organizationId: activeScope.organizationId,
          auditEntryId: id,
        });
        return row === null ? null : organizationEntry(row);
      });
    },
  });
}
