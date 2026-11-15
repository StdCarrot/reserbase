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
import { resourceScopeAssignmentEntityName } from "../entities/resource-scope-assignment.js";
import {
  resourceEntityName,
  type ResourceRecord,
} from "../entities/resource.js";
import {
  serviceOfferingEntityName,
  type ServiceOfferingRecord,
} from "../entities/service-offering.js";
import { serviceEntityName } from "../entities/service.js";
import { applyInviteOnlyOfferingAudience } from "./offering-invitations.js";
import { runDatabaseOperation } from "./transaction.js";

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
  organizationId: string,
  resourceId: string,
): Promise<TenantResource | null> {
  const result = await manager.createQueryBuilder()
    .select("resource")
    .addSelect("assignment.scopeNodeId", "assignment_scope_node_id")
    .from(resourceEntityName, "resource")
    .leftJoin(
      resourceScopeAssignmentEntityName,
      "assignment",
      "assignment.organizationId = resource.organizationId "
        + "AND assignment.resourceId = resource.resourceId",
    )
    .where("resource.organizationId = :organizationId", { organizationId })
    .andWhere("resource.resourceId = :resourceId", { resourceId })
    .orderBy("assignment.scopeNodeId", "ASC")
    .getRawAndEntities();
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

export function createTypeOrmPublicCatalogRepository(
  dataSource: DataSource,
): PublicCatalogRepository {
  requireInitialized(dataSource);
  let resources: ReturnType<typeof dataSource.getRepository> | undefined;
  let resourcePools: ReturnType<typeof dataSource.getRepository> | undefined;
  let services: ReturnType<typeof dataSource.getRepository> | undefined;
  let offerings: ReturnType<typeof dataSource.getRepository> | undefined;
  const resourceRepository = () => (
    resources ??= dataSource.getRepository(resourceEntityName)
  );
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
      return runDatabaseOperation(dataSource, async () => {
        const queryBuilder = resourceRepository().createQueryBuilder("resource")
          .where("resource.organizationId = :organizationId", { organizationId });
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
            dataSource.manager,
            organizationId,
            row.resourceId as string,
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
      });
    },
    async findResource(scope, resourceId) {
      const organizationId = organizationIdFromScope(scope);
      const normalizedResourceId = requireIdentifier(resourceId);
      return runDatabaseOperation(
        dataSource,
        () => findResource(
          dataSource.manager,
          organizationId,
          normalizedResourceId,
        ),
      );
    },
    async listResourcePools(scope, query) {
      const organizationId = organizationIdFromScope(scope);
      const bounded = boundedQuery(query);
      return runDatabaseOperation(dataSource, async () => {
        const queryBuilder = resourcePoolRepository().createQueryBuilder("pool")
          .where("pool.organizationId = :organizationId", { organizationId });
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
        const row = await resourcePoolRepository().findOneBy({
          organizationId,
          resourcePoolId: normalizedResourcePoolId,
        });
        return row === null ? null : resourcePoolFromRow(row);
      });
    },
    async listServices(scope, query) {
      const organizationId = organizationIdFromScope(scope);
      const bounded = boundedQuery(query);
      return runDatabaseOperation(dataSource, async () => {
        const queryBuilder = serviceRepository().createQueryBuilder("service")
          .where("service.organizationId = :organizationId", { organizationId });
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
        const row = await serviceRepository().findOneBy({
          organizationId,
          serviceId: normalizedServiceId,
        });
        return row === null ? null : serviceFromRow(row);
      });
    },
    async listServiceOfferings(scope, query) {
      const organizationId = organizationIdFromScope(scope);
      const bounded = boundedQuery(query);
      return runDatabaseOperation(dataSource, async () => {
        const queryBuilder = applyInviteOnlyOfferingAudience(
          offeringRepository().createQueryBuilder("offering")
            .where("offering.organizationId = :organizationId", { organizationId }),
          "offering",
          scope.principal.kind === "principal" ? scope.principal.principalId : null,
        );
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
        const row = await applyInviteOnlyOfferingAudience(
          offeringRepository().createQueryBuilder("offering")
            .where({ organizationId, serviceOfferingId: normalizedOfferingId }),
          "offering",
          scope.principal.kind === "principal" ? scope.principal.principalId : null,
        ).getOne();
        return row === null
          ? null
          : offeringFromRow(row as ServiceOfferingRecord);
      });
    },
  } satisfies PublicCatalogRepository);
}
