import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { principalEntityName } from "./principal.js";
import {
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type SystemAuditEntryRecord = Readonly<{
  auditEntryId: string;
  actorPrincipalId: string;
  requestId: string;
  action: string;
  targetType: string;
  targetId: string;
  changeSummary: string;
  timestamp: Date;
}>;

export const systemAuditEntryEntityName = "ReserbaseSystemAuditEntry";
export const systemAuditEntryBaseTableName = "system_audit_entry";

export function createSystemAuditEntryEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<SystemAuditEntryRecord>({
    name: systemAuditEntryEntityName,
    tableName: namespaceTableName(namespace, systemAuditEntryBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      auditEntryId: {
        name: "audit_entry_id",
        type: String,
        length: 64,
        primary: true,
      },
      actorPrincipalId: {
        name: "actor_principal_id",
        type: String,
        length: 64,
      },
      requestId: {
        name: "request_id",
        type: String,
        length: 255,
      },
      action: {
        type: String,
        length: 128,
      },
      targetType: {
        name: "target_type",
        type: String,
        length: 128,
      },
      targetId: {
        name: "target_id",
        type: String,
        length: 64,
      },
      changeSummary: {
        name: "change_summary",
        type: "text",
      },
      timestamp: {
        ...timestampColumnOptions(namespace),
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_system_audit_actor"),
      target: principalEntityName,
      columnNames: ["actorPrincipalId"],
      referencedColumnNames: ["principalId"],
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_system_audit_time"),
      columns: ["timestamp", "auditEntryId"],
    }],
  });
}
