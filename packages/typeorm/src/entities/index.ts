import type { EntitySchema } from "typeorm";

import { createCompatibilityProofEntity } from "./compatibility-proof.js";
import { createMembershipScopeAssignmentEntity } from "./membership-scope-assignment.js";
import { createMembershipEntity } from "./membership.js";
import { createOrganizationEntity } from "./organization.js";
import { createPolicyAssignmentEntity } from "./policy-assignment.js";
import { createPrincipalSystemRoleEntity } from "./principal-system-role.js";
import { createPrincipalEntity } from "./principal.js";
import { createProtocolProtectionGuardEntity } from "./protocol-protection-guard.js";
import { createProtocolRecordEntity } from "./protocol-record.js";
import { createResourcePoolMembershipEntity } from "./resource-pool-membership.js";
import { createResourcePoolEntity } from "./resource-pool.js";
import { createResourceScopeAssignmentEntity } from "./resource-scope-assignment.js";
import { createResourceEntity } from "./resource.js";
import { createScopeAncestryEntity } from "./scope-ancestry.js";
import { createScopeNodeEntity } from "./scope-node.js";
import { createServiceOfferingEntity } from "./service-offering.js";
import { createServiceEntity } from "./service.js";
import type { DatabaseNamespace } from "../namespace.js";

export function createReserbaseEntities(
  namespace: DatabaseNamespace,
): EntitySchema[] {
  const entities = [
    createCompatibilityProofEntity(namespace),
    createProtocolProtectionGuardEntity(namespace),
    createProtocolRecordEntity(namespace),
    createOrganizationEntity(namespace),
    createPrincipalEntity(namespace),
    createPrincipalSystemRoleEntity(namespace),
    createScopeNodeEntity(namespace),
    createScopeAncestryEntity(namespace),
    createMembershipEntity(namespace),
    createMembershipScopeAssignmentEntity(namespace),
    createResourceEntity(namespace),
    createResourceScopeAssignmentEntity(namespace),
    createResourcePoolEntity(namespace),
    createResourcePoolMembershipEntity(namespace),
    createServiceEntity(namespace),
    createServiceOfferingEntity(namespace),
    createPolicyAssignmentEntity(namespace),
  ];

  Object.freeze(entities);
  return entities;
}
