import { EntitySchema } from "typeorm";

import { namespaceTableName, type DatabaseNamespace } from "../namespace.js";
import { membershipEntityName } from "./membership.js";
import { serviceOfferingEntityName } from "./service-offering.js";
import { tenancySchemaObjectName } from "./tenancy-schema.js";

export const offeringInvitationEntityName = "ReserbaseOfferingInvitation";
export const offeringInvitationBaseTableName = "offering_invitation";

export interface OfferingInvitationRecord {
  organizationId: string;
  serviceOfferingId: string;
  membershipId: string;
}

export function createOfferingInvitationEntity(namespace: DatabaseNamespace) {
  return new EntitySchema<OfferingInvitationRecord>({
    name: offeringInvitationEntityName,
    tableName: namespaceTableName(namespace, offeringInvitationBaseTableName),
    ...(namespace.strategy === "schema" ? { schema: namespace.schema } : {}),
    ...(namespace.strategy === "database" ? { database: namespace.database } : {}),
    columns: {
      organizationId: { name: "organization_id", type: String, length: 64, primary: true },
      serviceOfferingId: { name: "service_offering_id", type: String, length: 64, primary: true },
      membershipId: { name: "membership_id", type: String, length: 64, primary: true },
    },
    foreignKeys: [{
      name: tenancySchemaObjectName(namespace, "fk_offering_invitation_offering"),
      target: serviceOfferingEntityName,
      columnNames: ["organizationId", "serviceOfferingId"],
      referencedColumnNames: ["organizationId", "serviceOfferingId"],
      onDelete: "CASCADE",
    }, {
      name: tenancySchemaObjectName(namespace, "fk_offering_invitation_membership"),
      target: membershipEntityName,
      columnNames: ["organizationId", "membershipId"],
      referencedColumnNames: ["organizationId", "membershipId"],
      onDelete: "CASCADE",
    }],
  });
}
