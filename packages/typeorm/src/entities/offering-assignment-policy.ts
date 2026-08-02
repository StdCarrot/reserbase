import type { AssignmentPolicy } from "@reserbase/core";
import { EntitySchema } from "typeorm";

import {
  namespaceTableName,
  type DatabaseNamespace,
} from "../namespace.js";
import { organizationEntityName } from "./organization.js";
import { serviceOfferingEntityName } from "./service-offering.js";
import {
  enumCheckExpression,
  tenancySchemaObjectName,
} from "./tenancy-schema.js";

export type OfferingAssignmentPolicyRecord = Readonly<{
  organizationId: string;
  serviceOfferingId: string;
  assignmentPolicy: AssignmentPolicy;
}>;

export const offeringAssignmentPolicyEntityName =
  "ReserbaseOfferingAssignmentPolicy";
export const offeringAssignmentPolicyBaseTableName =
  "offering_assignment_policy";

export function createOfferingAssignmentPolicyEntity(
  namespace: DatabaseNamespace,
) {
  return new EntitySchema<OfferingAssignmentPolicyRecord>({
    name: offeringAssignmentPolicyEntityName,
    tableName: namespaceTableName(
      namespace,
      offeringAssignmentPolicyBaseTableName,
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
      serviceOfferingId: {
        name: "service_offering_id",
        type: String,
        length: 64,
        primary: true,
      },
      assignmentPolicy: {
        name: "assignment_policy",
        type: String,
        length: 32,
      },
    },
    foreignKeys: [
      {
        name: tenancySchemaObjectName(namespace, "fk_assignment_policy_org"),
        target: organizationEntityName,
        columnNames: ["organizationId"],
        referencedColumnNames: ["organizationId"],
        onDelete: "CASCADE",
      },
      {
        name: tenancySchemaObjectName(
          namespace,
          "fk_assignment_policy_offering",
        ),
        target: serviceOfferingEntityName,
        columnNames: ["organizationId", "serviceOfferingId"],
        referencedColumnNames: ["organizationId", "serviceOfferingId"],
        onDelete: "CASCADE",
      },
    ],
    checks: [{
      name: tenancySchemaObjectName(namespace, "ck_assignment_policy_value"),
      expression: enumCheckExpression(
        namespace,
        "assignment_policy",
        ["ASSIGN_AT_HOLD", "ASSIGN_AT_APPROVAL", "MANUAL_ASSIGNMENT"],
      ),
    }],
  });
}
