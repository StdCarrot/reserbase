import {
  createOrganization,
  requireDisplayName,
  requireIdentifier,
  requireTrustedOrganizationId,
  type CreateOrganizationInput,
  type CurrentOrganizationRepository,
  type Organization,
  type SystemOrganizationRepository,
  type UpdateOrganizationInput,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import { organizationEntityName } from "../entities/organization.js";
import {
  organizationRecordNotFound,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { repositoryTransactionAccess } from "./transaction.js";

function validateCreateInput(input: CreateOrganizationInput): Organization {
  return createOrganization({
    organizationId: requireIdentifier(input.organizationId),
    displayName: requireDisplayName(input.displayName),
    state: input.state,
  });
}

function organizationFromRow(row: unknown): Organization {
  return createOrganization(row as Organization);
}

export function createSystemOrganizationRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): SystemOrganizationRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);

  return Object.freeze<SystemOrganizationRepository>({
    async findById(organizationId) {
      const id = requireIdentifier(organizationId);
      return access.read(async (manager) => {
        const row = await manager.getRepository(organizationEntityName).findOneBy({ organizationId: id });
        return row === null ? null : organizationFromRow(row);
      });
    },
    async insert(input) {
      const organization = validateCreateInput(input);
      return access.read(async (manager) => {
        await manager.getRepository(organizationEntityName).insert(organization);
        return organization;
      });
    },
    async update(organizationId, input) {
      const id = requireIdentifier(organizationId);
      const displayName = requireDisplayName(input.displayName);
      return access.write(async (manager) => {
        const transactionRepository = manager.getRepository(
          organizationEntityName,
        );
        const result = await transactionRepository.update(
          { organizationId: id },
          { displayName },
        );
        if (result.affected !== 1) {
          throw organizationRecordNotFound();
        }
        const row = await transactionRepository.findOneBy({
          organizationId: id,
        });
        if (row === null) {
          throw organizationRecordNotFound();
        }
        return organizationFromRow(row);
      });
    },
    async deactivate(organizationId) {
      const id = requireIdentifier(organizationId);
      return access.write(async (manager) => {
        const transactionRepository = manager.getRepository(
          organizationEntityName,
        );
        const result = await transactionRepository.update(
          { organizationId: id },
          { state: "INACTIVE" },
        );
        if (result.affected !== 1) {
          throw organizationRecordNotFound();
        }
        const row = await transactionRepository.findOneBy({
          organizationId: id,
        });
        if (row === null) {
          throw organizationRecordNotFound();
        }
        return organizationFromRow(row);
      });
    },
  });
}

export function createCurrentOrganizationRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): CurrentOrganizationRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);

  return Object.freeze<CurrentOrganizationRepository>({
    async findCurrent(context) {
      const organizationId = requireTrustedOrganizationId(context);
      return access.read(async (manager) => {
        const row = await manager.getRepository(organizationEntityName).findOneBy({ organizationId });
        return row === null ? null : organizationFromRow(row);
      });
    },
    async updateCurrent(context, input: UpdateOrganizationInput) {
      const organizationId = requireTrustedOrganizationId(context);
      const displayName = requireDisplayName(input.displayName);
      return access.write(async (manager) => {
        const transactionRepository = manager.getRepository(
          organizationEntityName,
        );
        const result = await transactionRepository.update(
          { organizationId },
          { displayName },
        );
        if (result.affected !== 1) {
          throw tenantRecordNotFound();
        }
        const row = await transactionRepository.findOneBy({ organizationId });
        if (row === null) {
          throw tenantRecordNotFound();
        }
        return organizationFromRow(row);
      });
    },
  });
}
