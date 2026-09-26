import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { principalEntityName } from "./principal.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type PrincipalCredentialKind = "PASSWORD" | "TOTP";
export type PrincipalCredentialStatus = "PENDING" | "ACTIVE" | "REVOKED";

export type PrincipalCredentialRecord = Readonly<{
  credentialId: string;
  principalId: string;
  kind: PrincipalCredentialKind;
  secretHash: string | null;
  protectedSecret: string | null;
  protectionKeyId: string | null;
  status: PrincipalCredentialStatus;
  lastUsedCounter: number | null;
  createdAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
}>;

export const principalCredentialEntityName = "ReserbasePrincipalCredential";
export const principalCredentialBaseTableName = "principal_credential";

export function createPrincipalCredentialEntity(
  namespace: DatabaseNamespace,
) {
  return new EntitySchema<PrincipalCredentialRecord>({
    name: principalCredentialEntityName,
    tableName: namespaceTableName(
      namespace,
      principalCredentialBaseTableName,
    ),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      credentialId: {
        name: "credential_id",
        type: String,
        length: 64,
        primary: true,
      },
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
      },
      kind: {
        type: String,
        length: 16,
      },
      secretHash: {
        name: "secret_hash",
        type: namespace.dialect === "mysql" ? "longtext" : "text",
        nullable: true,
      },
      protectedSecret: {
        name: "protected_secret",
        type: namespace.dialect === "mysql" ? "longtext" : "text",
        nullable: true,
      },
      protectionKeyId: {
        name: "protection_key_id",
        type: String,
        length: 64,
        nullable: true,
      },
      status: {
        type: String,
        length: 16,
      },
      lastUsedCounter: {
        name: "last_used_counter",
        type: "integer",
        nullable: true,
        unsigned: namespace.dialect === "mysql",
      },
      createdAt: {
        name: "created_at",
        ...timestampColumnOptions(namespace),
      },
      updatedAt: {
        name: "updated_at",
        ...timestampColumnOptions(namespace),
      },
      revokedAt: {
        name: "revoked_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
    },
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_credential_kind"),
        expression: enumCheckExpression(
          namespace,
          "kind",
          ["PASSWORD", "TOTP"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_credential_status"),
        expression: enumCheckExpression(
          namespace,
          "status",
          ["PENDING", "ACTIVE", "REVOKED"],
        ),
      },
    ],
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_credential_principal"),
      target: principalEntityName,
      columnNames: ["principalId"],
      referencedColumnNames: ["principalId"],
      onDelete: "CASCADE",
    }],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "ux_credential_kind"),
      columns: ["principalId", "kind"],
    }],
  });
}
