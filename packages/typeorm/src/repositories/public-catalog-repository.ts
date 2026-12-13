import {
  createPublicCursorQuery,
  createPublicPage,
  createResource,
  createResourcePool,
  createService,
  createServiceOffering,
  requireCreatedOperationScope,
  requireIdentifier,
  type OrganizationOperationScope,
  type PublicCatalogRepository,
  type PublicCursorQuery,
  type PublicPage,
  type Resource,
  type ResourcePool,
  type Service,
  type ServiceOffering,
  type TenantResource,
} from "@reserbase/core";
import type {
  DataSource,
  EntityManager,
  ObjectLiteral,
  SelectQueryBuilder,
} from "typeorm";

import { resourcePoolEntityName } from "../entities/resource-pool.js";
import { resourcePoolMembershipEntityName } from "../entities/resource-pool-membership.js";
import { resourceRequirementEntityName } from "../entities/resource-requirement.js";
import { resourceRequirementEligibilityEntityName } from "../entities/resource-requirement-eligibility.js";
import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import { scopeNodeEntityName } from "../entities/scope-node.js";
import {
  resourceEntityName,
  type ResourceRecord,
} from "../entities/resource.js";
import {
  serviceOfferingEntityName,
  type ServiceOfferingRecord,
} from "../entities/service-offering.js";
import { serviceEntityName } from "../entities/service.js";
import { exactIdentityComparison } from "./exact-identity.js";
import { applyActiveOfferingAudience, applyInviteOnlyOfferingAudience } from "./offering-invitations.js";
import { hasLinkedCatalogMembership, withinManagerSubtree } from "./public-query-access.js";
import { runDatabaseOperation, runInTransaction } from "./transaction.js";

