import type { OrganizationOperationScope } from "@reserbase/core";
import type { ObjectLiteral, SelectQueryBuilder } from "typeorm";

import { membershipEntityName } from "../entities/membership.js";
import { membershipScopeAssignmentEntityName } from "../entities/membership-scope-assignment.js";
import { organizationEntityName } from "../entities/organization.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";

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

export function withinManagerSubtree<Row extends ObjectLiteral>(
  query: SelectQueryBuilder<Row>, scope: OrganizationOperationScope,
  organizationColumn: string, scopeColumn: string,
): string {
  if (scope.readAccess?.kind !== "MANAGER_SUBTREE") return "1 = 1";
  if (scope.principal.kind !== "principal") return "1 = 0";
  const actor = query.subQuery().select("1")
    .from(membershipEntityName, "scopeActor")
    .innerJoin(organizationEntityName, "scopeOrganization",
      "scopeOrganization.organizationId = scopeActor.organizationId AND scopeOrganization.state = 'ACTIVE'")
    .innerJoin(membershipScopeAssignmentEntityName, "scopeGrant",
      "scopeGrant.organizationId = scopeActor.organizationId AND scopeGrant.membershipId = scopeActor.membershipId")
    .innerJoin(scopeAncestryEntityName, "scopeCoverage",
      "scopeCoverage.organizationId = scopeGrant.organizationId AND scopeCoverage.ancestorScopeNodeId = scopeGrant.scopeNodeId")
    .where(`scopeActor.organizationId = ${organizationColumn}`)
    .andWhere(`scopeCoverage.descendantScopeNodeId = ${scopeColumn}`)
    .andWhere("scopeActor.principalId = :scopeActorPrincipalId AND scopeActor.state = 'ACTIVE'", {
      scopeActorPrincipalId: scope.principal.principalId,
    })
    .andWhere(jsonArrayIncludes(query, "scopeActor.roles", "scopeManagerRole", "MANAGER"))
    .andWhere(jsonArrayIncludes(query, "scopeActor.permissionIds", "scopeActorPermission", scope.readAccess.permissionId));
  query.setParameters(actor.getParameters());
  return `EXISTS ${actor.getQuery()}`;
}

export function withinManagedMembership<Row extends ObjectLiteral>(
  query: SelectQueryBuilder<Row>, scope: OrganizationOperationScope,
  organizationColumn: string, membershipColumn: string, rolesColumn: string,
): string {
  const assigned = query.subQuery().select("1").from(membershipScopeAssignmentEntityName, "targetGrant")
    .where(`targetGrant.organizationId = ${organizationColumn}`)
    .andWhere(`targetGrant.membershipId = ${membershipColumn}`);
  const within = withinManagerSubtree(query, scope, "targetGrant.organizationId", "targetGrant.scopeNodeId");
  const adminRole = jsonArrayIncludes(query, rolesColumn, "targetAdminRole", "ORG_ADMIN");
  return `NOT (${adminRole}) AND EXISTS ${assigned.getQuery()} AND NOT EXISTS ${assigned.andWhere(`NOT (${within})`).getQuery()}`;
}
