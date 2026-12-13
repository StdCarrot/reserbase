import type { OrganizationOperationScope } from "@reserbase/core";
import type { ObjectLiteral, SelectQueryBuilder } from "typeorm";

import { membershipEntityName } from "../entities/membership.js";
import { membershipScopeAssignmentEntityName } from "../entities/membership-scope-assignment.js";
import { organizationEntityName } from "../entities/organization.js";
import { principalEntityName } from "../entities/principal.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { exactIdentityComparison } from "./exact-identity.js";

export function jsonArrayIncludes<Row extends ObjectLiteral>(
  builder: SelectQueryBuilder<Row>, column: string, parameter: string, value: string,
): string {
  const dialect = builder.connection.options.type;
  if (dialect === "postgres" || dialect === "mysql") {
    builder.setParameter(parameter, JSON.stringify([value]));
    return dialect === "postgres"
      ? `CAST(${column} AS jsonb) @> CAST(:${parameter} AS jsonb)`
      : `JSON_CONTAINS(${column}, :${parameter})`;
  }
  builder.setParameter(parameter, value);
  return `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = :${parameter})`;
}

function liveReadMembership<Row extends ObjectLiteral>(
  query: SelectQueryBuilder<Row>, organizationColumn: string, organizationId: string,
  principalId: string, permissionId: string,
) {
  const exact = (left: string, right: string) => exactIdentityComparison(query.connection, left, right);
  const selectedMembership = query.subQuery().select("scopeCandidate.membershipId")
    .from(membershipEntityName, "scopeCandidate")
    .where(exact("scopeCandidate.organizationId", "scopeActor.organizationId"))
    .andWhere(exact("scopeCandidate.principalId", "scopeActor.principalId"))
    .orderBy("scopeCandidate.membershipId", "ASC").limit(1);
  return query.subQuery().select("1")
    .from(membershipEntityName, "scopeActor")
    .innerJoin(organizationEntityName, "scopeOrganization",
      `${exact("scopeOrganization.organizationId", "scopeActor.organizationId")} AND scopeOrganization.state = 'ACTIVE'`)
    .innerJoin(principalEntityName, "scopePrincipal", exact("scopePrincipal.principalId", "scopeActor.principalId"))
    .where(exact("scopeActor.organizationId", organizationColumn))
    .andWhere(exact("scopeActor.organizationId", ":scopeActorOrganizationId"), { scopeActorOrganizationId: organizationId })
    .andWhere(exact("scopeActor.principalId", ":scopeActorPrincipalId"), { scopeActorPrincipalId: principalId })
    .andWhere(exact("scopeActor.membershipId", selectedMembership.getQuery()))
    .andWhere("scopeActor.state = 'ACTIVE'")
    .andWhere(jsonArrayIncludes(query, "scopeActor.permissionIds", "scopeActorPermission", permissionId));
}

export function hasLinkedCatalogMembership<Row extends ObjectLiteral>(
  query: SelectQueryBuilder<Row>, scope: OrganizationOperationScope, organizationColumn: string,
): string {
  if (scope.principal.kind !== "principal") return "1 = 0";
  const actor = liveReadMembership(query, organizationColumn, scope.organizationId, scope.principal.principalId, "reserbase.catalog.read");
  query.setParameters(actor.getParameters());
  return `EXISTS ${actor.getQuery()}`;
}

export function withinManagerSubtree<Row extends ObjectLiteral>(
  query: SelectQueryBuilder<Row>, scope: OrganizationOperationScope,
  organizationColumn: string, scopeColumn: string,
): string {
  if (scope.readAccess?.kind !== "MANAGER_SUBTREE") return "1 = 1";
  if (scope.principal.kind !== "principal") return "1 = 0";
  const exact = (left: string, right: string) => exactIdentityComparison(query.connection, left, right);
  const actor = liveReadMembership(query, organizationColumn, scope.organizationId, scope.principal.principalId, scope.readAccess.permissionId)
    .innerJoin(membershipScopeAssignmentEntityName, "scopeGrant",
      `${exact("scopeGrant.organizationId", "scopeActor.organizationId")} AND ${exact("scopeGrant.membershipId", "scopeActor.membershipId")}`)
    .innerJoin(scopeAncestryEntityName, "scopeCoverage",
      `${exact("scopeCoverage.organizationId", "scopeGrant.organizationId")} AND ${exact("scopeCoverage.ancestorScopeNodeId", "scopeGrant.scopeNodeId")}`)
    .innerJoin(scopeNodeEntityName, "scopeAncestor",
      `${exact("scopeAncestor.organizationId", "scopeCoverage.organizationId")} AND ${exact("scopeAncestor.scopeNodeId", "scopeCoverage.ancestorScopeNodeId")}`)
    .innerJoin(scopeNodeEntityName, "scopeDescendant",
      `${exact("scopeDescendant.organizationId", "scopeCoverage.organizationId")} AND ${exact("scopeDescendant.scopeNodeId", "scopeCoverage.descendantScopeNodeId")}`)
    .andWhere(exact("scopeCoverage.descendantScopeNodeId", scopeColumn))
    .andWhere(jsonArrayIncludes(query, "scopeActor.roles", "scopeManagerRole", "MANAGER"));
  query.setParameters(actor.getParameters());
  return `EXISTS ${actor.getQuery()}`;
}

export function withinManagedMembership<Row extends ObjectLiteral>(
  query: SelectQueryBuilder<Row>, scope: OrganizationOperationScope,
  organizationColumn: string, membershipColumn: string, rolesColumn: string,
): string {
  const exact = (left: string, right: string) => exactIdentityComparison(query.connection, left, right);
  const assigned = query.subQuery().select("1").from(membershipScopeAssignmentEntityName, "targetGrant")
    .where(exact("targetGrant.organizationId", organizationColumn))
    .andWhere(exact("targetGrant.membershipId", membershipColumn));
  const within = withinManagerSubtree(query, scope, "targetGrant.organizationId", "targetGrant.scopeNodeId");
  const adminRole = jsonArrayIncludes(query, rolesColumn, "targetAdminRole", "ORG_ADMIN");
  return `NOT (${adminRole}) AND EXISTS ${assigned.getQuery()} AND NOT EXISTS ${assigned.andWhere(`NOT (${within})`).getQuery()}`;
}
