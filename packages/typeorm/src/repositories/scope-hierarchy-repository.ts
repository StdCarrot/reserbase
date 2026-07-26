import {
  createScopeNode,
  requireDisplayName,
  requireIdentifier,
  requireTrustedOrganizationId,
  validateScopeCreateParent,
  validateScopeMove,
  type CreateScopeInput,
  type OrganizationRole,
  type ScopeAncestryRecord,
  type ScopeHierarchyRepository,
  type ScopeNode,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  In,
  Not,
  type DataSource,
  type EntityManager,
  type ObjectLiteral,
} from "typeorm";

import { membershipScopeAssignmentEntityName } from "../entities/membership-scope-assignment.js";
import { membershipEntityName } from "../entities/membership.js";
import { organizationEntityName } from "../entities/organization.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { scopeFromRow } from "./scope-repository.js";

const sqliteHierarchyWriteTails = new WeakMap<DataSource, Promise<void>>();

function shouldUsePessimisticLock(dataSource: DataSource): boolean {
  return dataSource.options.type !== "better-sqlite3";
}

function runHierarchyWrite<T>(
  dataSource: DataSource,
  operation: () => Promise<T>,
): Promise<T> {
  if (dataSource.options.type !== "better-sqlite3") {
    return operation();
  }

  const previous = sqliteHierarchyWriteTails.get(dataSource)
    ?? Promise.resolve();
  const current = previous.then(operation);
  const tail = current.then(
    () => undefined,
    () => undefined,
  );
  sqliteHierarchyWriteTails.set(dataSource, tail);

  return current.finally(() => {
    if (sqliteHierarchyWriteTails.get(dataSource) === tail) {
      sqliteHierarchyWriteTails.delete(dataSource);
    }
  });
}

async function requireOrganizationLock(
  manager: EntityManager,
  organizationId: string,
  lock: boolean,
): Promise<void> {
  const query = manager.createQueryBuilder()
    .select("organization.organizationId")
    .from(organizationEntityName, "organization")
    .where("organization.organizationId = :organizationId", { organizationId });
  if (lock) {
    query.setLock("pessimistic_write");
  }
  if (await query.getOne() === null) {
    throw tenantRecordNotFound();
  }
}

async function findScope(
  manager: EntityManager,
  organizationId: string,
  scopeNodeId: string,
  lock: boolean,
): Promise<ScopeNode | null> {
  const query = manager.createQueryBuilder()
    .select("scope")
    .from(scopeNodeEntityName, "scope")
    .where("scope.organizationId = :organizationId", { organizationId })
    .andWhere("scope.scopeNodeId = :scopeNodeId", { scopeNodeId });
  if (lock) {
    query.setLock("pessimistic_write");
  }
  const row = await query.getOne();
  return row === null ? null : scopeFromRow(row);
}

async function loadAncestry(
  manager: EntityManager,
  organizationId: string,
  lock: boolean,
): Promise<readonly ScopeAncestryRecord[]> {
  const query = manager.createQueryBuilder()
    .select("ancestry")
    .from(scopeAncestryEntityName, "ancestry")
    .where("ancestry.organizationId = :organizationId", { organizationId });
  if (lock) {
    query.setLock("pessimistic_write");
  }
  const rows = await query.getMany();
  return Object.freeze(rows.map((row) => Object.freeze({
    organizationId: row.organizationId as string,
    ancestorScopeNodeId: row.ancestorScopeNodeId as string,
    descendantScopeNodeId: row.descendantScopeNodeId as string,
    depth: row.depth as number,
  })));
}

function scopeInput(
  organizationId: string,
  input: CreateScopeInput,
): ScopeNode {
  return createScopeNode({
    organizationId,
    scopeNodeId: requireIdentifier(input.scopeNodeId),
    displayName: requireDisplayName(input.displayName),
    kind: input.kind,
    parentScopeNodeId: input.parentScopeNodeId === null
      ? null
      : requireIdentifier(input.parentScopeNodeId),
    state: input.state,
  });
}

function rolesFromRaw(value: unknown): readonly OrganizationRole[] {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  return Array.isArray(parsed) ? parsed as OrganizationRole[] : [];
}

