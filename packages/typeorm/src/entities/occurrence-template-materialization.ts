import { EntitySchema } from "typeorm";
import { OCCURRENCE_MATERIALIZATION_V1_LOCAL_DATE_INDEX } from "../migrations/outbox-schema-v1.js";
import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { occurrenceEntityName } from "./occurrence.js";
import { occurrenceTemplateEntityName } from "./occurrence-template.js";
import { safeIntegerDecimalPrecision, safeIntegerDecimalScale, safeIntegerDecimalTransformer, tenancySchemaObjectName, timestampColumnOptions } from "./tenancy-schema.js";

export type OccurrenceTemplateMaterializationRecord = Readonly<{
  organizationId: string;
  occurrenceTemplateId: string;
  revision: number;
  recurrenceIdentity: string;
  localDate: string;
  occurrenceId: string;
  materializedAt: Date;
}>;

export const occurrenceTemplateMaterializationEntityName = "ReserbaseOccurrenceTemplateMaterialization";
export const occurrenceTemplateMaterializationBaseTableName = "occurrence_template_materialization";

export function createOccurrenceTemplateMaterializationEntity(namespace: DatabaseNamespace) {
  const primaryKeyConstraintName = tenancySchemaObjectName(
    namespace,
    "pk_occ_material",
  );
  return new EntitySchema<OccurrenceTemplateMaterializationRecord>({
    name: occurrenceTemplateMaterializationEntityName,
    tableName: namespaceTableName(namespace, occurrenceTemplateMaterializationBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      organizationId: { name: "organization_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      occurrenceTemplateId: { name: "occurrence_template_id", type: String, length: 64, primary: true, primaryKeyConstraintName },
      revision: { type: "decimal", precision: safeIntegerDecimalPrecision, scale: safeIntegerDecimalScale, primary: true, primaryKeyConstraintName, transformer: safeIntegerDecimalTransformer },
      recurrenceIdentity: { name: "recurrence_identity", type: String, length: 255, primary: true, primaryKeyConstraintName },
      localDate: { name: "local_date", type: String, length: 10 },
      occurrenceId: { name: "occurrence_id", type: String, length: 64 },
      materializedAt: { name: "materialized_at", ...timestampColumnOptions(namespace) },
    },
    foreignKeys: [
      { name: tenancySchemaObjectName(namespace, "fk_occ_material_template"), target: occurrenceTemplateEntityName, columnNames: ["organizationId", "occurrenceTemplateId", "revision"], referencedColumnNames: ["organizationId", "occurrenceTemplateId", "revision"], onDelete: "CASCADE" },
      { name: tenancySchemaObjectName(namespace, "fk_occ_material_occurrence"), target: occurrenceEntityName, columnNames: ["organizationId", "occurrenceId"], referencedColumnNames: ["organizationId", "occurrenceId"] },
    ],
    uniques: [{ name: tenancySchemaObjectName(namespace, "uq_occ_material_occurrence"), columns: ["organizationId", "occurrenceId"] }],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_occ_material_local_date"),
      columns: OCCURRENCE_MATERIALIZATION_V1_LOCAL_DATE_INDEX.map(([
        propertyName,
      ]) => propertyName),
    }],
  });
}
