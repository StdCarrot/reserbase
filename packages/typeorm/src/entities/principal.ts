import type { Principal } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import {
  literalCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export const principalEntityName = "ReserbasePrincipal";
export const principalBaseTableName = "principal";

export function createPrincipalEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<Principal>({
    name: principalEntityName,
    tableName: namespaceTableName(namespace, principalBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      principalId: {
        name: "principal_id",
        type: String,
        length: 64,
        primary: true,
      },
      kind: {
        type: String,
        length: 16,
      },
    },
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_principal_kind"),
      expression: literalCheckExpression(namespace, "kind", "principal"),
    }],
  });
}
