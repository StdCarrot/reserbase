import {
  createResource,
  requireDisplayName,
  requireIdentifier,
  type CreateResourceInput,
  type Resource,
  type ResourceRepository,
  type TenantResource,
  type UpdateResourceInput,
} from "@reserbase/core";
import type { DataSource, EntityManager, ObjectLiteral } from "typeorm";

import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import { membershipEntityName } from "../entities/membership.js";
import {
  resourceEntityName,
  type ResourceRecord,
} from "../entities/resource.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import {
  normalizeForeignKeyFailure,
  requireDistinctIdentifiers,
  requireTenantRelations,
  tenantIdentity,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { repositoryTransactionAccess } from "./transaction.js";

function resourceRecord(resource: Resource): ResourceRecord {
  return Object.freeze({
    organizationId: resource.organizationId,
    resourceId: resource.resourceId,
    primaryScopeNodeId: resource.primaryScopeNodeId,
    displayName: resource.displayName,
    capacityState: resource.capacity.state,
    capacityValue: resource.capacity.state === "VALUE"
      ? resource.capacity.value
      : null,
    ownerKind: resource.ownership.kind,
    ownerPrincipalId: resource.ownership.kind === "PRINCIPAL"
      ? resource.ownership.principalId
      : null,
    state: resource.state,
  });
}

async function findResource(
  manager: EntityManager,
  where: Readonly<{ organizationId: string; resourceId: string }>,
): Promise<TenantResource | null> {
  const result = await manager.createQueryBuilder()
    .select("resource")
    .addSelect("assignment.scopeNodeId", "assignment_scope_node_id")
    .from(resourceEntityName, "resource")
    .leftJoin(
      resourceScopeAssignmentEntityName,
      "assignment",
      "assignment.organizationId = resource.organizationId "
        + "AND assignment.resourceId = resource.resourceId",
    )
    .where("resource.organizationId = :organizationId", where)
    .andWhere("resource.resourceId = :resourceId", where)
    .orderBy("assignment.scopeNodeId", "ASC")
    .getRawAndEntities();
  const row = result.entities[0];
  if (row === undefined) {
    return null;
  }
  const resource = createResource({
    organizationId: row.organizationId as string,
    resourceId: row.resourceId as string,
    primaryScopeNodeId: row.primaryScopeNodeId as string,
    displayName: row.displayName as string,
    capacity: row.capacityState === "VALUE"
      ? { state: "VALUE", value: row.capacityValue as number }
      : { state: "UNLIMITED" },
    ownership: row.ownerKind === "PRINCIPAL"
      ? { kind: "PRINCIPAL", principalId: row.ownerPrincipalId as string }
      : { kind: "ORGANIZATION" },
    state: row.state as Resource["state"],
  });
  return Object.freeze({
    ...resource,
    additionalScopeNodeIds: Object.freeze(result.raw.flatMap((raw) => (
      typeof raw.assignment_scope_node_id === "string"
        ? [raw.assignment_scope_node_id]
        : []
    ))),
  });
}

async function validateScopes(
  manager: EntityManager,
  resource: Resource,
  additionalScopeNodeIds: readonly string[],
): Promise<void> {
  await requireTenantRelations(
    manager,
    scopeNodeEntityName,
    resource.organizationId,
    "scopeNodeId",
    [resource.primaryScopeNodeId, ...additionalScopeNodeIds],
  );
}

async function validateOwner(
  manager: EntityManager,
  resource: Resource,
): Promise<void> {
  if (resource.ownership.kind === "PRINCIPAL") {
    await requireTenantRelations(
      manager,
      membershipEntityName,
      resource.organizationId,
      "principalId",
      [resource.ownership.principalId],
    );
  }
}

async function replaceScopeAssignments(
  manager: EntityManager,
  resource: Resource,
  scopeNodeIds: readonly string[],
): Promise<void> {
  const repository = manager.getRepository(resourceScopeAssignmentEntityName);
  await repository.delete({
    organizationId: resource.organizationId,
    resourceId: resource.resourceId,
  });
  if (scopeNodeIds.length > 0) {
    await repository.insert(scopeNodeIds.map((scopeNodeId) => ({
      organizationId: resource.organizationId,
      resourceId: resource.resourceId,
      scopeNodeId,
    })));
  }
}

export function createResourceRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): ResourceRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);
  return Object.freeze<ResourceRepository>({
    async findById(context, id) {
      const where = tenantIdentity(context, id, "resourceId") as {
        organizationId: string;
        resourceId: string;
      };
      return access.read((manager) => findResource(manager, where));
    },
    async insert(context, input: CreateResourceInput) {
      const identity = tenantIdentity(context, input.resourceId, "resourceId");
      const additionalScopeNodeIds = requireDistinctIdentifiers(
        input.additionalScopeNodeIds,
        "additionalScopeNodeIds",
      );
      const resource = createResource({
        ...identity,
        primaryScopeNodeId: requireIdentifier(input.primaryScopeNodeId),
        displayName: requireDisplayName(input.displayName),
        capacity: input.capacity,
        ownership: input.ownership,
        state: input.state,
      } as Resource);
      try {
        return await access.write(async (manager) => {
          await validateScopes(manager, resource, additionalScopeNodeIds);
          await validateOwner(manager, resource);
          await manager.getRepository(resourceEntityName).insert(
            resourceRecord(resource) as ObjectLiteral,
          );
          await replaceScopeAssignments(manager, resource, additionalScopeNodeIds);
          return Object.freeze({ ...resource, additionalScopeNodeIds });
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async update(context, id, input: UpdateResourceInput) {
      const where = tenantIdentity(context, id, "resourceId") as {
        organizationId: string;
        resourceId: string;
      };
      const additionalScopeNodeIds = requireDistinctIdentifiers(
        input.additionalScopeNodeIds,
        "additionalScopeNodeIds",
      );
      try {
        return await access.write(async (manager) => {
          const existing = await findResource(manager, where);
          if (existing === null) {
            throw tenantRecordNotFound();
          }
          const resource = createResource({
            ...existing,
            primaryScopeNodeId: requireIdentifier(input.primaryScopeNodeId),
            displayName: requireDisplayName(input.displayName),
            capacity: input.capacity,
            ownership: input.ownership,
          });
          await validateScopes(manager, resource, additionalScopeNodeIds);
          await validateOwner(manager, resource);
          const result = await manager.getRepository(resourceEntityName).update(
            where,
            {
              primaryScopeNodeId: resource.primaryScopeNodeId,
              displayName: resource.displayName,
              capacityState: resource.capacity.state,
              capacityValue: resource.capacity.state === "VALUE"
                ? resource.capacity.value
                : null,
              ownerKind: resource.ownership.kind,
              ownerPrincipalId: resource.ownership.kind === "PRINCIPAL"
                ? resource.ownership.principalId
                : null,
            },
          );
          if (result.affected !== 1) {
            throw tenantRecordNotFound();
          }
          await replaceScopeAssignments(manager, resource, additionalScopeNodeIds);
          const reloaded = await findResource(manager, where);
          if (reloaded === null) {
            throw tenantRecordNotFound();
          }
          return reloaded;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async deactivate(context, id) {
      const where = tenantIdentity(context, id, "resourceId") as {
        organizationId: string;
        resourceId: string;
      };
      return access.write(async (manager) => {
        const result = await manager.getRepository(resourceEntityName).update(
          where,
          { state: "INACTIVE" },
        );
        if (result.affected !== 1) {
          throw tenantRecordNotFound();
        }
        const resource = await findResource(manager, where);
        if (resource === null) {
          throw tenantRecordNotFound();
        }
        return resource;
      });
    },
  });
}
