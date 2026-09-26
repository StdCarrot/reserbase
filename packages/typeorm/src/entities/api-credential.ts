import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type ApiCredentialSubjectKind = "USER" | "SERVICE_PRINCIPAL";

export type ApiCredentialRecord = Readonly<{
  credentialId: string;
  organizationId: string;
  principalId: string;
  subjectKind: ApiCredentialSubjectKind;
  label: string;
  secretHash: string;
  scopes: string;
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}>;

export const apiCredentialEntityName = "ReserbaseApiCredential";
export const apiCredentialBaseTableName = "api_credential";

export function createApiCredentialEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ApiCredentialRecord>({
    name: apiCredentialEntityName,
    tableName: namespaceTableName(namespace, apiCredentialBaseTableName),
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
      subjectKind: {
        name: "subject_kind",
        type: String,
        length: 24,
      },
      label: {
        type: String,
        length: 128,
      },
      secretHash: {
        name: "secret_hash",
        type: String,
        length: 64,
      },
      scopes: {
        type: namespace.dialect === "mysql" ? "longtext" : "text",
      },
      createdAt: {
        name: "created_at",
        ...timestampColumnOptions(namespace),
      },
      expiresAt: {
        name: "expires_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      lastUsedAt: {
        name: "last_used_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      revokedAt: {
        name: "revoked_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
    },
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_api_subject_kind"),
      expression: enumCheckExpression(
        namespace,
        "subject_kind",
        ["USER", "SERVICE_PRINCIPAL"],
      ),
    }],
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_api_credential_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(
          namespace,
          "fk_api_credential_principal",
        ),
        target: principalEntityName,
        columnNames: ["principalId"],
        referencedColumnNames: ["principalId"],
        onDelete: "CASCADE",
      },
    ],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "ux_api_credential_tenant"),
      columns: ["organizationId", "credentialId"],
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_api_credential_owner"),
      columns: ["organizationId", "principalId", "revokedAt"],
    }],
  });
}
