import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { principalEntityName } from "./principal.js";
import {
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type ExternalIdentityRecord = Readonly<{
  externalIdentityId: string;
  issuer: string;
  subjectKey: string;
  principalId: string;
  createdAt: Date;
  revokedAt: Date | null;
}>;

export const externalIdentityEntityName = "ReserbaseExternalIdentity";
export const externalIdentityBaseTableName = "external_identity";

export function createExternalIdentityEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ExternalIdentityRecord>({
    name: externalIdentityEntityName,
    tableName: namespaceTableName(namespace, externalIdentityBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      externalIdentityId: {
        name: "external_identity_id",
        type: String,
        length: 64,
        primary: true,
      },
      issuer: {
        type: String,
        length: 255,
      },
      subjectKey: {
        name: "subject_key",
        type: String,
        length: 64,
      },
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
      },
      createdAt: {
        name: "created_at",
        ...timestampColumnOptions(namespace),
      },
      revokedAt: {
        name: "revoked_at",
        ...timestampColumnOptions(namespace),
        nullable: true,
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_external_principal"),
      target: principalEntityName,
      columnNames: ["principalId"],
      referencedColumnNames: ["principalId"],
      onDelete: "CASCADE",
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ux_external_subject"),
      columns: ["issuer", "subjectKey"],
      unique: true,
    }],
  });
}
