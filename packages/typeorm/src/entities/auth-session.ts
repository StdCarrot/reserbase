import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import {
  enumCheckExpression,
  nonnegativeCheckExpression,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type AuthSessionSource =
  | "PASSWORD"
  | "EXTERNAL"
  | "RECOVERY"
  | "SERVICE";

export type AuthSessionRecord = Readonly<{
  sessionId: string;
  sessionKey: string;
  principalId: string;
  organizationId: string | null;
  source: AuthSessionSource;
  permissionVersion: number;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}>;

export const authSessionEntityName = "ReserbaseAuthSession";
export const authSessionBaseTableName = "auth_session";

export function createAuthSessionEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<AuthSessionRecord>({
    name: authSessionEntityName,
    tableName: namespaceTableName(namespace, authSessionBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      sessionId: {
        name: "session_id",
        type: String,
        length: 64,
        primary: true,
      },
      sessionKey: {
        name: "session_key",
        type: String,
        length: 64,
      },
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
      },
      organizationId: {
        name: "organization_id",
        type: String,
        length: 64,
        nullable: true,
      },
      source: {
        type: String,
        length: 16,
      },
      permissionVersion: {
        name: "permission_version",
        type: "integer",
        unsigned: namespace.dialect === "mysql",
      },
      createdAt: {
        name: "created_at",
        ...timestampColumnOptions(namespace),
      },
      expiresAt: {
        name: "expires_at",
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
        name: tenancySchemaObjectName(namespace, "ck_auth_session_source"),
        expression: enumCheckExpression(
          namespace,
          "source",
          ["PASSWORD", "EXTERNAL", "RECOVERY", "SERVICE"],
        ),
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_session_permission"),
        expression: nonnegativeCheckExpression(
          namespace,
          "permission_version",
        ),
      },
    ],
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_session_principal"),
        target: principalEntityName,
        columnNames: ["principalId"],
        referencedColumnNames: ["principalId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_session_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
    ],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "ux_session_key"),
      columns: ["sessionKey"],
    }],
    indices: [
      {
        name: tenancySchemaObjectName(namespace, "ix_session_principal"),
        columns: ["principalId", "revokedAt", "expiresAt"],
      },
      {
        name: tenancySchemaObjectName(namespace, "ix_session_org"),
        columns: ["organizationId", "principalId"],
      },
    ],
  });
}
