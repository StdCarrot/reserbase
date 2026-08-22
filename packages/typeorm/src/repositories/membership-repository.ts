import {
  createOrganizationMembership,
  requireIdentifier,
  type CreateOrganizationMembershipInput,
  type OrganizationMembership,
  type OrganizationMembershipRepository,
  type UpdateOrganizationMembershipInput,
} from "@reserbase/core";
import type { DataSource, EntityManager, ObjectLiteral } from "typeorm";

import { membershipScopeAssignmentEntityName } from "../entities/membership-scope-assignment.js";
import { membershipEntityName } from "../entities/membership.js";
import { principalEntityName } from "../entities/principal.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import {
  normalizeForeignKeyFailure,
  requireDistinctIdentifiers,
  requireGlobalRelation,
  requireTenantRelations,
  tenantIdentity,
  tenantRecordNotFound,
} from "./repository-errors.js";
import { runDatabaseOperation, runInTransaction } from "./transaction.js";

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

export function createMembershipRepository(
  dataSource: DataSource,
): OrganizationMembershipRepository {
  return Object.freeze<OrganizationMembershipRepository>({
    async findById(context, id) {
      const where = tenantIdentity(context, id, "membershipId") as {
        organizationId: string;
        membershipId: string;
      };
      return runDatabaseOperation(
        dataSource,
        () => findMembership(dataSource.manager, where),
      );
    },
    async insert(context, input: CreateOrganizationMembershipInput) {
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
      try {
        return await runInTransaction(dataSource, async (manager) => {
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
    async update(context, id, input: UpdateOrganizationMembershipInput) {
      const where = tenantIdentity(context, id, "membershipId") as {
        organizationId: string;
        membershipId: string;
      };
      try {
        return await runInTransaction(dataSource, async (manager) => {
          const existing = await findMembership(manager, where);
          if (existing === null) {
            throw tenantRecordNotFound();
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
    async deactivate(context, id) {
      const where = tenantIdentity(context, id, "membershipId") as {
        organizationId: string;
        membershipId: string;
      };
      return runInTransaction(dataSource, async (manager) => {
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
