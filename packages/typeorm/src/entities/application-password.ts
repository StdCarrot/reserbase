import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { principalEntityName } from "./principal.js";
import {
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type ApplicationPasswordRecord = Readonly<{
  applicationPasswordId: string;
  organizationId: string;
  principalId: string;
  label: string;
  secretHash: string;
  scopes: string;
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}>;

export const applicationPasswordEntityName =
  "ReserbaseApplicationPassword";
export const applicationPasswordBaseTableName = "application_password";

export function createApplicationPasswordEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ApplicationPasswordRecord>({
    name: applicationPasswordEntityName,
    tableName: namespaceTableName(
      namespace,
      applicationPasswordBaseTableName,
    ),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      applicationPasswordId: {
        name: "application_password_id",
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
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_app_password_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(
          namespace,
          "fk_app_password_principal",
        ),
        target: principalEntityName,
        columnNames: ["principalId"],
        referencedColumnNames: ["principalId"],
        onDelete: "CASCADE",
      },
    ],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "ux_app_password_tenant"),
      columns: ["organizationId", "applicationPasswordId"],
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_app_password_owner"),
      columns: ["organizationId", "principalId", "revokedAt"],
    }],
  });
}