function requireInitialized(dataSource: DataSource): void {
  if (!dataSource.isInitialized) {
    throw new TypeError("The supplied DataSource must be initialized.");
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

function resourceFromRow(row: ResourceRecord): Resource {
  return createResource({
    organizationId: row.organizationId,
    resourceId: row.resourceId,
    primaryScopeNodeId: row.primaryScopeNodeId,
    displayName: row.displayName,
    capacity: row.capacityState === "VALUE"
      ? { state: "VALUE", value: row.capacityValue as number }
      : { state: "UNLIMITED" },
    ownership: row.ownerKind === "PRINCIPAL"
      ? { kind: "PRINCIPAL", principalId: row.ownerPrincipalId as string }
      : { kind: "ORGANIZATION" },
    state: row.state,
  });
}

async function findResource(
  manager: EntityManager,
  scope: OrganizationOperationScope,
  resourceId: string,
): Promise<TenantResource | null> {
  const exact = (left: string, right: string) => exactIdentityComparison(manager.connection, left, right);
  const builder = manager.createQueryBuilder()
    .select("resource")
    .addSelect("assignment.scopeNodeId", "assignment_scope_node_id")
    .from(resourceEntityName, "resource")
    .leftJoin(
      resourceScopeAssignmentEntityName,
      "assignment",
      `${exact("assignment.organizationId", "resource.organizationId")} AND ${exact("assignment.resourceId", "resource.resourceId")}`,
    )
    .where(exact("resource.organizationId", ":organizationId"), { organizationId: scope.organizationId })
    .andWhere(exact("resource.resourceId", ":resourceId"), { resourceId })
    .orderBy("assignment.scopeNodeId", "ASC");
  const result = await restrictCatalogQuery(builder, scope, "resource").getRawAndEntities();
  const row = result.entities[0];
  if (row === undefined) {
    return null;
  }
  return Object.freeze({
    ...resourceFromRow(row as ResourceRecord),
    additionalScopeNodeIds: Object.freeze(result.raw.flatMap((assignment) => (
      typeof assignment.assignment_scope_node_id === "string"
        ? [assignment.assignment_scope_node_id]
        : []
    ))),
  });
}

function resourcePoolFromRow(row: ObjectLiteral): ResourcePool {
  return createResourcePool(row as ResourcePool);
}

function serviceFromRow(row: ObjectLiteral): Service {
  return createService(row as Service);
}

function offeringFromRow(row: ServiceOfferingRecord): ServiceOffering {
  return createServiceOffering({
    organizationId: row.organizationId,
    serviceOfferingId: row.serviceOfferingId,
    serviceId: row.serviceId,
    scopeNodeId: row.scopeNodeId,
    displayName: row.displayName,
    inventoryMode: row.inventoryMode,
    ownership: row.ownerKind === "PRINCIPAL"
      ? { kind: "PRINCIPAL", principalId: row.ownerPrincipalId as string }
      : { kind: "ORGANIZATION" },
    visibility: row.visibility,
    priceDefinition: row.priceDefinition,
    state: row.state,
  });
}

function restrictCatalogQuery<Row extends ObjectLiteral>(
  query: SelectQueryBuilder<Row>, scope: OrganizationOperationScope,
  alias: "resource" | "pool" | "service" | "offering",
) {
  const exact = (left: string, right: string) => exactIdentityComparison(query.connection, left, right);
  const manager = scope.readAccess?.kind === "MANAGER_SUBTREE";
  const linked = scope.readAccess?.kind === "LINKED_CATALOG";
  if (linked && (scope.principal.kind !== "principal" || alias === "resource" || alias === "offering")) {
    return query.andWhere("1 = 0");
  }
  if (linked) query.andWhere(hasLinkedCatalogMembership(query, scope, `${alias}.organizationId`));
  if (manager || linked) {
    if (alias === "resource") {
      const additional = query.subQuery().select("1").from(resourceScopeAssignmentEntityName, "catalogScope")
        .where(exact("catalogScope.organizationId", "resource.organizationId"))
        .andWhere(exact("catalogScope.resourceId", "resource.resourceId"))
        .andWhere(withinManagerSubtree(query, scope, "resource.organizationId", "catalogScope.scopeNodeId"));
      return query.andWhere(`(${withinManagerSubtree(query, scope, "resource.organizationId", "resource.primaryScopeNodeId")}
        OR EXISTS ${additional.getQuery()})`);
    }
    if (alias === "offering") return query.andWhere(withinManagerSubtree(query, scope, "offering.organizationId", "offering.scopeNodeId"));
    const targets = alias === "service"
      ? query.subQuery().select("1").from(serviceOfferingEntityName, "catalogTarget")
        .where(exact("catalogTarget.organizationId", "service.organizationId"))
        .andWhere(exact("catalogTarget.serviceId", "service.serviceId"))
      : query.subQuery().select("1").from(resourcePoolMembershipEntityName, "poolMember")
        .leftJoin(resourceEntityName, "catalogTarget",
          `${exact("catalogTarget.organizationId", "poolMember.organizationId")} AND ${exact("catalogTarget.resourceId", "poolMember.resourceId")}`)
        .where(exact("poolMember.organizationId", "pool.organizationId"))
        .andWhere(exact("poolMember.resourcePoolId", "pool.resourcePoolId"));
    const scopeColumn = alias === "service" ? "catalogTarget.scopeNodeId" : "catalogTarget.primaryScopeNodeId";
    const targetScope = manager
      ? withinManagerSubtree(query, scope, "catalogTarget.organizationId", scopeColumn)
      : `EXISTS ${query.subQuery().select("1").from(scopeNodeEntityName, "catalogScope")
        .where(exact("catalogScope.organizationId", "catalogTarget.organizationId"))
        .andWhere(exact("catalogScope.scopeNodeId", scopeColumn)).getQuery()}`;
    return query.andWhere(`EXISTS ${targets.getQuery()}`)
      .andWhere(`NOT EXISTS ${targets.andWhere(`NOT (${targetScope})`).getQuery()}`);
  }
  if (scope.readAccess?.kind !== "OFFERING_AUDIENCE") {
    if (scope.principal.kind === "anonymous") query.andWhere("1 = 0");
    return query;
  }
  const principalId = scope.principal.kind === "principal" ? scope.principal.principalId : null;
  const serviceOfferingId = scope.readAccess.serviceOfferingId;
  if (alias === "offering") {
    return applyActiveOfferingAudience(query.andWhere(exact("offering.serviceOfferingId", ":visibleOfferingId"), {
      visibleOfferingId: serviceOfferingId,
    }), alias, principalId);
  }
  const visible = query.subQuery().select("1").from(serviceOfferingEntityName, "visibleOffering")
    .where(exact("visibleOffering.organizationId", `${alias}.organizationId`))
    .andWhere(exact("visibleOffering.serviceOfferingId", ":visibleOfferingId"), { visibleOfferingId: serviceOfferingId });
  applyActiveOfferingAudience(visible, "visibleOffering", principalId);
  if (alias === "service") {
    visible.andWhere(exact("visibleOffering.serviceId", "service.serviceId"));
  } else {
    const requirements = query.subQuery().select("1").from(resourceRequirementEntityName, "visibleRequirement")
      .where(exact("visibleRequirement.organizationId", "visibleOffering.organizationId"))
      .andWhere(exact("visibleRequirement.serviceOfferingId", "visibleOffering.serviceOfferingId"))
      .andWhere("visibleRequirement.state = 'ACTIVE'");
    if (alias === "pool") {
      requirements.andWhere(exact("visibleRequirement.targetResourcePoolId", "pool.resourcePoolId"));
    } else {
      const matchingPool = query.subQuery().select("1").from(resourcePoolMembershipEntityName, "visiblePoolMember")
        .innerJoin(resourcePoolEntityName, "visiblePool",
          `${exact("visiblePool.organizationId", "visiblePoolMember.organizationId")} AND ${exact("visiblePool.resourcePoolId", "visiblePoolMember.resourcePoolId")} AND visiblePool.state = 'ACTIVE'`)
        .where(exact("visiblePoolMember.organizationId", "visibleRequirement.organizationId"))
        .andWhere(exact("visiblePoolMember.resourcePoolId", "visibleRequirement.targetResourcePoolId"))
        .andWhere(exact("visiblePoolMember.resourceId", "resource.resourceId"));
      const eligible = query.subQuery().select("1").from(resourceRequirementEligibilityEntityName, "visibleEligible")
        .where(exact("visibleEligible.organizationId", "visibleRequirement.organizationId"))
        .andWhere(exact("visibleEligible.resourceRequirementId", "visibleRequirement.resourceRequirementId"))
        .andWhere(exact("visibleEligible.resourceId", "resource.resourceId"));
      requirements.andWhere(`(${exact("visibleRequirement.targetResourceId", "resource.resourceId")} OR (
        EXISTS ${matchingPool.getQuery()} AND EXISTS ${eligible.getQuery()}
      ))`);
    }
    visible.andWhere(`EXISTS ${requirements.getQuery()}`);
  }
  return query.andWhere(`${alias}.state = 'ACTIVE'`).andWhere(`EXISTS ${visible.getQuery()}`)
    .setParameters(visible.getParameters());
}

export function createTypeOrmPublicCatalogRepository(
  dataSource: DataSource,
): PublicCatalogRepository {
  requireInitialized(dataSource);
  const exact = (left: string, right: string) => exactIdentityComparison(dataSource, left, right);
  let resourcePools: ReturnType<typeof dataSource.getRepository> | undefined;
  let services: ReturnType<typeof dataSource.getRepository> | undefined;
  let offerings: ReturnType<typeof dataSource.getRepository> | undefined;
  const resourcePoolRepository = () => (
    resourcePools ??= dataSource.getRepository(resourcePoolEntityName)
  );
  const serviceRepository = () => (
    services ??= dataSource.getRepository(serviceEntityName)
  );
  const offeringRepository = () => (
    offerings ??= dataSource.getRepository(serviceOfferingEntityName)
  );

  return Object.freeze({
    async listResources(scope, query) {
      const organizationId = organizationIdFromScope(scope);
      const bounded = boundedQuery(query);
      const isolation = dataSource.options.type === "better-sqlite3" ? undefined : "REPEATABLE READ";
      return runInTransaction(dataSource, async (manager) => {
        const queryBuilder = manager.getRepository<ResourceRecord>(resourceEntityName).createQueryBuilder("resource")
          .where(exact("resource.organizationId", ":organizationId"), { organizationId });
        restrictCatalogQuery(queryBuilder, scope, "resource");
        applyCursor(
          queryBuilder,
          "resource",
          "resourceId",
          bounded.cursorIdentifier,
        );
        const rows = await queryBuilder
          .orderBy("resource.resourceId", "ASC")
          .take(bounded.limit + 1)
          .getMany();
        const loaded: TenantResource[] = [];
        for (const row of rows) {
          const resource = await findResource(
            manager,
            scope,
            row.resourceId,
          );
          if (resource !== null) {
            loaded.push(resource);
          }
        }
        return pageFromRows(
          loaded,
          bounded.limit,
          (resource) => resource.resourceId,
        );
      }, isolation);
    },
    async findResource(scope, resourceId) {
      requireCreatedOperationScope(scope);
      const normalizedResourceId = requireIdentifier(resourceId);
      return runDatabaseOperation(dataSource, () => findResource(dataSource.manager, scope, normalizedResourceId));
    },
    async listResourcePools(scope, query) {
      const organizationId = organizationIdFromScope(scope);
      const bounded = boundedQuery(query);
      return runDatabaseOperation(dataSource, async () => {
        const queryBuilder = resourcePoolRepository().createQueryBuilder("pool")
          .where(exact("pool.organizationId", ":organizationId"), { organizationId });
        restrictCatalogQuery(queryBuilder, scope, "pool");
        applyCursor(
          queryBuilder,
          "pool",
          "resourcePoolId",
          bounded.cursorIdentifier,
        );
        const rows = await queryBuilder
          .orderBy("pool.resourcePoolId", "ASC")
          .take(bounded.limit + 1)
          .getMany();
        return pageFromRows(
          rows.map(resourcePoolFromRow),
          bounded.limit,
          (pool) => pool.resourcePoolId,
        );
      });
    },
    async findResourcePool(scope, resourcePoolId) {
      const organizationId = organizationIdFromScope(scope);
      const normalizedResourcePoolId = requireIdentifier(resourcePoolId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await restrictCatalogQuery(resourcePoolRepository().createQueryBuilder("pool")
          .where(exact("pool.organizationId", ":organizationId"), { organizationId })
          .andWhere(exact("pool.resourcePoolId", ":resourcePoolId"), { resourcePoolId: normalizedResourcePoolId }), scope, "pool").getOne();
        return row === null ? null : resourcePoolFromRow(row);
      });
    },
    async listServices(scope, query) {
      const organizationId = organizationIdFromScope(scope);
      const bounded = boundedQuery(query);
      return runDatabaseOperation(dataSource, async () => {
        const queryBuilder = serviceRepository().createQueryBuilder("service")
          .where(exact("service.organizationId", ":organizationId"), { organizationId });
        restrictCatalogQuery(queryBuilder, scope, "service");
        applyCursor(
          queryBuilder,
          "service",
          "serviceId",
          bounded.cursorIdentifier,
        );
        const rows = await queryBuilder
          .orderBy("service.serviceId", "ASC")
          .take(bounded.limit + 1)
          .getMany();
        return pageFromRows(
          rows.map(serviceFromRow),
          bounded.limit,
          (service) => service.serviceId,
        );
      });
    },
    async findService(scope, serviceId) {
      const organizationId = organizationIdFromScope(scope);
      const normalizedServiceId = requireIdentifier(serviceId);
      return runDatabaseOperation(dataSource, async () => {
        const row = await restrictCatalogQuery(serviceRepository().createQueryBuilder("service")
          .where(exact("service.organizationId", ":organizationId"), { organizationId })
          .andWhere(exact("service.serviceId", ":serviceId"), { serviceId: normalizedServiceId }), scope, "service").getOne();
        return row === null ? null : serviceFromRow(row);
      });
    },
    async listServiceOfferings(scope, query) {
      const organizationId = organizationIdFromScope(scope);
      const bounded = boundedQuery(query);
      return runDatabaseOperation(dataSource, async () => {
        const queryBuilder = applyInviteOnlyOfferingAudience(
          offeringRepository().createQueryBuilder("offering")
            .where(exact("offering.organizationId", ":organizationId"), { organizationId }),
          "offering",
          scope.principal.kind === "principal" ? scope.principal.principalId : null,
        );
        restrictCatalogQuery(queryBuilder, scope, "offering");
        applyCursor(
          queryBuilder,
          "offering",
          "serviceOfferingId",
          bounded.cursorIdentifier,
        );
        const rows = await queryBuilder
          .orderBy("offering.serviceOfferingId", "ASC")
          .take(bounded.limit + 1)
          .getMany();
        return pageFromRows(
          rows.map((row) => offeringFromRow(row as ServiceOfferingRecord)),
          bounded.limit,
          (offering) => offering.serviceOfferingId,
        );
      });
    },
    async findServiceOffering(scope, serviceOfferingId) {
      const organizationId = organizationIdFromScope(scope);
      const normalizedOfferingId = requireIdentifier(serviceOfferingId);
      return runDatabaseOperation(dataSource, async () => {
        const query = applyInviteOnlyOfferingAudience(
          offeringRepository().createQueryBuilder("offering")
            .where(exact("offering.organizationId", ":organizationId"), { organizationId })
            .andWhere(exact("offering.serviceOfferingId", ":serviceOfferingId"), { serviceOfferingId: normalizedOfferingId }),
          "offering",
          scope.principal.kind === "principal" ? scope.principal.principalId : null,
        );
        const row = await restrictCatalogQuery(query, scope, "offering").getOne();
        return row === null
          ? null
          : offeringFromRow(row as ServiceOfferingRecord);
      });
    },
  } satisfies PublicCatalogRepository);
}
