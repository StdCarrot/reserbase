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
import { membershipEntityName } from "../entities/membership.js";
import {
  serviceOfferingEntityName,
  type ServiceOfferingRecord,
} from "../entities/service-offering.js";
import { serviceEntityName } from "../entities/service.js";
import {
  normalizeForeignKeyFailure,
  requireTenantRelations,
  tenantIdentity,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { repositoryTransactionAccess } from "./transaction.js";

function offeringFromRow(row: ServiceOfferingRecord): ServiceOffering {
  return createServiceOffering({
    organizationId: row.organizationId,
    serviceOfferingId: row.serviceOfferingId,
    serviceId: row.serviceId,
    scopeNodeId: row.scopeNodeId,
    displayName: row.displayName,
    inventoryMode: row.inventoryMode,
    ownership: row.ownerKind === "PRINCIPAL"
      ? { kind: "PRINCIPAL", principalId: row.ownerPrincipalId as string }
      : { kind: "ORGANIZATION" },
    visibility: row.visibility,
    priceDefinition: row.priceDefinition,
    state: row.state,
  });
}

function offeringRecord(offering: ServiceOffering): ServiceOfferingRecord {
  return Object.freeze({
    organizationId: offering.organizationId,
    serviceOfferingId: offering.serviceOfferingId,
    serviceId: offering.serviceId,
    scopeNodeId: offering.scopeNodeId,
    displayName: offering.displayName,
    inventoryMode: offering.inventoryMode,
    ownerKind: offering.ownership.kind,
    ownerPrincipalId: offering.ownership.kind === "PRINCIPAL"
      ? offering.ownership.principalId
      : null,
    visibility: offering.visibility,
    priceDefinition: offering.priceDefinition,
    state: offering.state,
  });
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
  if (offering.ownership.kind === "PRINCIPAL") {
    await requireTenantRelations(
      manager,
      membershipEntityName,
      offering.organizationId,
      "principalId",
      [offering.ownership.principalId],
    );
  }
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
  suppliedManager?: EntityManager,
): ServiceOfferingRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);

  return Object.freeze<ServiceOfferingRepository>({
    async findById(context, id) {
      const where = tenantIdentity(context, id, "serviceOfferingId");
      return access.read(async (manager) => {
        const row = await manager.getRepository(serviceOfferingEntityName).findOneBy(where);
        return row === null
          ? null
          : offeringFromRow(row as ServiceOfferingRecord);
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
        ownership: input.ownership,
        visibility: input.visibility,
        priceDefinition: input.priceDefinition,
        state: input.state,
      } as ServiceOffering);
      try {
        return await access.write(async (manager) => {
          await validateRelations(manager, offering);
          await manager.getRepository(serviceOfferingEntityName).insert(
            offeringRecord(offering),
          );
          return offering;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async update(context, id, input: UpdateServiceOfferingInput) {
      const where = tenantIdentity(context, id, "serviceOfferingId");
      try {
        return await access.write(async (manager) => {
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
            ownership: input.ownership,
            visibility: input.visibility,
            priceDefinition: input.priceDefinition,
          } as ServiceOffering);
          await validateRelations(manager, offering);
          const result = await manager
            .getRepository(serviceOfferingEntityName)
            .update(where, {
              serviceId: offering.serviceId,
              scopeNodeId: offering.scopeNodeId,
              displayName: offering.displayName,
              inventoryMode: offering.inventoryMode,
              ownerKind: offering.ownership.kind,
              ownerPrincipalId: offering.ownership.kind === "PRINCIPAL"
                ? offering.ownership.principalId
                : null,
              visibility: offering.visibility,
              priceDefinition: offering.priceDefinition,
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
          return offeringFromRow(row as ServiceOfferingRecord);
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async deactivate(context, id) {
      const where = tenantIdentity(context, id, "serviceOfferingId");
      return access.write(async (manager) => {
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
        return offeringFromRow(row as ServiceOfferingRecord);
      });
    },
  });
}
