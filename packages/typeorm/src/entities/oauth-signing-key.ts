import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import {
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type OAuthSigningKeyRecord = Readonly<{
  keyId: string;
  publicJwk: string;
  protectedPrivateJwk: string;
  protectionKeyId: string;
  createdAt: Date;
  activatedAt: Date;
  retireAfter: Date | null;
  revokedAt: Date | null;
}>;

export const oauthSigningKeyEntityName = "ReserbaseOAuthSigningKey";
export const oauthSigningKeyBaseTableName = "oauth_signing_key";

export function createOAuthSigningKeyEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<OAuthSigningKeyRecord>({
    name: oauthSigningKeyEntityName,
    tableName: namespaceTableName(namespace, oauthSigningKeyBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      keyId: {
        name: "key_id",
        type: String,
        length: 64,
        primary: true,
      },
      publicJwk: {
        name: "public_jwk",
        type: namespace.dialect === "mysql" ? "longtext" : "text",
      },
      protectedPrivateJwk: {
        name: "protected_private_jwk",
        type: namespace.dialect === "mysql" ? "longtext" : "text",
      },
      protectionKeyId: {
        name: "protection_key_id",
        type: String,
        length: 64,
      },
      createdAt: {
        name: "created_at",
        ...timestampColumnOptions(namespace),
      },
      activatedAt: {
        name: "activated_at",
        ...timestampColumnOptions(namespace),
      },
      retireAfter: {
        name: "retire_after",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
      revokedAt: {
        name: "revoked_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
    },
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_signing_key_active"),
      columns: ["revokedAt", "retireAfter", "activatedAt"],
    }],
  });
}
