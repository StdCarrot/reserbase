import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";

export type ProtocolProtectionGuard = Readonly<{
  guardKey: string;
  protectionKeyId: string;
}>;

export const protocolProtectionGuardEntityName =
  "ReserbaseProtocolProtectionGuard";
export const protocolProtectionGuardBaseTableName =
  "protocol_protection_guard";

export function createProtocolProtectionGuardEntity(
  namespace: DatabaseNamespace,
) {
  return new EntitySchema<ProtocolProtectionGuard>({
    name: protocolProtectionGuardEntityName,
    tableName: namespaceTableName(
      namespace,
      protocolProtectionGuardBaseTableName,
    ),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      guardKey: {
        name: "guard_key",
        type: String,
        length: 64,
        primary: true,
      },
      protectionKeyId: {
        name: "protection_key_id",
        type: String,
        length: 43,
      },
    },
  });
}
