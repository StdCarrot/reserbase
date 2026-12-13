import {
  createOrganization,
  createOrganizationMembership,
  createPublicCursorQuery,
  createPublicPage,
  createScopeNode,
  requireCreatedOperationScope,
  requireIdentifier,
  type OrganizationMembership,
  type OrganizationOperationScope,
  type Organization,
  type PublicCurrentOrganizationRepository,
  type PublicCursorQuery,
  type PublicMembershipRepository,
  type PublicPage,
  type PublicScopeRepository,
  type PublicSystemOrganizationRepository,
  type ScopeNode,
  type SystemOperationScope,
} from "@reserbase/core";
import type {
  DataSource,
  EntityManager,
  ObjectLiteral,
  SelectQueryBuilder,
} from "typeorm";

import { membershipScopeAssignmentEntityName } from "../entities/membership-scope-assignment.js";
import { membershipEntityName } from "../entities/membership.js";
import { organizationEntityName } from "../entities/organization.js";
import { principalEntityName } from "../entities/principal.js";
import { principalSystemRoleEntityName } from "../entities/principal-system-role.js";
import { scopeAncestryEntityName } from "../entities/scope-ancestry.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import { exactIdentityComparison } from "./exact-identity.js";
import { runDatabaseOperation, runInTransaction } from "./transaction.js";
import { withinManagedMembership, withinManagerSubtree } from "./public-query-access.js";

export interface TypeOrmPublicTenancyRepositories {
  readonly systemOrganizations: PublicSystemOrganizationRepository;
  readonly currentOrganization: PublicCurrentOrganizationRepository;
  readonly scopes: PublicScopeRepository;
  readonly memberships: PublicMembershipRepository;
}

function requireInitialized(dataSource: DataSource): void {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
  }
}

function requireSystemScope(scope: SystemOperationScope): void {
  if (requireCreatedOperationScope(scope).kind !== "SYSTEM") {
    throw new TypeError("A system operation scope is required.");
  }
}

function organizationIdFromScope(scope: OrganizationOperationScope): string {
  const created = requireCreatedOperationScope(scope);
  if (created.kind !== "ORGANIZATION") {
    throw new TypeError("An organization operation scope is required.");
  }
  return created.organizationId;
}

function decodeIdentifierCursor(cursor: string | null): string | null {
  if (cursor === null) {
    return null;
  }
  const identifier = Buffer.from(cursor, "base64url").toString("utf8");
  if (Buffer.from(identifier, "utf8").toString("base64url") !== cursor) {
    throw new TypeError("Public cursor is not a canonical identifier cursor.");
  }
  return requireIdentifier(identifier);
}

function identifierCursor(identifier: string): string {
  return Buffer.from(identifier, "utf8").toString("base64url");
}

function boundedQuery(query: PublicCursorQuery) {
  const bounded = createPublicCursorQuery(query);
  return Object.freeze({
    cursorIdentifier: decodeIdentifierCursor(bounded.cursor),
    limit: bounded.limit,
  });
}

function pageFromRows<T>(
  rows: readonly T[],
  limit: number,
  identifier: (row: T) => string,
): PublicPage<T> {
  const hasNextPage = rows.length > limit;
  const items = rows.slice(0, limit);
  return createPublicPage({
    items,
    nextCursor: hasNextPage
      ? identifierCursor(identifier(items[items.length - 1] as T))
      : null,
  });
}

function applyCursor<Entity extends ObjectLiteral>(
  queryBuilder: SelectQueryBuilder<Entity>,
  alias: string,
  identifierProperty: string,
  cursorIdentifier: string | null,
) {
  if (cursorIdentifier !== null) {
    queryBuilder.andWhere(
      `${alias}.${identifierProperty} > :cursorIdentifier`,
      { cursorIdentifier },
    );
  }
  return queryBuilder;
}

function organizationFromRow(row: ObjectLiteral): Organization {
  return createOrganization(row as Organization);
}

function scopeFromRow(row: ObjectLiteral): ScopeNode {
  return createScopeNode(row as ScopeNode);
}

async function findMembership(
  manager: EntityManager,
  organizationId: string,
  membershipId: string,
  scope?: OrganizationOperationScope,
): Promise<OrganizationMembership | null> {
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const query = manager.createQueryBuilder()
    .select("membership")
    .addSelect("assignment.scopeNodeId", "assignment_scope_node_id")
    .from(membershipEntityName, "membership")
    .leftJoin(
      membershipScopeAssignmentEntityName,
      "assignment",
      `${exact("assignment.organizationId", "membership.organizationId")} AND ${exact("assignment.membershipId", "membership.membershipId")}`,
    )
    .where(exact("membership.organizationId", ":organizationId"), { organizationId })
    .andWhere(exact("membership.membershipId", ":membershipId"), { membershipId })
    .orderBy("assignment.scopeNodeId", "ASC");
  if (scope?.readAccess?.kind === "MANAGER_SUBTREE") {
    query.andWhere(withinManagedMembership(query, scope, "membership.organizationId", "membership.membershipId", "membership.roles"));
  }
  const result = await query.getRawAndEntities();
  const row = result.entities[0];
  if (row === undefined) {
    return null;
  }
  return createOrganizationMembership({
    membershipId: row.membershipId as string,
    organizationId: row.organizationId as string,
    principalId: row.principalId as string,
    roles: row.roles as OrganizationMembership["roles"],
    assignedScopeNodeIds: result.raw.flatMap((assignment) => (
      typeof assignment.assignment_scope_node_id === "string"
        ? [assignment.assignment_scope_node_id]
        : []
    )),
    permissionIds: row.permissionIds as OrganizationMembership["permissionIds"],
    state: row.state as OrganizationMembership["state"],
  });
}

