import {
  StableError,
  createScopeNode,
  requireDisplayName,
  requireIdentifier,
  requireTrustedOrganizationId,
  validateScopeCreateParent,
  validateScopeMove,
  type CreateScopeInput,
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
import { principalEntityName } from "../entities/principal.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { exactIdentityComparison } from "./exact-identity.js";
import {
  normalizeForeignKeyFailure,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { scopeFromRow } from "./scope-repository.js";
import { repositoryTransactionAccess } from "./transaction.js";

function shouldUsePessimisticLock(dataSource: DataSource): boolean {
  return dataSource.options.type !== "better-sqlite3";
}

export async function requireOrganizationLock(
  manager: EntityManager,
  organizationId: string,
  lock: boolean,
  active = false,
): Promise<void> {
  const query = manager.createQueryBuilder()
    .select("organization.organizationId")
    .from(organizationEntityName, "organization")
    .where(exactIdentityComparison(manager.connection, "organization.organizationId", ":organizationId"), { organizationId });
  if (active) query.andWhere("organization.state = :state", { state: "ACTIVE" });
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
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const query = manager.createQueryBuilder()
    .select("scope")
    .from(scopeNodeEntityName, "scope")
    .where(exact("scope.organizationId", ":organizationId"), { organizationId })
    .andWhere(exact("scope.scopeNodeId", ":scopeNodeId"), { scopeNodeId });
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
    .where(exactIdentityComparison(manager.connection, "ancestry.organizationId", ":organizationId"), { organizationId });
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

function stringsFromRaw(value: unknown): readonly string[] {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
}

async function managerCanManageScope(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  scopeNodeId: string | null,
  permissionId?: string,
): Promise<boolean> {
  const organizationId = requireTrustedOrganizationId(context);
  const targetId = scopeNodeId === null ? null : requireIdentifier(scopeNodeId);
  if (context.principal.kind !== "principal") {
    return false;
  }
  if (permissionId !== undefined && !context.permissions.some((grant) => grant.permissionId === permissionId)) {
    return false;
  }

  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const rows = await manager.createQueryBuilder()
    .select("membership.roles", "membership_roles")
    .addSelect("membership.permissionIds", "membership_permissions")
    .addSelect("ancestry.depth", "ancestry_depth")
    .addSelect("target.scopeNodeId", "target_scope_node_id")
    .from(membershipEntityName, "membership")
    .innerJoin(principalEntityName, "principal", exact("principal.principalId", "membership.principalId"))
    .leftJoin(
      scopeNodeEntityName,
      "target",
      `${exact("target.organizationId", "membership.organizationId")} AND ${exact("target.scopeNodeId", ":targetId")}`,
      { targetId },
    )
    .leftJoin(
      membershipScopeAssignmentEntityName,
      "assignment",
      `${exact("assignment.organizationId", "membership.organizationId")} AND ${exact("assignment.membershipId", "membership.membershipId")}`,
    )
    .leftJoin(
      scopeNodeEntityName,
      "ancestor",
      `${exact("ancestor.organizationId", "assignment.organizationId")} AND ${exact("ancestor.scopeNodeId", "assignment.scopeNodeId")}`,
    )
    .leftJoin(
      scopeAncestryEntityName,
      "ancestry",
      `${exact("ancestry.organizationId", "membership.organizationId")}
        AND ${exact("ancestry.ancestorScopeNodeId", "ancestor.scopeNodeId")}
        AND ${exact("ancestry.descendantScopeNodeId", "target.scopeNodeId")}`,
    )
    .where(exact("membership.organizationId", ":organizationId"), { organizationId })
    .andWhere(exact("membership.principalId", ":principalId"), {
      principalId: context.principal.principalId,
    })
    .andWhere("membership.state = :state", { state: "ACTIVE" })
    .getRawMany<{
      membership_roles: unknown; membership_permissions: unknown; ancestry_depth: unknown;
      target_scope_node_id: unknown;
    }>();

  return rows.some((row) => {
    if ((targetId !== null && row.target_scope_node_id !== targetId)
      || (permissionId !== undefined && !stringsFromRaw(row.membership_permissions).includes(permissionId))) {
      return false;
    }
    const roles = stringsFromRaw(row.membership_roles);
    return roles.includes("ORG_ADMIN")
      || (targetId !== null && roles.includes("MANAGER") && row.ancestry_depth != null);
  });
}

export function createScopeHierarchyRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): ScopeHierarchyRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);
  const lock = shouldUsePessimisticLock(dataSource);

  return Object.freeze<ScopeHierarchyRepository>({
    async createScope(context, input, authorize = false) {
      const organizationId = requireTrustedOrganizationId(context);
      const scope = scopeInput(organizationId, input);
      try {
        return await access.write(async (manager) => {
          await requireOrganizationLock(manager, organizationId, lock, authorize);
          if (authorize && !await managerCanManageScope(manager, context, scope.parentScopeNodeId, "reserbase.scope.manage")) {
            throw new StableError("AUTHORIZATION_DENIED", "The scope creation is not authorized.");
          }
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
    },

    async moveScope(context, scopeNodeId, newParentScopeNodeId, authorize = false) {
      const organizationId = requireTrustedOrganizationId(context);
      const movedScopeNodeId = requireIdentifier(scopeNodeId);
      const parentScopeNodeId = newParentScopeNodeId === null
        ? null
        : requireIdentifier(newParentScopeNodeId);
      return access.write(async (manager) => {
        await requireOrganizationLock(manager, organizationId, lock, authorize);
        if (authorize && (!await managerCanManageScope(manager, context, movedScopeNodeId, "reserbase.scope.manage")
          || !await managerCanManageScope(manager, context, parentScopeNodeId, "reserbase.scope.manage"))) {
          throw new StableError("AUTHORIZATION_DENIED", "The scope move is not authorized.");
        }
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
      });
    },

    async managerCanManageScope(context, scopeNodeId) {
      return access.read((manager) => managerCanManageScope(manager, context, scopeNodeId));
    },
  });
}
