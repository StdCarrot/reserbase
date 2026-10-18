import type { OccurrenceTemplateLifecycleState } from "@reserbase/core";
import { EntitySchema } from "typeorm";
import {
  OCCURRENCE_TEMPLATE_V1_MATERIALIZE_INDEX,
  occurrenceTemplateV1CheckExpressions,
} from "../migrations/outbox-schema-v1.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { scopeNodeEntityName } from "./scope-node.js";
import { serviceOfferingEntityName } from "./service-offering.js";
import { safeIntegerDecimalPrecision, safeIntegerDecimalScale, safeIntegerDecimalTransformer, tenancySchemaObjectName, timestampColumnOptions } from "./tenancy-schema.js";

export type OccurrenceTemplateRecord = Readonly<{
  organizationId: string;
  occurrenceTemplateId: string;
  revision: number;
  serviceOfferingId: string;
  scopeNodeId: string;
  timeZone: string;
  firstLocalDate: string;
  effectiveLocalDate: string;
  localStartTime: string;
  durationMinutes: number;
  intervalWeeks: number;
  weekdays: string;
  capacityState: "FINITE" | "UNLIMITED";
  capacity: number | null;
  lifecycleState: OccurrenceTemplateLifecycleState;
  cursorLocalDate: string | null;
  nextMaterializeAt: Date;
  createdAt: Date;
  updatedAt: Date;
}>;

export const occurrenceTemplateEntityName = "ReserbaseOccurrenceTemplate";
export const occurrenceTemplateBaseTableName = "occurrence_template";

export function createOccurrenceTemplateEntity(namespace: DatabaseNamespace) {
  const checks = occurrenceTemplateV1CheckExpressions(namespace);
  const primaryKeyConstraintName = tenancySchemaObjectName(
    namespace,
    "pk_occ_template",
  );
  return new EntitySchema<OccurrenceTemplateRecord>({
    name: occurrenceTemplateEntityName,
    tableName: namespaceTableName(namespace, occurrenceTemplateBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      organizationId: { name: "organization_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      occurrenceTemplateId: { name: "occurrence_template_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      revision: { type: "decimal", precision: safeIntegerDecimalPrecision, scale: safeIntegerDecimalScale, primary: true, primaryKeyConstraintName, transformer: safeIntegerDecimalTransformer },
      serviceOfferingId: { name: "service_offering_id", type: String, length: 64 },
      scopeNodeId: { name: "scope_node_id", type: String, length: 64 },
      timeZone: { name: "time_zone", type: String, length: 255 },
      firstLocalDate: { name: "first_local_date", type: String, length: 10 },
      effectiveLocalDate: { name: "effective_local_date", type: String, length: 10 },
      localStartTime: { name: "local_start_time", type: String, length: 5 },
      durationMinutes: { name: "duration_minutes", type: "decimal", precision: safeIntegerDecimalPrecision, scale: safeIntegerDecimalScale, transformer: safeIntegerDecimalTransformer },
      intervalWeeks: { name: "interval_weeks", type: "decimal", precision: safeIntegerDecimalPrecision, scale: safeIntegerDecimalScale, transformer: safeIntegerDecimalTransformer },
      weekdays: { type: namespace.dialect === "mysql" ? "longtext" : "text" },
      capacityState: { name: "capacity_state", type: String, length: 16 },
      capacity: { type: "decimal", precision: safeIntegerDecimalPrecision, scale: safeIntegerDecimalScale, nullable: true, transformer: safeIntegerDecimalTransformer },
      lifecycleState: { name: "lifecycle_state", type: String, length: 16 },
      cursorLocalDate: { name: "cursor_local_date", type: String, length: 10, nullable: true },
      nextMaterializeAt: { name: "next_materialize_at", ...timestampColumnOptions(namespace) },
      createdAt: { name: "created_at", ...timestampColumnOptions(namespace) },
      updatedAt: { name: "updated_at", ...timestampColumnOptions(namespace) },
    },
    foreignKeys: [
      { name: tenancySchemaObjectName(namespace, "fk_occ_template_org"), target: organizationEntityName, columnNames: ["organizationId"], referencedColumnNames: ["organizationId"], onDelete: "CASCADE" },
      { name: tenancySchemaObjectName(namespace, "fk_occ_template_offering"), target: serviceOfferingEntityName, columnNames: ["organizationId", "serviceOfferingId"], referencedColumnNames: ["organizationId", "serviceOfferingId"] },
      { name: tenancySchemaObjectName(namespace, "fk_occ_template_scope"), target: scopeNodeEntityName, columnNames: ["organizationId", "scopeNodeId"], referencedColumnNames: ["organizationId", "scopeNodeId"] },
    ],
    checks: [
      { name: tenancySchemaObjectName(namespace, "ck_occ_template_lifecycle"), expression: checks.lifecycle },
      { name: tenancySchemaObjectName(namespace, "ck_occ_template_capacity"), expression: checks.capacity },
      { name: tenancySchemaObjectName(namespace, "ck_occ_template_revision"), expression: checks.revision },
      { name: tenancySchemaObjectName(namespace, "ck_occ_template_duration"), expression: checks.duration },
      { name: tenancySchemaObjectName(namespace, "ck_occ_template_interval"), expression: checks.interval },
      { name: tenancySchemaObjectName(namespace, "ck_occ_template_finite_capacity"), expression: checks.finiteCapacity },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_occ_template_materialize"),
      columns: OCCURRENCE_TEMPLATE_V1_MATERIALIZE_INDEX.map(([
        propertyName,
      ]) => propertyName),
    }],
  });
}
