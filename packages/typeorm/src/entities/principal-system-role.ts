import type { PrincipalSystemRoleAssignment } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { principalEntityName } from "./principal.js";
import {
  literalCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export const principalSystemRoleEntityName = "ReserbasePrincipalSystemRole";
export const principalSystemRoleBaseTableName = "principal_system_role";

export function createPrincipalSystemRoleEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<PrincipalSystemRoleAssignment>({
    name: principalSystemRoleEntityName,
    tableName: namespaceTableName(namespace, principalSystemRoleBaseTableName),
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
      role: {
        type: String,
        length: 32,
        primary: true,
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_system_role_principal"),
      target: principalEntityName,
      columnNames: ["principalId"],
      referencedColumnNames: ["principalId"],
      onDelete: "CASCADE",
    }],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_system_role"),
      expression: literalCheckExpression(namespace, "role", "SYSTEM_ADMIN"),
    }],
  });
}
