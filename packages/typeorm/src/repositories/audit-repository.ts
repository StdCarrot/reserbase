import {
  StableError,
  createAuditAppendInput,
  requireIdentifier,
  requireTrustedOrganizationId,
  type AuditAppendInput,
  type AuditEntry,
  type AuditStore,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  auditEntryEntityName,
  type AuditEntryRecord,
} from "../entities/audit-entry.js";
import { readDatabaseTime } from "./database-time.js";
import { normalizeForeignKeyFailure } from "./repository-errors.js";
import {
  requireActiveTransactionManager,
  runDatabaseOperation,
  runInTransaction,
} from "./transaction.js";

function requireActor(context: TrustedOrganizationContext): Readonly<{
  organizationId: string;
  principalId: string;
  requestId: string;
}> {
  const organizationId = requireTrustedOrganizationId(context);
  if (context.principal.kind !== "principal") {
    throw new StableError(
      "AUTHENTICATED_PRINCIPAL_REQUIRED",
      "An authenticated principal is required.",
    );
  }
  const requestId = context.requestId;
  if (
    typeof requestId !== "string"
    || requestId.trim().length === 0
    || Array.from(requestId).length > 255
  ) {
    throw new TypeError("Request identifier must contain 1 through 255 characters.");
  }
  return Object.freeze({
    organizationId,
    principalId: requireIdentifier(context.principal.principalId),
    requestId,
  });
}

function auditFromRow(row: AuditEntryRecord): AuditEntry {
  let summary: unknown;
  try {
    summary = JSON.parse(row.changeSummary) as unknown;
  } catch (error) {
    throw new TypeError("Stored audit summary must contain valid JSON.", {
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
    throw new TypeError("Stored audit timestamp is invalid.");
  }
  return Object.freeze({
    ...input,
    organizationId: requireIdentifier(row.organizationId),
    actorPrincipalId: requireIdentifier(row.actorPrincipalId),
    requestId: row.requestId,
    timestamp: timestamp.toISOString(),
  });
}

export function createTypeOrmAuditRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): AuditStore {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
  const manager = suppliedManager === undefined
    ? undefined
    : requireActiveTransactionManager(dataSource, suppliedManager);

  return Object.freeze<AuditStore>({
    async append(context, suppliedInput) {
      const actor = requireActor(context);
      const input = createAuditAppendInput(suppliedInput);
      const operation = async (activeManager: EntityManager) => {
        const timestamp = await readDatabaseTime(activeManager);
        const row: AuditEntryRecord = {
          organizationId: actor.organizationId,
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
          await activeManager.getRepository(auditEntryEntityName).insert(row);
        } catch (error) {
          return normalizeForeignKeyFailure(error);
        }
        return auditFromRow(row);
      };
      return manager === undefined
        ? runInTransaction(dataSource, operation)
        : operation(requireActiveTransactionManager(dataSource, manager));
    },

    async list(context) {
      const organizationId = requireTrustedOrganizationId(context);
      const operation = async (activeManager: EntityManager) => {
        const rows = await activeManager.getRepository(auditEntryEntityName).find({
          where: { organizationId },
          order: { timestamp: "ASC", auditEntryId: "ASC" },
        });
        return Object.freeze(rows.map((row) => auditFromRow(
          row as unknown as AuditEntryRecord,
        )));
      };
      return manager === undefined
        ? runDatabaseOperation(dataSource, () => operation(dataSource.manager))
        : operation(requireActiveTransactionManager(dataSource, manager));
    },
  });
}
