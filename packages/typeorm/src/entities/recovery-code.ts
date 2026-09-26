import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { principalEntityName } from "./principal.js";
import {
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type RecoveryCodeRecord = Readonly<{
  recoveryCodeId: string;
  principalId: string;
  codeHash: string;
  createdAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
}>;

export const recoveryCodeEntityName = "ReserbaseRecoveryCode";
export const recoveryCodeBaseTableName = "recovery_code";

export function createRecoveryCodeEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<RecoveryCodeRecord>({
    name: recoveryCodeEntityName,
    tableName: namespaceTableName(namespace, recoveryCodeBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      recoveryCodeId: {
        name: "recovery_code_id",
        type: String,
        length: 64,
        primary: true,
      },
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
      },
      codeHash: {
        name: "code_hash",
        type: String,
        length: 64,
      },
      createdAt: {
        name: "created_at",
        ...timestampColumnOptions(namespace),
      },
      usedAt: {
        name: "used_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      revokedAt: {
        name: "revoked_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_recovery_principal"),
      target: principalEntityName,
      columnNames: ["principalId"],
      referencedColumnNames: ["principalId"],
      onDelete: "CASCADE",
    }],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "ux_recovery_code_hash"),
      columns: ["codeHash"],
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_recovery_principal"),
      columns: ["principalId", "usedAt", "revokedAt"],
    }],
  });
}
