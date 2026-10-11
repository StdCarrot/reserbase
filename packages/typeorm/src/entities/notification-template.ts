import type {
  NotificationTemplate,
  NotificationTemplateLifecycleState,
} from "@reserbase/core";
import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import {
  maximumSafeIntegerSql,
  nonnegativeSafeIntegerDecimalTransformer,
  quotedColumn,
  safeIntegerDecimalPrecision,
  safeIntegerDecimalScale,
  tenancySchemaObjectName,
  timestampColumnOptions,
} from "./tenancy-schema.js";

export type NotificationTemplateRow = Readonly<NotificationTemplate & {
  lifecycleState: NotificationTemplateLifecycleState;
  createdAt: Date;
  updatedAt: Date;
}>;

export const notificationTemplateEntityName = "ReserbaseNotificationTemplate";
export const notificationTemplateBaseTableName = "notification_template";

export function createNotificationTemplateEntity(namespace: DatabaseNamespace) {
  const primaryKeyConstraintName = tenancySchemaObjectName(
    namespace,
    "pk_notification_template",
  );
  return new EntitySchema<NotificationTemplateRow>({
    name: notificationTemplateEntityName,
    tableName: namespaceTableName(namespace, notificationTemplateBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      organizationId: { name: "organization_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      templateId: { name: "template_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      eventType: { name: "event_type", type: String, length: 128 },
      locale: { type: String, length: 35 },
      revision: {
        type: "decimal",
        precision: safeIntegerDecimalPrecision,
        scale: safeIntegerDecimalScale,
        transformer: nonnegativeSafeIntegerDecimalTransformer,
      },
      lifecycleState: { name: "lifecycle_state", type: String, length: 16 },
      subject: { type: String, length: 1_024 },
      text: { type: namespace.dialect === "mysql" ? "longtext" : "text" },
      html: { type: namespace.dialect === "mysql" ? "longtext" : "text", nullable: true },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_notification_template_org"),
      target: organizationEntityName,
      columnNames: ["organizationId"],
      referencedColumnNames: ["organizationId"],
      onDelete: "CASCADE",
    }],
    uniques: [{
      name: tenancySchemaObjectName(namespace, "uq_notification_template_locale"),
      columns: ["organizationId", "eventType", "locale"],
    }],
    checks: [
      {
        name: tenancySchemaObjectName(namespace, "ck_notification_template_revision"),
        expression: `${quotedColumn(namespace, "revision")} >= 1 AND `
          + `${quotedColumn(namespace, "revision")} <= ${maximumSafeIntegerSql}`,
      },
      {
        name: tenancySchemaObjectName(namespace, "ck_notification_template_state"),
        expression: `${quotedColumn(namespace, "lifecycle_state")} IN ('ACTIVE', 'INACTIVE')`,
      },
    ],
  });
}
