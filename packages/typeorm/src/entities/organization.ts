import type { Organization } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export const organizationEntityName = "ReserbaseOrganization";
export const organizationBaseTableName = "organization";

export function createOrganizationEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<Organization>({
    name: organizationEntityName,
    tableName: namespaceTableName(namespace, organizationBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database"
      ? { database: namespace.database }
      : {}),
    columns: {
      organizationId: {
        name: "organization_id",
        type: String,
        length: 64,
        primary: true,
      },
      displayName: {
        name: "display_name",
        type: String,
        length: 255,
      },
      state: {
        type: String,
        length: 16,
      },
    },
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_org_state"),
      expression: enumCheckExpression(
        namespace,
        "state",
        ["ACTIVE", "INACTIVE"],
      ),
    }],
  });
}
