import type { InventoryTargetKind } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export type InventoryGuardRecord = Readonly<{
  organizationId: string;
  targetKind: InventoryTargetKind;
  targetId: string;
  localDate: string;
}>;

export const inventoryGuardEntityName = "ReserbaseInventoryGuard";
export const inventoryGuardBaseTableName = "inventory_guard";

export function createInventoryGuardEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<InventoryGuardRecord>({
    name: inventoryGuardEntityName,
    tableName: namespaceTableName(namespace, inventoryGuardBaseTableName),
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
      targetKind: {
        name: "target_kind",
        type: String,
        length: 32,
        primary: true,
      },
      targetId: {
        name: "target_id",
        type: String,
        length: 64,
        primary: true,
      },
      localDate: {
        name: "local_date",
        type: String,
        length: 10,
        primary: true,
      },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_inventory_guard_org"),
      target: organizationEntityName,
      columnNames: ["organizationId"],
      referencedColumnNames: ["organizationId"],
      onDelete: "CASCADE",
    }],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_guard_target_kind"),
      expression: enumCheckExpression(
        namespace,
        "target_kind",
        ["RESOURCE", "RESOURCE_POOL"],
      ),
    }],
  });
}
