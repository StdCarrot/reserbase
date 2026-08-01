import type { ScheduleOwnerKind } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import {
  scheduleRuleEntityName,
} from "./schedule-rule.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export type ScheduleExceptionRecord = Readonly<{
  organizationId: string;
  ownerKind: ScheduleOwnerKind;
  ownerId: string;
  localDate: string;
  intervals: string;
}>;

export const scheduleExceptionEntityName = "ReserbaseScheduleException";
export const scheduleExceptionBaseTableName = "schedule_exception";

export function createScheduleExceptionEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<ScheduleExceptionRecord>({
    name: scheduleExceptionEntityName,
    tableName: namespaceTableName(namespace, scheduleExceptionBaseTableName),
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
      ownerKind: {
        name: "owner_kind",
        type: String,
        length: 16,
        primary: true,
      },
      ownerId: {
        name: "owner_id",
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
      intervals: { type: "text" },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_schedule_exception_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_schedule_exception_rule"),
        target: scheduleRuleEntityName,
        columnNames: ["organizationId", "ownerKind", "ownerId"],
        referencedColumnNames: ["organizationId", "ownerKind", "ownerId"],
        onDelete: "CASCADE",
      },
    ],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_exception_owner_kind"),
      expression: enumCheckExpression(
        namespace,
        "owner_kind",
        ["RESOURCE", "OFFERING"],
      ),
    }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_exception_owner_date"),
      columns: ["organizationId", "ownerKind", "ownerId", "localDate"],
    }],
  });
}
