import type {
  CreateResourceInput,
  CreateResourcePoolInput,
  CreateServiceInput,
  CreateServiceOfferingInput,
  PublicCatalogRepository,
  PublicCursorQuery,
  ResourcePoolRepository,
  ResourceRepository,
  ServiceOfferingRepository,
  ServiceRepository,
  TenantMutableRecordRepository,
  TrustedOrganizationContext,
  UpdateResourceInput,
  UpdateResourcePoolInput,
  UpdateServiceInput,
  UpdateServiceOfferingInput,
} from "@reserbase/core";

import type { CoreOperationId } from "./core-operation-catalog.js";
import {
  operationResult,
  organizationScope,
  tenantRecordNotFound,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

export interface CatalogCreateCommand<TCreate> {
  readonly value: TCreate;
  readonly idempotencyKey?: string;
}

export interface CatalogUpdateCommand<TUpdate> {
  readonly id: string;
  readonly value: TUpdate;
  readonly idempotencyKey?: string;
}

export interface CatalogDeactivateCommand {
  readonly id: string;
  readonly idempotencyKey?: string;
}

export interface CatalogCrudService<TRecord, TCreate, TUpdate> {
  list(context: TrustedOrganizationContext, query: PublicCursorQuery): Promise<ReturnType<typeof operationResult>>;
  read(context: TrustedOrganizationContext, id: string): Promise<ReturnType<typeof operationResult>>;
  create(context: TrustedOrganizationContext, command: CatalogCreateCommand<TCreate>): Promise<ReturnType<typeof operationResult>>;
  update(context: TrustedOrganizationContext, command: CatalogUpdateCommand<TUpdate>): Promise<ReturnType<typeof operationResult>>;
  deactivate(context: TrustedOrganizationContext, command: CatalogDeactivateCommand): Promise<ReturnType<typeof operationResult>>;
}

export interface CatalogService {
  readonly resource: CatalogCrudService<unknown, CreateResourceInput, UpdateResourceInput>;
  readonly resourcePool: CatalogCrudService<unknown, CreateResourcePoolInput, UpdateResourcePoolInput>;
  readonly service: CatalogCrudService<unknown, CreateServiceInput, UpdateServiceInput>;
  readonly serviceOffering: CatalogCrudService<unknown, CreateServiceOfferingInput, UpdateServiceOfferingInput>;
}

interface CatalogCrudConfiguration<TRecord, TCreate, TUpdate> {
  readonly family: "resource" | "resourcePool" | "service" | "serviceOffering";
  readonly targetType: string;
  readonly queries: Readonly<{
    list(scope: ReturnType<typeof organizationScope>, query: PublicCursorQuery): Promise<unknown>;
    find(scope: ReturnType<typeof organizationScope>, id: string): Promise<TRecord | null>;
  }>;
  readonly mutations: TenantMutableRecordRepository<TRecord, TCreate, TUpdate>;
  readonly mutationSupport: OrganizationMutationSupport;
  createdId(input: TCreate): string;
}

function operationId(
  family: CatalogCrudConfiguration<unknown, unknown, unknown>["family"],
  method: "create" | "update" | "deactivate",
): CoreOperationId {
  return `${family}.${method}` as CoreOperationId;
}

function createCatalogCrudService<TRecord, TCreate, TUpdate>(
  config: CatalogCrudConfiguration<TRecord, TCreate, TUpdate>,
): CatalogCrudService<TRecord, TCreate, TUpdate> {
  return Object.freeze<CatalogCrudService<TRecord, TCreate, TUpdate>>({
    async list(context, query) {
      return operationResult(
        "VALUE",
        await config.queries.list(organizationScope(context), query),
      );
    },
    async read(context, id) {
      const value = await config.queries.find(organizationScope(context), id);
      if (value === null) throw tenantRecordNotFound();
      return operationResult("VALUE", value);
    },
    create(context, command) {
      const id = config.createdId(command.value);
      const operation = operationId(config.family, "create");
      return config.mutationSupport.execute(context, {
        operationId: operation,
        idempotencyKey: command.idempotencyKey,
        requestValue: command.value,
        action: `${config.targetType}.created`,
        target: { type: config.targetType, id },
        category: "CREATED",
        run: () => config.mutations.insert(context, command.value),
      });
    },
    update(context, command) {
      const operation = operationId(config.family, "update");
      return config.mutationSupport.execute(context, {
        operationId: operation,
        idempotencyKey: command.idempotencyKey,
        requestValue: { id: command.id, value: command.value },
        action: `${config.targetType}.updated`,
        target: { type: config.targetType, id: command.id },
        category: "VALUE",
        run: () => config.mutations.update(
          context,
          command.id,
          command.value,
        ),
      });
    },
    deactivate(context, command) {
      const operation = operationId(config.family, "deactivate");
      return config.mutationSupport.execute(context, {
        operationId: operation,
        idempotencyKey: command.idempotencyKey,
        requestValue: { id: command.id },
        action: `${config.targetType}.deactivated`,
        target: { type: config.targetType, id: command.id },
        category: "EMPTY",
        run: () => config.mutations.deactivate(context, command.id),
      });
    },
  });
}

export function createCatalogService(config: Readonly<{
  queries: PublicCatalogRepository;
  resources: ResourceRepository;
  resourcePools: ResourcePoolRepository;
  services: ServiceRepository;
  serviceOfferings: ServiceOfferingRepository;
  mutationSupport: OrganizationMutationSupport;
}>): CatalogService {
  return Object.freeze<CatalogService>({
    resource: createCatalogCrudService({
      family: "resource",
      targetType: "resource",
      queries: {
        list: (scope, query) => config.queries.listResources(scope, query),
        find: (scope, id) => config.queries.findResource(scope, id),
      },
      mutations: config.resources,
      mutationSupport: config.mutationSupport,
      createdId: (input) => input.resourceId,
    }),
    resourcePool: createCatalogCrudService({
      family: "resourcePool",
      targetType: "resource_pool",
      queries: {
        list: (scope, query) => config.queries.listResourcePools(scope, query),
        find: (scope, id) => config.queries.findResourcePool(scope, id),
      },
      mutations: config.resourcePools,
      mutationSupport: config.mutationSupport,
      createdId: (input) => input.resourcePoolId,
    }),
    service: createCatalogCrudService({
      family: "service",
      targetType: "service",
      queries: {
        list: (scope, query) => config.queries.listServices(scope, query),
        find: (scope, id) => config.queries.findService(scope, id),
      },
      mutations: config.services,
      mutationSupport: config.mutationSupport,
      createdId: (input) => input.serviceId,
    }),
    serviceOffering: createCatalogCrudService({
      family: "serviceOffering",
      targetType: "service_offering",
      queries: {
        list: (scope, query) => config.queries.listServiceOfferings(scope, query),
        find: (scope, id) => config.queries.findServiceOffering(scope, id),
      },
      mutations: config.serviceOfferings,
      mutationSupport: config.mutationSupport,
      createdId: (input) => input.serviceOfferingId,
    }),
  });
}
