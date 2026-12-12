import {
  StableError,
  type OrganizationMembership,
  type OrganizationOperationScope,
} from "@reserbase/core";
import type { EntityManager } from "typeorm";

import { membershipEntityName } from "../entities/membership.js";
import { membershipScopeAssignmentEntityName } from "../entities/membership-scope-assignment.js";
import { organizationEntityName } from "../entities/organization.js";
import { principalEntityName } from "../entities/principal.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { exactIdentityComparison } from "./exact-identity.js";
import { tenantRecordNotFound } from "./repository-errors.js";

export async function activeMemberships(
  manager: EntityManager,
  scope: OrganizationOperationScope,
) {
  if (scope.principal.kind !== "principal") return [];
  const organizationId = scope.organizationId;
  const principalId = scope.principal.principalId;
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const organization = manager.getRepository(organizationEntityName)
    .createQueryBuilder("organization")
    .where(exact("organization.organizationId", ":organizationId"), { organizationId })
    .andWhere({ state: "ACTIVE" });
  const memberships = manager.getRepository<OrganizationMembership>(membershipEntityName)
    .createQueryBuilder("membership")
    .innerJoin(principalEntityName, "principal", exact("principal.principalId", "membership.principalId"))
    .where(exact("membership.organizationId", ":organizationId"), { organizationId })
    .andWhere(exact("membership.principalId", ":principalId"), { principalId })
    .andWhere({ state: "ACTIVE" })
    .orderBy("membership.membershipId", "ASC");
  if (manager.connection.options.type !== "better-sqlite3") {
    organization.setLock("pessimistic_read");
    memberships.setLock("pessimistic_read");
  }
  return await organization.getOne() === null ? [] : memberships.getMany();
}

export async function requireLiveBookingParticipant(
  manager: EntityManager,
  scope: OrganizationOperationScope,
) {
  if (!await hasLiveOperationPermission(manager, scope, "reserbase.booking.create")) {
    throw new StableError("WAITLIST_PARTICIPANT_INELIGIBLE", "The waitlist participant can no longer book.");
  }
}

export async function hasLiveOperationPermission(manager: EntityManager, scope: OrganizationOperationScope, permissionId: string) {
  const memberships = await activeMemberships(manager, scope);
  return memberships.some(({ permissionIds }) => permissionIds.includes(permissionId));
}

export async function requireScopedOperationPermission(
  manager: EntityManager,
  scope: OrganizationOperationScope,
  permissionId: string,
  scopeNodeIds: readonly string[],
) {
  const memberships = (await activeMemberships(manager, scope))
    .filter(({ permissionIds }) => permissionIds.includes(permissionId));
  if (memberships.some(({ roles }) => roles.includes("ORG_ADMIN"))) return;
  const managerIds = memberships.filter(({ roles }) => roles.includes("MANAGER"))
    .map(({ membershipId }) => membershipId);
  if (!await coversLinkedScopes(manager, scope.organizationId, managerIds, scopeNodeIds)) {
    throw tenantRecordNotFound();
  }
}

export async function coversLinkedScopes(
  manager: EntityManager,
  organizationId: string,
  membershipIds: readonly string[],
  scopeNodeIds: readonly string[],
) {
  if (membershipIds.length === 0 || scopeNodeIds.length === 0) return false;
  const scopeIds = [...new Set(scopeNodeIds)];
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const covered = await manager.getRepository(membershipScopeAssignmentEntityName)
    .createQueryBuilder("assignment")
    .select("ancestry.descendantScopeNodeId", "scopeNodeId")
    .addSelect("assignment.membershipId", "membershipId")
    .distinct(true)
    .innerJoin(scopeAncestryEntityName, "ancestry", exact("ancestry.organizationId", "assignment.organizationId")
      + ` AND ${exact("ancestry.ancestorScopeNodeId", "assignment.scopeNodeId")}`)
    .innerJoin(scopeNodeEntityName, "ancestor", exact("ancestor.organizationId", "ancestry.organizationId")
      + ` AND ${exact("ancestor.scopeNodeId", "ancestry.ancestorScopeNodeId")}`)
    .innerJoin(scopeNodeEntityName, "descendant", exact("descendant.organizationId", "ancestry.organizationId")
      + ` AND ${exact("descendant.scopeNodeId", "ancestry.descendantScopeNodeId")}`)
    .where(exact("assignment.organizationId", ":organizationId"), { organizationId })
    .andWhere("assignment.membershipId IN (:...membershipIds)", { membershipIds })
    .andWhere("ancestry.descendantScopeNodeId IN (:...scopeIds)", { scopeIds })
    .getRawMany<{ scopeNodeId: string; membershipId: string }>();
  const exactScopeIds = new Set(covered.filter(({ membershipId }) => membershipIds.includes(membershipId))
    .map(({ scopeNodeId }) => scopeNodeId));
  return scopeIds.every((id) => exactScopeIds.has(id));
}
