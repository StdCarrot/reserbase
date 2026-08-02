import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { resourceRequirementEntityName } from "./resource-requirement.js";
import { resourceEntityName } from "./resource.js";
import { organizationEntityName } from "./organization.js";
import { tenancySchemaObjectName } from "./tenancy-schema.js";

export type ResourceRequirementEligibilityRecord = Readonly<{
  organizationId: string;
  resourceRequirementId: string;
  resourceId: string;
}>;

export const resourceRequirementEligibilityEntityName =
  "ReserbaseResourceRequirementEligibility";
export const resourceRequirementEligibilityBaseTableName =
  "resource_requirement_eligibility";

export function createResourceRequirementEligibilityEntity(
  namespace: DatabaseNamespace,
) {
  return new EntitySchema<ResourceRequirementEligibilityRecord>({
    name: resourceRequirementEligibilityEntityName,
    tableName: namespaceTableName(
      namespace,
      resourceRequirementEligibilityBaseTableName,
    ),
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
      resourceRequirementId: {
        name: "resource_requirement_id",
        type: String,
        length: 64,
        primary: true,
      },
      resourceId: {
        name: "resource_id",
        type: String,
        length: 64,
        primary: true,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_requirement_eligible_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_requirement_eligible_req"),
        target: resourceRequirementEntityName,
        columnNames: ["organizationId", "resourceRequirementId"],
        referencedColumnNames: ["organizationId", "resourceRequirementId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(namespace, "fk_requirement_eligible_res"),
        target: resourceEntityName,
        columnNames: ["organizationId", "resourceId"],
        referencedColumnNames: ["organizationId", "resourceId"],
      },
    ],
    indices: [{
      name: tenancySchemaObjectName(namespace, "ix_requirement_eligible_res"),
      columns: ["organizationId", "resourceId", "resourceRequirementId"],
    }],
  });
}