async function managerCanManageScope(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  scopeNodeId: string,
): Promise<boolean> {
  const organizationId = requireTrustedOrganizationId(context);
  const targetId = requireIdentifier(scopeNodeId);
  if (context.principal.kind !== "principal") {
    return false;
  }

  const rows = await manager.createQueryBuilder()
    .select("membership.roles", "membership_roles")
    .addSelect("ancestry.depth", "ancestry_depth")
    .from(membershipEntityName, "membership")
    .innerJoin(
      scopeNodeEntityName,
      "target",
      "target.organizationId = membership.organizationId "
        + "AND target.scopeNodeId = :targetId",
      { targetId },
    )
    .leftJoin(
      membershipScopeAssignmentEntityName,
      "assignment",
      "assignment.organizationId = membership.organizationId "
        + "AND assignment.membershipId = membership.membershipId",
    )
    .leftJoin(
      scopeAncestryEntityName,
      "ancestry",
      "ancestry.organizationId = membership.organizationId "
        + "AND ancestry.ancestorScopeNodeId = assignment.scopeNodeId "
        + "AND ancestry.descendantScopeNodeId = target.scopeNodeId",
    )
    .where("membership.organizationId = :organizationId", { organizationId })
    .andWhere("membership.principalId = :principalId", {
      principalId: context.principal.principalId,
    })
    .andWhere("membership.state = :state", { state: "ACTIVE" })
    .getRawMany<{ membership_roles: unknown; ancestry_depth: unknown }>();

  return rows.some((row) => {
    const roles = rolesFromRaw(row.membership_roles);
    return roles.includes("ORG_ADMIN")
      || (roles.includes("MANAGER") && row.ancestry_depth !== null);
  });
}

export function createScopeHierarchyRepository(
  dataSource: DataSource,
): ScopeHierarchyRepository {
  const lock = shouldUsePessimisticLock(dataSource);

  return Object.freeze<ScopeHierarchyRepository>({
    async createScope(context, input) {
      const organizationId = requireTrustedOrganizationId(context);
      const scope = scopeInput(organizationId, input);
      return runHierarchyWrite(dataSource, async () => {
        try {
          return await dataSource.transaction(async (manager) => {
            await requireOrganizationLock(manager, organizationId, lock);
            const parent = scope.parentScopeNodeId === null
              ? null
              : await findScope(
                manager,
                organizationId,
                scope.parentScopeNodeId,
                lock,
              );
            const ancestry = await loadAncestry(manager, organizationId, lock);
            const plan = validateScopeCreateParent({
              organizationId,
              scopeNodeId: scope.scopeNodeId,
              parentScopeNodeId: scope.parentScopeNodeId,
              parent,
              ancestry,
            });

            await manager.getRepository(scopeNodeEntityName).insert(
              scope as unknown as ObjectLiteral,
            );
            await manager.getRepository(scopeAncestryEntityName).insert(
              plan.ancestry as readonly ObjectLiteral[],
            );
            return scope;
          });
        } catch (error) {
          return normalizeForeignKeyFailure(error);
        }
      });
    },

    async moveScope(context, scopeNodeId, newParentScopeNodeId) {
      const organizationId = requireTrustedOrganizationId(context);
      const movedScopeNodeId = requireIdentifier(scopeNodeId);
      const parentScopeNodeId = newParentScopeNodeId === null
        ? null
        : requireIdentifier(newParentScopeNodeId);
      return runHierarchyWrite(dataSource, () => (
        dataSource.transaction(async (manager) => {
          await requireOrganizationLock(manager, organizationId, lock);
          const scope = await findScope(
            manager,
            organizationId,
            movedScopeNodeId,
            lock,
          );
          if (scope === null) {
            throw tenantRecordNotFound();
          }
          const parent = parentScopeNodeId === null
            ? null
            : await findScope(
              manager,
              organizationId,
              parentScopeNodeId,
              lock,
            );
          const ancestry = await loadAncestry(manager, organizationId, lock);
          const plan = validateScopeMove({
            scope,
            newParentScopeNodeId: parentScopeNodeId,
            newParent: parent,
            ancestry,
          });
          if (plan.idempotent) {
            return scope;
          }

          const update = await manager.getRepository(scopeNodeEntityName).update({
            organizationId,
            scopeNodeId: movedScopeNodeId,
          }, { parentScopeNodeId });
          if (update.affected !== 1) {
            throw tenantRecordNotFound();
          }

          const subtreeIds = plan.subtree.map((entry) => entry.scopeNodeId);
          await manager.getRepository(scopeAncestryEntityName).delete({
            organizationId,
            descendantScopeNodeId: In(subtreeIds),
            ancestorScopeNodeId: Not(In(subtreeIds)),
          });

          const newRows = plan.newAncestors.flatMap((ancestor) => (
            plan.subtree.map((descendant) => ({
              organizationId,
              ancestorScopeNodeId: ancestor.scopeNodeId,
              descendantScopeNodeId: descendant.scopeNodeId,
              depth: ancestor.depth + descendant.depth + 1,
            }))
          ));
          if (newRows.length > 0) {
            await manager.getRepository(scopeAncestryEntityName).insert(newRows);
          }

          const reloaded = await findScope(
            manager,
            organizationId,
            movedScopeNodeId,
            false,
          );
          if (reloaded === null) {
            throw tenantRecordNotFound();
          }
          return reloaded;
        })
      ));
    },

    async managerCanManageScope(context, scopeNodeId) {
      return managerCanManageScope(dataSource.manager, context, scopeNodeId);
    },
  });
}
