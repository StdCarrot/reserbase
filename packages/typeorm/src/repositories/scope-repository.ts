import {
  createScopeNode,
  requireDisplayName,
  type ScopeNode,
  type ScopeNodeState,
  type ScopeRepository,
} from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import { scopeNodeEntityName } from "../entities/scope-node.js";
import {
  tenantIdentity,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { repositoryTransactionAccess } from "./transaction.js";

export function scopeFromRow(row: unknown): ScopeNode {
  return createScopeNode(row as ScopeNode);
}

function requireState(value: unknown): ScopeNodeState {
  if (value !== "ACTIVE" && value !== "INACTIVE") {
    throw new TypeError("Scope state must be ACTIVE or INACTIVE.");
  }
  return value;
}

export function createScopeRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): ScopeRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);

  return Object.freeze<ScopeRepository>({
    async findById(context, id) {
      const where = tenantIdentity(context, id, "scopeNodeId");
      return access.read(async (manager) => {
        const row = await manager.getRepository(scopeNodeEntityName).findOneBy(where);
        return row === null ? null : scopeFromRow(row);
      });
    },
    async updateDetails(context, id, input) {
      const where = tenantIdentity(context, id, "scopeNodeId");
      const changes: { displayName?: string; state?: ScopeNodeState } = {};
      if (input.displayName !== undefined) {
        changes.displayName = requireDisplayName(input.displayName);
      }
      if (input.state !== undefined) {
        changes.state = requireState(input.state);
      }
      if (Object.keys(changes).length === 0) {
        return access.read(async (manager) => {
          const row = await manager.getRepository(scopeNodeEntityName).findOneBy(where);
          if (row === null) {
            throw tenantRecordNotFound();
          }
          return scopeFromRow(row);
        });
      }
      return access.write(async (manager) => {
        const transactionRepository = manager.getRepository(
          scopeNodeEntityName,
        );
        const result = await transactionRepository.update(where, changes);
        if (result.affected !== 1) {
          throw tenantRecordNotFound();
        }
        const row = await transactionRepository.findOneBy(where);
        if (row === null) {
          throw tenantRecordNotFound();
        }
        return scopeFromRow(row);
      });
    },
  });
}
