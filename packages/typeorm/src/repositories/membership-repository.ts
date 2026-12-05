import {
  StableError,
  createOrganizationMembership,
  createPublicPermission,
  isPublicPermissionId,
  requireIdentifier,
  type CreateOrganizationMembershipInput,
  type OrganizationMembership,
  type OrganizationMembershipRepository,
  type TrustedOrganizationContext,
  type UpdateOrganizationMembershipInput,
} from "@reserbase/core";
import { In, type DataSource, type EntityManager, type ObjectLiteral } from "typeorm";

import { membershipScopeAssignmentEntityName } from "../entities/membership-scope-assignment.js";
import { membershipEntityName } from "../entities/membership.js";
import { principalEntityName } from "../entities/principal.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { requireOrganizationLock } from "./scope-hierarchy-repository.js";
import {
  normalizeForeignKeyFailure,
  requireDistinctIdentifiers,
  requireGlobalRelation,
  requireTenantRelations,
  tenantIdentity,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { repositoryTransactionAccess } from "./transaction.js";

async function findMembership(
  manager: EntityManager,
  where: Readonly<{ organizationId: string; membershipId: string }>,
): Promise<OrganizationMembership | null> {
  const result = await manager.createQueryBuilder()
    .select("membership")
    .addSelect("assignment.scopeNodeId", "assignment_scope_node_id")
    .from(membershipEntityName, "membership")
    .leftJoin(
      membershipScopeAssignmentEntityName,
      "assignment",
      "assignment.organizationId = membership.organizationId "
        + "AND assignment.membershipId = membership.membershipId",
    )
    .where("membership.organizationId = :organizationId", where)
    .andWhere("membership.membershipId = :membershipId", where)
    .orderBy("assignment.scopeNodeId", "ASC")
    .getRawAndEntities();
  const row = result.entities[0];
  if (row === undefined) {
    return null;
  }
  return createOrganizationMembership({
    membershipId: row.membershipId as string,
    organizationId: row.organizationId as string,
    principalId: row.principalId as string,
    roles: row.roles as OrganizationMembership["roles"],
    assignedScopeNodeIds: result.raw.flatMap((raw) => (
      typeof raw.assignment_scope_node_id === "string"
        ? [raw.assignment_scope_node_id]
        : []
    )),
    permissionIds: row.permissionIds as OrganizationMembership["permissionIds"],
    state: row.state as OrganizationMembership["state"],
  });
}

async function validateRelations(
  manager: EntityManager,
  membership: OrganizationMembership,
): Promise<void> {
  await requireGlobalRelation(
    manager,
    principalEntityName,
    "principalId",
    membership.principalId,
  );
  await requireTenantRelations(
    manager,
    scopeNodeEntityName,
    membership.organizationId,
    "scopeNodeId",
    membership.assignedScopeNodeIds,
  );
}

async function replaceAssignments(
  manager: EntityManager,
  membership: OrganizationMembership,
): Promise<void> {
  const repository = manager.getRepository(membershipScopeAssignmentEntityName);
  await repository.delete({
    organizationId: membership.organizationId,
    membershipId: membership.membershipId,
  });
  if (membership.assignedScopeNodeIds.length > 0) {
    await repository.insert(membership.assignedScopeNodeIds.map((scopeNodeId) => ({
      organizationId: membership.organizationId,
      membershipId: membership.membershipId,
      scopeNodeId,
    })));
  }
}

async function authorizeMembershipChange(
  manager: EntityManager,
  context: TrustedOrganizationContext,
  before: OrganizationMembership | null,
  after: OrganizationMembership | null,
) {
  if (context.principal.kind !== "principal") throw membershipDenial();
  const { organizationId } = context;
  const actor = await manager.getRepository(membershipEntityName).findOneBy({
    organizationId, principalId: context.principal.principalId, state: "ACTIVE",
  });
  const current = typeof actor?.membershipId === "string"
    ? await findMembership(manager, { organizationId, membershipId: actor.membershipId })
    : null;
  const permissions = new Set(context.permissions.map(({ permissionId }) => permissionId));
  if (!current?.permissionIds.includes("reserbase.membership.manage") || !permissions.has("reserbase.membership.manage")) throw membershipDenial();
  if (current.roles.includes("ORG_ADMIN")) return;
  if (after?.roles.includes("EMPLOYEE") && !before?.roles.includes("EMPLOYEE")) throw membershipDenial();
  const targets = [before, after].filter((membership) => membership !== null);
  if (!current.roles.includes("MANAGER") || targets.some((target) => (
    target.roles.includes("ORG_ADMIN")
    || target.assignedScopeNodeIds.length === 0
    || target.permissionIds.some((permission) => isPublicPermissionId(permission)
      && (!permissions.has(permission) || !current.permissionIds.includes(permission)))
  ))) throw membershipDenial();
  const scopes = [...new Set(targets.flatMap((target) => target.assignedScopeNodeIds))];
  const ancestry = await manager.getRepository(scopeAncestryEntityName).findBy({
    organizationId,
    ancestorScopeNodeId: In([...current.assignedScopeNodeIds]),
    descendantScopeNodeId: In(scopes),
  });
  if (new Set(ancestry.map(({ descendantScopeNodeId }) => descendantScopeNodeId)).size !== scopes.length) {
    throw membershipDenial();
  }
}

function membershipDenial() {
  return new StableError("AUTHORIZATION_DENIED", "The membership change is not authorized.");
}

export function createMembershipRepository(
  dataSource: DataSource,
  suppliedManager?: EntityManager,
): OrganizationMembershipRepository {
  const access = repositoryTransactionAccess(dataSource, suppliedManager);
  const lock = dataSource.options.type !== "better-sqlite3";
  return Object.freeze<OrganizationMembershipRepository>({
    async findById(context, id) {
      const where = tenantIdentity(context, id, "membershipId") as {
        organizationId: string;
        membershipId: string;
      };
      return access.read((manager) => findMembership(manager, where));
    },
    async insert(context, input: CreateOrganizationMembershipInput, authorize = false) {
      const identity = tenantIdentity(
        context,
        input.membershipId,
        "membershipId",
      );
      const membership = createOrganizationMembership({
        ...identity,
        principalId: requireIdentifier(input.principalId),
        roles: input.roles,
        assignedScopeNodeIds: requireDistinctIdentifiers(
          input.assignedScopeNodeIds,
          "assignedScopeNodeIds",
        ),
        permissionIds: input.permissionIds,
        state: input.state,
      } as OrganizationMembership);
      if (authorize) membership.permissionIds.forEach(createPublicPermission);
      try {
        return await access.write(async (manager) => {
          await requireOrganizationLock(manager, membership.organizationId, lock, authorize);
          if (authorize) await authorizeMembershipChange(manager, context, null, membership);
          await validateRelations(manager, membership);
          await manager.getRepository(membershipEntityName).insert({
            organizationId: membership.organizationId,
            membershipId: membership.membershipId,
            principalId: membership.principalId,
            roles: membership.roles,
            permissionIds: membership.permissionIds,
            state: membership.state,
          } as ObjectLiteral);
          await replaceAssignments(manager, membership);
          return membership;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async update(context, id, input: UpdateOrganizationMembershipInput, authorize = false) {
      const where = tenantIdentity(context, id, "membershipId") as {
        organizationId: string;
        membershipId: string;
      };
      try {
        return await access.write(async (manager) => {
          await requireOrganizationLock(manager, where.organizationId, lock, authorize);
          const existing = await findMembership(manager, where);
          if (existing === null) {
            throw authorize ? membershipDenial() : tenantRecordNotFound();
          }
          const updated = createOrganizationMembership({
            ...existing,
            roles: input.roles,
            assignedScopeNodeIds: requireDistinctIdentifiers(
              input.assignedScopeNodeIds,
              "assignedScopeNodeIds",
            ),
            permissionIds: input.permissionIds,
          });
          if (authorize) {
            updated.permissionIds.forEach(createPublicPermission);
            await authorizeMembershipChange(manager, context, existing, updated);
          }
          await validateRelations(manager, updated);
          const result = await manager.getRepository(membershipEntityName).update(
            where,
            {
              roles: updated.roles,
              permissionIds: updated.permissionIds,
            },
          );
          if (result.affected !== 1) {
            throw tenantRecordNotFound();
          }
          await replaceAssignments(manager, updated);
          const reloaded = await findMembership(manager, where);
          if (reloaded === null) {
            throw tenantRecordNotFound();
          }
          return reloaded;
        });
      } catch (error) {
        return normalizeForeignKeyFailure(error);
      }
    },
    async deactivate(context, id, authorize = false) {
      const where = tenantIdentity(context, id, "membershipId") as {
        organizationId: string;
        membershipId: string;
      };
      return access.write(async (manager) => {
        await requireOrganizationLock(manager, where.organizationId, lock, authorize);
        if (authorize) {
          const existing = await findMembership(manager, where);
          if (existing === null) throw membershipDenial();
          await authorizeMembershipChange(manager, context, existing, null);
        }
        const result = await manager.getRepository(membershipEntityName).update(
          where,
          { state: "INACTIVE" },
        );
        if (result.affected !== 1) {
          throw tenantRecordNotFound();
        }
        const membership = await findMembership(manager, where);
        if (membership === null) {
          throw tenantRecordNotFound();
        }
        return membership;
      });
    },
  });
}
