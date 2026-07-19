import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";

export type ProtocolRecord = Readonly<{
  model: string;
  identifierKey: string;
  recordEnvelope: string;
  protectionKeyId: string;
  payload: string;
  grantId: string | null;
  userCodeKey: string | null;
  uidKey: string | null;
  expiresAt: Date | null;
  consumedAt: Date | null;
}>;

export const protocolRecordEntityName = "ReserbaseProtocolRecord";
export const protocolRecordBaseTableName = "protocol_record";

export function createProtocolRecordEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ProtocolRecord>({
    name: protocolRecordEntityName,
    tableName: namespaceTableName(namespace, protocolRecordBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      model: {
        type: String,
        length: 64,
        primary: true,
      },
      identifierKey: {
        name: "identifier_key",
        type: String,
        length: 43,
        primary: true,
      },
      recordEnvelope: {
        name: "record_envelope",
        type: "text",
      },
      protectionKeyId: {
        name: "protection_key_id",
        type: String,
        length: 43,
      },
      payload: {
        type: "text",
      },
      grantId: {
        name: "grant_id",
        type: String,
        length: 255,
        nullable: true,
      },
      userCodeKey: {
        name: "user_code_key",
        type: String,
        length: 43,
        nullable: true,
      },
      uidKey: {
        name: "uid_key",
        type: String,
        length: 43,
        nullable: true,
      },
      expiresAt: {
        name: "expires_at",
        type: Date,
        nullable: true,
      },
      consumedAt: {
        name: "consumed_at",
        type: Date,
        nullable: true,
      },
    },
    indices: [
      { columns: ["grantId"] },
      { columns: ["model", "userCodeKey"], unique: true },
      { columns: ["model", "uidKey"], unique: true },
      { columns: ["expiresAt"] },
    ],
  });
}
