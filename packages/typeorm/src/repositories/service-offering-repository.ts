import {
  createServiceOffering,
  requireDisplayName,
  requireIdentifier,
  type CreateServiceOfferingInput,
  type ServiceOffering,
  type ServiceOfferingRepository,
  type UpdateServiceOfferingInput,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import { scopeNodeEntityName } from "../entities/scope-node.js";
import { serviceOfferingEntityName } from "../entities/service-offering.js";
import { serviceEntityName } from "../entities/service.js";
import {
  normalizeForeignKeyFailure,
  requireTenantRelations,
  tenantIdentity,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { runDatabaseOperation, runInTransaction } from "./transaction.js";

function offeringFromRow(row: unknown): ServiceOffering {
  return createServiceOffering(row as ServiceOffering);
}

async function validateRelations(
  manager: EntityManager,
  offering: ServiceOffering,
): Promise<void> {
  await requireTenantRelations(
    manager,
    serviceEntityName,
    offering.organizationId,
    "serviceId",
    [offering.serviceId],
  );
  await requireTenantRelations(
    manager,
    scopeNodeEntityName,
    offering.organizationId,
    "scopeNodeId",
    [offering.scopeNodeId],
  );
}

export function createServiceOfferingRepository(
  dataSource: DataSource,
): ServiceOfferingRepository {
  const repository = dataSource.getRepository(serviceOfferingEntityName);

  return Object.freeze<ServiceOfferingRepository>({
    async findById(context, id) {
      const where = tenantIdentity(context, id, "serviceOfferingId");
      return runDatabaseOperation(dataSource, async () => {
        const row = await repository.findOneBy(where);
        return row === null ? null : offeringFromRow(row);
      });
    },
    async insert(context, input: CreateServiceOfferingInput) {
      const identity = tenantIdentity(
        context,
        input.serviceOfferingId,
        "serviceOfferingId",
      );
      const offering = createServiceOffering({
        ...identity,
        serviceId: requireIdentifier(input.serviceId),
        scopeNodeId: requireIdentifier(input.scopeNodeId),
        displayName: requireDisplayName(input.displayName),
        inventoryMode: input.inventoryMode,
        state: input.state,
      } as ServiceOffering);
      try {
        return await runInTransaction(dataSource, async (manager) => {
          await validateRelations(manager, offering);
          await manager.getRepository(serviceOfferingEntityName).insert(offering);
          return offering;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async update(context, id, input: UpdateServiceOfferingInput) {
      const where = tenantIdentity(context, id, "serviceOfferingId");
      try {
        return await runInTransaction(dataSource, async (manager) => {
          const existing = await manager
            .getRepository(serviceOfferingEntityName)
            .findOneBy(where);
          if (existing === null) {
            throw tenantRecordNotFound();
          }
          const offering = createServiceOffering({
            ...existing,
            serviceId: requireIdentifier(input.serviceId),
            scopeNodeId: requireIdentifier(input.scopeNodeId),
            displayName: requireDisplayName(input.displayName),
            inventoryMode: input.inventoryMode,
          } as ServiceOffering);
          await validateRelations(manager, offering);
          const result = await manager
            .getRepository(serviceOfferingEntityName)
            .update(where, {
              serviceId: offering.serviceId,
              scopeNodeId: offering.scopeNodeId,
              displayName: offering.displayName,
              inventoryMode: offering.inventoryMode,
            });
          if (result.affected !== 1) {
            throw tenantRecordNotFound();
          }
          const row = await manager
            .getRepository(serviceOfferingEntityName)
            .findOneBy(where);
          if (row === null) {
            throw tenantRecordNotFound();
          }
          return offeringFromRow(row);
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async deactivate(context, id) {
      const where = tenantIdentity(context, id, "serviceOfferingId");
      return runInTransaction(dataSource, async (manager) => {
        const transactionRepository = manager.getRepository(
          serviceOfferingEntityName,
        );
        const result = await transactionRepository.update(
          where,
          { state: "INACTIVE" },
        );
        if (result.affected !== 1) {
          throw tenantRecordNotFound();
        }
        const row = await transactionRepository.findOneBy(where);
        if (row === null) {
          throw tenantRecordNotFound();
        }
        return offeringFromRow(row);
      });
    },
  });
}
