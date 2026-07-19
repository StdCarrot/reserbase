import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";

export type CompatibilityProof = Readonly<{
  id: string;
  value: string;
}>;

export const compatibilityProofBaseTableName = "compatibility_proof";

export function createCompatibilityProofEntity(
  namespace: DatabaseNamespace,
) {
  return new EntitySchema<CompatibilityProof>({
    name: "ReserbaseCompatibilityProof",
    tableName: namespaceTableName(
      namespace,
      compatibilityProofBaseTableName,
    ),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      id: {
        type: String,
        length: 64,
        primary: true,
      },
      value: {
        type: String,
        length: 255,
      },
    },
  });
}