export function hasExactSystemAdministrator(dataSource: DataSource, principalId: string): Promise<boolean> {
  const normalizedPrincipalId = requireIdentifier(principalId);
  const exact = (left: string, right: string) => exactIdentityComparison(dataSource, left, right);
  return runDatabaseOperation(dataSource, () => dataSource.getRepository(principalSystemRoleEntityName)
    .createQueryBuilder("systemRole")
    .innerJoin(principalEntityName, "principal", exact("principal.principalId", "systemRole.principalId"))
    .where(exact("systemRole.principalId", ":principalId"), { principalId: normalizedPrincipalId })
    .andWhere(exact("systemRole.role", ":role"), { role: "SYSTEM_ADMIN" }).getExists());
}

function createPublicSystemOrganizationRepository(
  dataSource: DataSource,
): PublicSystemOrganizationRepository {
  const organizations = dataSource.getRepository(organizationEntityName);
  return Object.freeze({
    async hasSystemAdministrator(principalId) {
      return hasExactSystemAdministrator(dataSource, principalId);
    },
    async list(scope, query) {
      requireSystemScope(scope);
      const bounded = boundedQuery(query);
      return runDatabaseOperation(dataSource, async () => {
        const queryBuilder = organizations.createQueryBuilder("organization");
        applyCursor(
          queryBuilder,
          "organization",
          "organizationId",
          bounded.cursorIdentifier,
        );
        const rows = await queryBuilder
          .orderBy("organization.organizationId", "ASC")
          .take(bounded.limit + 1)
          .getMany();
        return pageFromRows(
          rows.map(organizationFromRow),
          bounded.limit,
          (organization) => organization.organizationId,
        );
      });
    },
    async findById(scope, organizationId) {
      requireSystemScope(scope);
      const normalizedOrganizationId = requireIdentifier(organizationId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await organizations.findOneBy({
          organizationId: normalizedOrganizationId,
        });
        return row === null ? null : organizationFromRow(row);
      });
    },
  } satisfies PublicSystemOrganizationRepository);
}

function createPublicCurrentOrganizationRepository(
  dataSource: DataSource,
): PublicCurrentOrganizationRepository {
  const organizations = dataSource.getRepository(organizationEntityName);
  return Object.freeze({
    async findCurrent(scope) {
      const organizationId = organizationIdFromScope(scope);
      return runDatabaseOperation(dataSource, async () => {
        const row = await organizations.findOneBy({ organizationId });
        return row === null ? null : organizationFromRow(row);
      });
    },
  } satisfies PublicCurrentOrganizationRepository);
}

function createPublicScopeRepository(
  dataSource: DataSource,
): PublicScopeRepository {
  const scopes = dataSource.getRepository(scopeNodeEntityName);
  const exact = (left: string, right: string) => exactIdentityComparison(dataSource, left, right);
  return Object.freeze({
    async list(scope, query) {
      const organizationId = organizationIdFromScope(scope);
      const bounded = boundedQuery(query);
      return runDatabaseOperation(dataSource, async () => {
        const queryBuilder = scopes.createQueryBuilder("scope")
          .where(exact("scope.organizationId", ":organizationId"), { organizationId });
        queryBuilder.andWhere(withinManagerSubtree(queryBuilder, scope, "scope.organizationId", "scope.scopeNodeId"));
        applyCursor(
          queryBuilder,
          "scope",
          "scopeNodeId",
          bounded.cursorIdentifier,
        );
        const rows = await queryBuilder
          .orderBy("scope.scopeNodeId", "ASC")
          .take(bounded.limit + 1)
          .getMany();
        return pageFromRows(
          rows.map(scopeFromRow),
          bounded.limit,
          (item) => item.scopeNodeId,
        );
      });
    },
    async findById(scope, scopeNodeId) {
      const organizationId = organizationIdFromScope(scope);
      const normalizedScopeNodeId = requireIdentifier(scopeNodeId);
      return runDatabaseOperation(dataSource, async () => {
        const builder = scopes.createQueryBuilder("scope")
          .where(exact("scope.organizationId", ":organizationId"), { organizationId })
          .andWhere(exact("scope.scopeNodeId", ":scopeNodeId"), { scopeNodeId: normalizedScopeNodeId });
        const row = await builder.andWhere(withinManagerSubtree(builder, scope, "scope.organizationId", "scope.scopeNodeId")).getOne();
        return row === null ? null : scopeFromRow(row);
      });
    },
    async listDescendantIds(scope, ancestorScopeNodeIds) {
      const organizationId = organizationIdFromScope(scope);
      if (!Array.isArray(ancestorScopeNodeIds)) {
        throw new TypeError("Ancestor scope identifiers must be an array.");
      }
      const ancestorIds = ancestorScopeNodeIds.map(requireIdentifier);
      if (ancestorIds.length === 0) {
        return Object.freeze([]);
      }
      return runDatabaseOperation(dataSource, async () => {
        const rows = await dataSource.getRepository(scopeAncestryEntityName)
          .createQueryBuilder("ancestry")
          .select(
            "ancestry.descendantScopeNodeId",
            "descendantScopeNodeId",
          )
          .distinct(true)
          .where("ancestry.organizationId = :organizationId", { organizationId })
          .andWhere("ancestry.ancestorScopeNodeId IN (:...ancestorIds)", {
            ancestorIds,
          })
          .orderBy("ancestry.descendantScopeNodeId", "ASC")
          .getRawMany<{ descendantScopeNodeId: string }>();
        return Object.freeze(rows.map(({ descendantScopeNodeId }) => (
          requireIdentifier(descendantScopeNodeId)
        )));
      });
    },
  } satisfies PublicScopeRepository);
}

