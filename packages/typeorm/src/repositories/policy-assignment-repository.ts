import {
  createInheritedValue,
  createPolicyOwnerReference,
  requireIdentifier,
  requirePolicyKey,
  requireTrustedOrganizationId,
  type JsonCompatibleValue,
  type PolicyAssignment,
  type PolicyAssignmentRepository,
  type PolicyOwnerReference,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import {
  policyAssignmentEntityName,
  type PolicyAssignmentRecord,
} from "../entities/policy-assignment.js";
import { resourceEntityName } from "../entities/resource.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import {
  normalizeForeignKeyFailure,
  requireTenantRelations,
  tenantRecordNotFound,
} from "./repository-errors.js";

function validatedOwner(
  organizationId: string,
  owner: PolicyOwnerReference,
): PolicyOwnerReference {
  const validated = createPolicyOwnerReference({
    organizationId: requireIdentifier(owner.organizationId),
    kind: owner.kind,
    ownerId: requireIdentifier(owner.ownerId),
  });
  if (validated.organizationId !== organizationId) {
    throw tenantRecordNotFound();
  }
  return validated;
}

async function requireOwner(
  manager: EntityManager,
  owner: PolicyOwnerReference,
): Promise<void> {
  if (owner.kind === "ORGANIZATION") {
    if (owner.ownerId !== owner.organizationId) {
      throw tenantRecordNotFound();
    }
    const exists = await manager.getRepository("ReserbaseOrganization").exists({
      where: { organizationId: owner.organizationId },
    });
    if (!exists) {
      throw tenantRecordNotFound();
    }
    return;
  }
  const [entityName, identifierProperty] = owner.kind === "SCOPE"
    ? [scopeNodeEntityName, "scopeNodeId"] as const
    : owner.kind === "RESOURCE"
      ? [resourceEntityName, "resourceId"] as const
      : [serviceOfferingEntityName, "serviceOfferingId"] as const;
  await requireTenantRelations(
    manager,
    entityName,
    owner.organizationId,
    identifierProperty,
    [owner.ownerId],
  );
}

function validatedValue(value: unknown): PolicyAssignment["value"] {
  const validate = createInheritedValue as (
    input: object,
  ) => PolicyAssignment["value"];
  return validate(value as object);
}

function assignmentRecord(assignment: PolicyAssignment): PolicyAssignmentRecord {
  return Object.freeze({
    organizationId: assignment.owner.organizationId,
    ownerKind: assignment.owner.kind,
    ownerId: assignment.owner.ownerId,
    policyKey: assignment.policyKey,
    state: assignment.value.state,
    value: assignment.value.state === "VALUE"
      ? JSON.stringify(assignment.value.value)
      : null,
  });
}

function assignmentFromRow(row: PolicyAssignmentRecord): PolicyAssignment {
  const state: unknown = row.state;
  const value = state === "VALUE"
    ? validatedValue({
        state,
        value: JSON.parse(row.value!) as JsonCompatibleValue,
      })
    : validatedValue({ state });
  return Object.freeze({
    owner: createPolicyOwnerReference({
      organizationId: row.organizationId,
      kind: row.ownerKind,
      ownerId: row.ownerId,
    }),
    policyKey: row.policyKey,
    value,
  });
}

function whereFor(
  organizationId: string,
  owner: PolicyOwnerReference,
  policyKey: string,
) {
  return Object.freeze({
    organizationId,
    ownerKind: owner.kind,
    ownerId: owner.ownerId,
    policyKey,
  });
}

export function createPolicyAssignmentRepository(
  dataSource: DataSource,
): PolicyAssignmentRepository {
  const repository = dataSource.getRepository(policyAssignmentEntityName);

  return Object.freeze<PolicyAssignmentRepository>({
    async find(context, owner, policyKey) {
      const organizationId = requireTrustedOrganizationId(context);
      const key = requirePolicyKey(policyKey);
      let validated: PolicyOwnerReference;
      try {
        validated = validatedOwner(organizationId, owner);
      } catch (error) {
        if (
          typeof error === "object"
          && error !== null
          && "code" in error
          && error.code === "TENANT_RECORD_NOT_FOUND"
        ) {
          return null;
        }
        throw error;
      }
      const row = await repository.findOneBy(whereFor(
        organizationId,
        validated,
        key,
      ));
      return row === null
        ? null
        : assignmentFromRow(row as unknown as PolicyAssignmentRecord);
    },
    async put(context, assignment) {
      const organizationId = requireTrustedOrganizationId(context);
      const owner = validatedOwner(organizationId, assignment.owner);
      const policyKey = requirePolicyKey(assignment.policyKey);
      const value = validatedValue(assignment.value);
      const validated = Object.freeze({ owner, policyKey, value });
      try {
        return await dataSource.transaction(async (manager) => {
          await requireOwner(manager, owner);
          await manager.getRepository(policyAssignmentEntityName).upsert(
            assignmentRecord(validated),
            ["organizationId", "ownerKind", "ownerId", "policyKey"],
          );
          return validated;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async remove(context, ownerInput, policyKeyInput) {
      const organizationId = requireTrustedOrganizationId(context);
      const owner = validatedOwner(organizationId, ownerInput);
      const policyKey = requirePolicyKey(policyKeyInput);
      try {
        await dataSource.transaction(async (manager) => {
          await requireOwner(manager, owner);
          const result = await manager.getRepository(policyAssignmentEntityName).delete(
            whereFor(organizationId, owner, policyKey),
          );
          if (result.affected !== 1) {
            throw tenantRecordNotFound();
          }
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
  });
}
