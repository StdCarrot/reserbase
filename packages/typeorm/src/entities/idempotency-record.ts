import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import {
  enumCheckExpression,
  mysqlCaseSensitiveCollation,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type IdempotencyRecordRow = Readonly<{
  claimId: string;
  organizationId: string;
  principalId: string;
  operation: string;
  route: string;
  keyDigest: string;
  requestFingerprint: string;
  status: "PENDING" | "COMPLETED";
  createdAt: Date;
  expiresAt: Date;
  outcome: string | null;
}>;

export const idempotencyRecordEntityName = "ReserbaseIdempotencyRecord";
export const idempotencyRecordBaseTableName = "idempotency_record";

export function createIdempotencyRecordEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<IdempotencyRecordRow>({
    name: idempotencyRecordEntityName,
    tableName: namespaceTableName(namespace, idempotencyRecordBaseTableName),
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
      organizationId: {
        name: "organization_id",
        type: String,
        length: 64,
      },
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
      },
      operation: {
        type: String,
        length: 128,
        ...(namespace.dialect === "mysql"
          ? { collation: mysqlCaseSensitiveCollation }
          : {}),
      },
      route: {
        type: String,
        length: 255,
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
        type: "text",
        nullable: true,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_idempotency_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_idempotency_principal"),
        target: principalEntityName,
        columnNames: ["principalId"],
        referencedColumnNames: ["principalId"],
      },
    ],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_idempotency_status"),
      expression: enumCheckExpression(
        namespace,
        "status",
        ["PENDING", "COMPLETED"],
      ),
    }],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "uq_idempotency_scope"),
      columns: [
        "organizationId",
        "principalId",
        "operation",
        "route",
        "keyDigest",
      ],
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_idempotency_expiry"),
      columns: ["organizationId", "expiresAt"],
    }],
  });
}
