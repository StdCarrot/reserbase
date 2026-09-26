import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type OAuthClientType = "PUBLIC" | "CONFIDENTIAL";

export type OAuthClientRecord = Readonly<{
  clientId: string;
  clientType: OAuthClientType;
  redirectUris: string;
  grantTypes: string;
  scopes: string;
  clientSecretHash: string | null;
  protectedClientSecret: string | null;
  protectionKeyId: string | null;
  createdAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
}>;

export const oauthClientEntityName = "ReserbaseOAuthClient";
export const oauthClientBaseTableName = "oauth_client";

export function createOAuthClientEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<OAuthClientRecord>({
    name: oauthClientEntityName,
    tableName: namespaceTableName(namespace, oauthClientBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      clientId: {
        name: "client_id",
        type: String,
        length: 64,
        primary: true,
      },
      clientType: {
        name: "client_type",
        type: String,
        length: 16,
      },
      redirectUris: {
        name: "redirect_uris",
        type: namespace.dialect === "mysql" ? "longtext" : "text",
      },
      grantTypes: {
        name: "grant_types",
        type: namespace.dialect === "mysql" ? "longtext" : "text",
      },
      scopes: {
        type: namespace.dialect === "mysql" ? "longtext" : "text",
      },
      clientSecretHash: {
        name: "client_secret_hash",
        type: namespace.dialect === "mysql" ? "longtext" : "text",
        nullable: true,
      },
      protectedClientSecret: {
        name: "protected_client_secret",
        type: namespace.dialect === "mysql" ? "longtext" : "text",
        nullable: true,
      },
      protectionKeyId: {
        name: "protection_key_id",
        type: String,
        length: 64,
        nullable: true,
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
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_oauth_client_type"),
      expression: enumCheckExpression(
        namespace,
        "client_type",
        ["PUBLIC", "CONFIDENTIAL"],
      ),
    }],
  });
}
