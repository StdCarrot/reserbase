import {
  createService,
  requireDisplayName,
  type CreateServiceInput,
  type Service,
  type ServiceRepository,
  type UpdateServiceInput,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import { serviceEntityName } from "../entities/service.js";
import {
  normalizeForeignKeyFailure,
  tenantIdentity,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { repositoryTransactionAccess } from "./transaction.js";

function serviceFromRow(row: unknown): Service {
  return createService(row as Service);
}

export function createServiceRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): ServiceRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);

  return Object.freeze<ServiceRepository>({
    async findById(context, id) {
      const where = tenantIdentity(context, id, "serviceId");
      return access.read(async (manager) => {
        const row = await manager.getRepository(serviceEntityName).findOneBy(where);
        return row === null ? null : serviceFromRow(row);
      });
    },
    async insert(context, input: CreateServiceInput) {
      const identity = tenantIdentity(context, input.serviceId, "serviceId");
      const service = createService({
        ...identity,
        displayName: requireDisplayName(input.displayName),
        state: input.state,
      });
      try {
        return await access.read(async (manager) => {
          await manager.getRepository(serviceEntityName).insert(service);
          return service;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async update(context, id, input: UpdateServiceInput) {
      const where = tenantIdentity(context, id, "serviceId");
      const displayName = requireDisplayName(input.displayName);
      return access.write(async (manager) => {
        const transactionRepository = manager.getRepository(serviceEntityName);
        const result = await transactionRepository.update(
          where,
          { displayName },
        );
        if (result.affected !== 1) {
          throw tenantRecordNotFound();
        }
        const row = await transactionRepository.findOneBy(where);
        if (row === null) {
          throw tenantRecordNotFound();
        }
        return serviceFromRow(row);
      });
    },
    async deactivate(context, id) {
      const where = tenantIdentity(context, id, "serviceId");
      return access.write(async (manager) => {
        const transactionRepository = manager.getRepository(serviceEntityName);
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
        return serviceFromRow(row);
      });
    },
  });
}