function createPublicMembershipRepository(
  dataSource: DataSource,
): PublicMembershipRepository {
  const memberships = dataSource.getRepository(membershipEntityName);
  const exact = (left: string, right: string) => exactIdentityComparison(dataSource, left, right);
  return Object.freeze({
    async list(scope, query) {
      const organizationId = organizationIdFromScope(scope);
      const bounded = boundedQuery(query);
      const isolation = dataSource.options.type === "better-sqlite3" ? undefined : "REPEATABLE READ";
      return runInTransaction(dataSource, async (manager) => {
        const queryBuilder = manager.getRepository<OrganizationMembership>(membershipEntityName).createQueryBuilder("membership")
          .where(exact("membership.organizationId", ":organizationId"), {
            organizationId,
          });
        if (scope.readAccess?.kind === "MANAGER_SUBTREE") {
          queryBuilder.andWhere(withinManagedMembership(queryBuilder, scope,
            "membership.organizationId", "membership.membershipId", "membership.roles"));
        }
        applyCursor(
          queryBuilder,
          "membership",
          "membershipId",
          bounded.cursorIdentifier,
        );
        const rows = await queryBuilder
          .orderBy("membership.membershipId", "ASC")
          .take(bounded.limit + 1)
          .getMany();
        const loaded: OrganizationMembership[] = [];
        for (const row of rows) {
          const membership = await findMembership(
            manager,
            organizationId,
            row.membershipId,
            scope,
          );
          if (membership !== null) {
            loaded.push(membership);
          }
        }
        return pageFromRows(
          loaded,
          bounded.limit,
          (membership) => membership.membershipId,
        );
      }, isolation);
    },
    async findById(scope, membershipId) {
      const organizationId = organizationIdFromScope(scope);
      const normalizedMembershipId = requireIdentifier(membershipId);
      return runDatabaseOperation(dataSource, () => findMembership(dataSource.manager, organizationId, normalizedMembershipId, scope));
    },
    async findByPrincipalId(scope, principalId) {
      const organizationId = organizationIdFromScope(scope);
      const normalizedPrincipalId = requireIdentifier(principalId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await memberships.createQueryBuilder("membership")
          .where(exact("membership.organizationId", ":organizationId"), {
            organizationId,
          })
          .andWhere(exact("membership.principalId", ":principalId"), {
            principalId: normalizedPrincipalId,
          })
          .orderBy("membership.membershipId", "ASC")
          .getOne();
        return row === null
          ? null
          : findMembership(
              dataSource.manager,
              organizationId,
              row.membershipId as string,
            );
      });
    },
  } satisfies PublicMembershipRepository);
}

export function createTypeOrmPublicTenancyRepositories(
  dataSource: DataSource,
): TypeOrmPublicTenancyRepositories {
  requireInitialized(dataSource);
  let systemOrganizations: PublicSystemOrganizationRepository | undefined;
  let currentOrganization: PublicCurrentOrganizationRepository | undefined;
  let scopes: PublicScopeRepository | undefined;
  let memberships: PublicMembershipRepository | undefined;
  return Object.freeze<TypeOrmPublicTenancyRepositories>({
    get systemOrganizations() {
      systemOrganizations ??= createPublicSystemOrganizationRepository(
        dataSource,
      );
      return systemOrganizations;
    },
    get currentOrganization() {
      currentOrganization ??= createPublicCurrentOrganizationRepository(
        dataSource,
      );
      return currentOrganization;
    },
    get scopes() {
      scopes ??= createPublicScopeRepository(dataSource);
      return scopes;
    },
    get memberships() {
      memberships ??= createPublicMembershipRepository(dataSource);
      return memberships;
    },
  });
}
