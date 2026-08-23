import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { principalEntityName } from "./principal.js";
import {
  enumCheckExpression,
  mysqlCaseSensitiveCollation,
  quotedColumn,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export const MAX_SYSTEM_OPERATION_OUTCOME_LENGTH = 1_048_576;

export type SystemIdempotencyRecordRow = Readonly<{
  claimId: string;
  principalId: string;
  operationId: string;
  keyDigest: string;
  requestFingerprint: string;
  status: "PENDING" | "COMPLETED";
  createdAt: Date;
  expiresAt: Date;
  outcome: string | null;
}>;

export const systemIdempotencyRecordEntityName =
  "ReserbaseSystemIdempotencyRecord";
export const systemIdempotencyRecordBaseTableName =
  "system_idempotency_record";

export function createSystemIdempotencyRecordEntity(
  namespace: DatabaseNamespace,
) {
  const outcome = quotedColumn(namespace, "outcome");
  const lengthFunction = namespace.dialect === "mysql" ? "CHAR_LENGTH" : "length";
  return new EntitySchema<SystemIdempotencyRecordRow>({
    name: systemIdempotencyRecordEntityName,
    tableName: namespaceTableName(
      namespace,
      systemIdempotencyRecordBaseTableName,
    ),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      claimId: {
        name: "claim_id",
        type: String,
        length: 64,
        primary: true,
      },
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
      },
      operationId: {
        name: "operation_id",
        type: String,
        length: 128,
        ...(namespace.dialect === "mysql"
          ? { collation: mysqlCaseSensitiveCollation }
          : {}),
      },
      keyDigest: {
        name: "key_digest",
        type: String,
        length: 64,
      },
      requestFingerprint: {
        name: "request_fingerprint",
        type: String,
        length: 64,
      },
      status: {
        type: String,
        length: 16,
      },
      createdAt: {
        name: "created_at",
        ...timestampColumnOptions(namespace),
      },
      expiresAt: {
        name: "expires_at",
        ...timestampColumnOptions(namespace),
      },
      outcome: {
        type: namespace.dialect === "mysql" ? "longtext" : "text",
        nullable: true,
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_system_idempotency_actor"),
      target: principalEntityName,
      columnNames: ["principalId"],
      referencedColumnNames: ["principalId"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_system_idempotency_status"),
        expression: enumCheckExpression(
          namespace,
          "status",
          ["PENDING", "COMPLETED"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_system_idempotency_outcome"),
        expression: `${outcome} IS NULL OR ${lengthFunction}(${outcome}) <= `
          + MAX_SYSTEM_OPERATION_OUTCOME_LENGTH,
      },
    ],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "uq_system_idempotency_scope"),
      columns: ["principalId", "operationId", "keyDigest"],
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_system_idempotency_expiry"),
      columns: ["expiresAt", "claimId"],
    }],
  });
}
