import {
  createResourcePool,
  requireDisplayName,
  type CreateResourcePoolInput,
  type ResourcePool,
  type ResourcePoolRepository,
  type TenantResourcePool,
  type UpdateResourcePoolInput,
} from "@reserbase/core";
import type { DataSource, EntityManager, ObjectLiteral } from "typeorm";

import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import { resourcePoolEntityName } from "../entities/resource-pool.js";
import { resourceEntityName } from "../entities/resource.js";
import {
  normalizeForeignKeyFailure,
  requireDistinctIdentifiers,
  requireTenantRelations,
  tenantIdentity,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { repositoryTransactionAccess } from "./transaction.js";

async function findPool(
  manager: EntityManager,
  where: Readonly<{ organizationId: string; resourcePoolId: string }>,
): Promise<TenantResourcePool | null> {
  const result = await manager.createQueryBuilder()
    .select("pool")
    .addSelect("membership.resourceId", "membership_resource_id")
    .from(resourcePoolEntityName, "pool")
    .leftJoin(
      resourcePoolMembershipEntityName,
      "membership",
      "membership.organizationId = pool.organizationId "
        + "AND membership.resourcePoolId = pool.resourcePoolId",
    )
    .where("pool.organizationId = :organizationId", where)
    .andWhere("pool.resourcePoolId = :resourcePoolId", where)
    .orderBy("membership.resourceId", "ASC")
    .getRawAndEntities();
  const row = result.entities[0];
  if (row === undefined) {
    return null;
  }
  const pool = createResourcePool(row as ResourcePool);
  return Object.freeze({
    ...pool,
    resourceIds: Object.freeze(result.raw.flatMap((raw) => (
      typeof raw.membership_resource_id === "string"
        ? [raw.membership_resource_id]
        : []
    ))),
  });
}

async function replaceMembers(
  manager: EntityManager,
  pool: ResourcePool,
  resourceIds: readonly string[],
): Promise<void> {
  const repository = manager.getRepository(resourcePoolMembershipEntityName);
  await repository.delete({
    organizationId: pool.organizationId,
    resourcePoolId: pool.resourcePoolId,
  });
  if (resourceIds.length > 0) {
    await repository.insert(resourceIds.map((resourceId) => ({
      organizationId: pool.organizationId,
      resourcePoolId: pool.resourcePoolId,
      resourceId,
    })));
  }
}

export function createResourcePoolRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): ResourcePoolRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);
  return Object.freeze<ResourcePoolRepository>({
    async findById(context, id) {
      const where = tenantIdentity(context, id, "resourcePoolId") as {
        organizationId: string;
        resourcePoolId: string;
      };
      return access.read((manager) => findPool(manager, where));
    },
    async insert(context, input: CreateResourcePoolInput) {
      const identity = tenantIdentity(
        context,
        input.resourcePoolId,
        "resourcePoolId",
      );
      const resourceIds = requireDistinctIdentifiers(
        input.resourceIds,
        "resourceIds",
      );
      const pool = createResourcePool({
        ...identity,
        displayName: requireDisplayName(input.displayName),
        state: input.state,
      } as ResourcePool);
      try {
        return await access.write(async (manager) => {
          await requireTenantRelations(
            manager,
            resourceEntityName,
            pool.organizationId,
            "resourceId",
            resourceIds,
          );
          await manager.getRepository(resourcePoolEntityName).insert(
            pool as unknown as ObjectLiteral,
          );
          await replaceMembers(manager, pool, resourceIds);
          return Object.freeze({ ...pool, resourceIds });
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async update(context, id, input: UpdateResourcePoolInput) {
      const where = tenantIdentity(context, id, "resourcePoolId") as {
        organizationId: string;
        resourcePoolId: string;
      };
      const resourceIds = requireDistinctIdentifiers(
        input.resourceIds,
        "resourceIds",
      );
      const displayName = requireDisplayName(input.displayName);
      try {
        return await access.write(async (manager) => {
          const existing = await findPool(manager, where);
          if (existing === null) {
            throw tenantRecordNotFound();
          }
          await requireTenantRelations(
            manager,
            resourceEntityName,
            existing.organizationId,
            "resourceId",
            resourceIds,
          );
          const result = await manager.getRepository(resourcePoolEntityName).update(
            where,
            { displayName },
          );
          if (result.affected !== 1) {
            throw tenantRecordNotFound();
          }
          const pool = createResourcePool({ ...existing, displayName });
          await replaceMembers(manager, pool, resourceIds);
          const reloaded = await findPool(manager, where);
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
      const where = tenantIdentity(context, id, "resourcePoolId") as {
        organizationId: string;
        resourcePoolId: string;
      };
      return access.write(async (manager) => {
        const result = await manager.getRepository(resourcePoolEntityName).update(
          where,
          { state: "INACTIVE" },
        );
        if (result.affected !== 1) {
          throw tenantRecordNotFound();
        }
        const pool = await findPool(manager, where);
        if (pool === null) {
          throw tenantRecordNotFound();
        }
        return pool;
      });
    },
  });
}
